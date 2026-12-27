#!/usr/bin/env node
// Agent alwaysProtected : mesure cette machine, l'envoie au serveur, exécute les réparations approuvées.
// Un seul fichier, sans dépendance. Node.js 18 ou plus récent.
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';

const exec = promisify(execFile);
const run = (cmd, args, timeout = 60_000) => exec(cmd, args, { timeout, maxBuffer: 8 << 20, env: { ...process.env, LC_ALL: 'C' } });
const read = (p) => { try { return readFileSync(p, 'utf8'); } catch { return ''; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- Mesures

export function parseCpu(stat) {
  const v = stat.split('\n', 1)[0].trim().split(/\s+/).slice(1, 9).map(Number); // guest est déjà compté dans user
  const total = v.reduce((a, b) => a + b, 0);
  return { total, busy: total - v[3] - v[4] };
}
export const cpuPercent = (a, b) => (b.total > a.total ? Math.max(0, ((b.busy - a.busy) / (b.total - a.total)) * 100) : 0);

export function parseMemory(text) {
  const kb = (k) => Number(new RegExp(`^${k}:\\s+(\\d+)`, 'm').exec(text)?.[1] ?? 0);
  const total = kb('MemTotal');
  return { mem_total: total * 1024, memory: total ? ((total - kb('MemAvailable')) / total) * 100 : 0 };
}

/** Un point de montage par disque réel (ou par pool ZFS), plus la racine. Les disques en lecture seule sont ignorés. */
export function parseMounts(text) {
  const byDevice = new Map();
  for (const line of text.split('\n')) {
    let [dev, mount, fs, opts] = line.split(' ');
    if (!opts) continue;
    mount = mount.replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));
    if (fs === 'zfs') dev = dev.split('/')[0];
    else if (mount !== '/' && (!dev.startsWith('/dev/') || dev.startsWith('/dev/loop') || opts.split(',').includes('ro'))) continue;
    const cur = byDevice.get(dev);
    if (!cur || mount.length < cur.length) byDevice.set(dev, mount);
  }
  return [...new Set(byDevice.values())].sort();
}

async function disks() {
  const out = [];
  for (const mount of parseMounts(read('/proc/self/mounts'))) {
    try {
      const s = await statfs(mount);
      if (!s.blocks) continue;
      const used = (s.blocks - s.bfree) * s.bsize, avail = s.bavail * s.bsize; // même calcul que df
      out.push({ mount, total: s.blocks * s.bsize, used, percent: used + avail ? (used / (used + avail)) * 100 : 0 });
    } catch { /* démonté entre-temps */ }
  }
  return out;
}

async function units(watched) {
  if (!existsSync('/run/systemd/system')) return watched.length ? { units: [], units_error: 'systemd absent de cette machine' } : { units: [], units_error: '' };
  try {
    const { stdout } = await run('systemctl', ['list-units', '--state=failed', '--plain', '--no-legend', '--no-pager'], 15_000);
    const map = new Map(stdout.split('\n').map((l) => l.trim().split(/\s+/)[0]).filter(Boolean).map((name) => [name, { name, state: 'failed', watched: false }]));
    for (const name of watched) {
      // is-active sort en erreur quand le service est arrêté : seul le texte compte.
      const state = (await run('systemctl', ['is-active', '--', name], 15_000).catch((e) => e)).stdout?.trim();
      if (!state) throw new Error(`état de ${name} illisible`);
      map.set(name, { name, state, watched: true });
    }
    return { units: [...map.values()], units_error: '' };
  } catch (e) {
    return { units: [], units_error: `systemctl : ${e.message}`.slice(0, 300) };
  }
}

/** Simule une mise à jour, sans rien installer. null si apt est absent ou échoue. */
async function updates() {
  try { return parseApt((await run('apt-get', ['-s', '-o', 'Debug::NoLocking=true', 'upgrade'], 120_000)).stdout); } catch { return null; }
}
export function parseApt(out) {
  const inst = out.split('\n').filter((l) => l.startsWith('Inst '));
  return { total: inst.length, security: inst.filter((l) => /-security/i.test(l)).length };
}

// --- Docker

export class Docker {
  constructor(socketPath = '/var/run/docker.sock') { this.socketPath = socketPath; }
  call(method, path, timeout = 15_000) {
    return new Promise((resolve, reject) => {
      const req = http.request({ socketPath: this.socketPath, method, path, agent: false, signal: AbortSignal.timeout(timeout) }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('error', reject);
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString();
          let doc = null;
          try { doc = JSON.parse(text); } catch { /* réponse vide */ }
          if (res.statusCode < 300 || res.statusCode === 304) return resolve(doc);
          reject(Object.assign(new Error(`Docker : ${doc?.message ?? `code ${res.statusCode}`}`), { status: res.statusCode }));
        });
      });
      req.on('error', (e) => reject(e.name === 'AbortError' || e.name === 'TimeoutError' ? new Error('Docker ne répond pas') : e));
      req.end();
    });
  }
  async containers() {
    const ids = await this.call('GET', '/containers/json?all=1');
    const out = [];
    for (let i = 0; i < ids.length; i += 4) out.push(...await Promise.all(ids.slice(i, i + 4).map((c) => this.container(c.Id)))); // par 4, pour ménager les petites machines
    return out.filter(Boolean);
  }
  async container(id) {
    let c;
    try { c = await this.call('GET', `/containers/${id}/json`); } catch (e) { if (e.status === 404) return null; throw e; } // supprimé entre-temps
    const out = { name: c.Name.replace(/^\//, ''), image: c.Config.Image, state: c.State.Status, health: c.State.Health?.Status ?? '', exit_code: c.State.ExitCode,
      restart_policy: c.HostConfig.RestartPolicy.Name, cpu: 0, mem: 0 };
    if (out.state === 'running') {
      try { Object.assign(out, containerUsage(await this.call('GET', `/containers/${id}/stats?stream=false`))); } catch { /* mesures facultatives */ }
    }
    return out;
  }
}
export function containerUsage(s) {
  const cpu = s.cpu_stats.cpu_usage.total_usage - s.precpu_stats.cpu_usage.total_usage, sys = s.cpu_stats.system_cpu_usage - s.precpu_stats.system_cpu_usage;
  const m = s.memory_stats ?? {}, cache = m.stats?.inactive_file ?? m.stats?.total_inactive_file ?? 0;
  return { cpu: sys > 0 && cpu > 0 ? (cpu / sys) * (s.cpu_stats.online_cpus || 1) * 100 : 0, mem: Math.max(0, (m.usage ?? 0) - cache) };
}

// --- Réparations : liste fermée, vérifiée ici aussi. Aucun texte reçu ne passe par un shell.

export async function repair({ action, target }, docker) {
  if (action === 'restart_service') {
    if (!/^[A-Za-z0-9:_.\\@][A-Za-z0-9:_.\\@-]*$/.test(target)) throw new Error('nom de service invalide');
    await run('systemctl', ['restart', '--', target], 120_000);
    return `Service ${target} redémarré.`;
  }
  if (action === 'restart_container') {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(target)) throw new Error('nom de conteneur invalide');
    await docker.call('POST', `/containers/${target}/restart`, 120_000);
    return `Conteneur ${target} redémarré.`;
  }
  if (action === 'clean_disk') {
    const free = async () => { const s = await statfs('/'); return s.bavail * s.bsize; };
    const before = await free(), notes = [];
    const attempt = async (label, fn) => { try { await fn(); notes.push(`${label} : fait`); } catch (e) { notes.push(`${label} : ${e.code === 'ENOENT' ? 'absent' : 'échec'}`); } };
    await attempt('journaux', () => run('journalctl', ['--vacuum-size=200M'], 120_000));
    await attempt('cache apt', () => run('apt-get', ['clean'], 120_000));
    await attempt('images Docker', () => docker.call('POST', '/images/prune', 300_000)); // par défaut : images sans étiquette seulement
    if (!notes.some((n) => n.endsWith('fait'))) throw new Error(notes.join(', '));
    return `${Math.max(0, Math.round((await free() - before) / 1048576))} Mo libérés sur /. ${notes.join(', ')}.`;
  }
  if (action === 'reboot') {
    await run('shutdown', ['-r', '+1', 'alwaysProtected : redémarrage approuvé']);
    return 'Redémarrage programmé dans une minute.';
  }
  throw new Error('action inconnue');
}

// --- Boucle principale

async function main() {
  const server = (process.env.AP_SERVER ?? '').replace(/\/+$/, ''), token = process.env.AP_TOKEN;
  if (!/^https?:\/\//.test(server) || !token) { console.error('AP_SERVER et AP_TOKEN sont requis.'); process.exit(1); }
  if (server.startsWith('http://')) console.warn('Attention : connexion non chiffrée, à réserver à un réseau privé.');
  const canRepair = process.env.AP_REPAIR !== 'off' && process.getuid() === 0;
  const docker = new Docker();
  const osName = /^PRETTY_NAME="?([^"\n]*)/m.exec(read('/etc/os-release'))?.[1] ?? 'Linux';
  const post = async (path, body) => {
    const res = await fetch(server + path, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const doc = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`réponse ${res.status} : ${doc.error ?? ''}`);
    return doc;
  };

  let services = [], cpu = parseCpu(read('/proc/stat')), pkg = null, pkgAt = 0;
  await sleep(1000);
  for (;;) {
    const started = Date.now();
    let acted = false;
    try {
      const cur = parseCpu(read('/proc/stat')), used = cpuPercent(cpu, cur);
      cpu = cur;
      if (Date.now() - pkgAt > 6 * 36e5) { pkg = await updates(); pkgAt = Date.now(); }
      const report = { hostname: os.hostname(), os: osName, uptime_s: Math.round(os.uptime()), cpu: used, load: os.loadavg()[0], ...parseMemory(read('/proc/meminfo')),
        disks: await disks(), ...await units(services), containers: [], docker_error: '', updates: pkg, reboot_required: existsSync('/var/run/reboot-required'), can_repair: canRepair };
      if (process.env.AP_DOCKER !== 'off' && existsSync(docker.socketPath)) {
        try { report.containers = await docker.containers(); } catch (e) { report.docker_error = e.message.slice(0, 300); }
      }
      const reply = await post('/api/agent/report', report);
      services = reply.services ?? [];
      for (const a of canRepair ? reply.actions ?? [] : []) {
        acted = true;
        console.log(`Réparation approuvée : ${a.action} ${a.target}`);
        const result = await repair(a, docker).then((r) => ({ ok: true, result: r }), (e) => ({ ok: false, result: (e.stderr?.trim() || e.message).slice(0, 1000) }));
        console.log(result.result);
        for (let i = 0; i < 5; i++) { try { await post('/api/agent/result', { id: a.id, ...result }); break; } catch (e) { console.error(e.message); await sleep(5000); } }
      }
    } catch (e) {
      console.error('Rapport :', e.cause?.message ?? e.message);
    }
    await sleep(acted ? 3000 : Math.max(5000, 30_000 - (Date.now() - started)));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
