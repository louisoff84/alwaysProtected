import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { X509Certificate } from 'node:crypto';
import { DEFAULTS, Db } from '../src/db.mjs';
import { Alerts, hostRules, proxmoxRules, siteRules } from '../src/alerts.mjs';
import { checkProxmox, checkSite, domainExpiry, proxmoxCall } from '../src/probes.mjs';
import { containerUsage, cpuPercent, Docker, parseApt, parseCpu, parseMemory, parseMounts, repair } from '../agent/agent.mjs';

const T = DEFAULTS.thresholds;
const listen = (server, arg = 0) => new Promise((r) => server.listen(arg, () => r(server.address().port)));
const severities = (conds) => Object.fromEntries(conds.map((c) => [c.key, c.severity]));

test("cycle de vie d'une alerte", () => {
  const db = new Db(':memory:'), opened = [];
  let al = new Alerts(db, (id) => opened.push(id));
  const step = (want, conds, held) => { al.reconcile('host/1', 1e12, conds, held); assert.equal(db.all('SELECT kind, severity FROM events').map((e) => `${e.kind}:${e.severity}`).join(' '), want); };
  const c = (severity) => [{ key: 'disk:/', severity, title: 'x', detail: 'y', need: 2 }];
  step('', c('warning'));
  step('', []); // le compteur repart de zéro
  step('', c('warning'));
  step('alert:warning', c('warning'));
  step('alert:warning', c('warning')); // pas de répétition
  step('alert:warning alert:critical', c('critical'));
  step('alert:warning alert:critical', [], ['disk:']); // non vérifié : gelé
  step('alert:warning alert:critical', [], ['disk:']);
  step('alert:warning alert:critical', []); // un seul contrôle sain ne suffit pas
  al = new Alerts(db); // un redémarrage ne perd pas l'alerte, une autre source ne la résout pas
  for (let i = 0; i < 3; i++) al.reconcile('host/11', 1e12, []);
  assert.equal(db.openAlerts().length, 1);
  step('alert:warning alert:critical', []);
  step('alert:warning alert:critical resolved:info', []);
  assert.deepEqual(opened, [1]);
});

test('règles', () => {
  const c = (name, state, restart_policy = 'no', health = '') => ({ name, state, restart_policy, health, exit_code: 1 });
  const r = { cpu: 95, load: 1, memory: 50, disks: [{ mount: '/', percent: 86 }, { mount: '/d', percent: 97 }, { mount: '/ok', percent: 5 }], units_error: '', docker_error: '',
    units: [{ name: 'nginx.service', state: 'inactive', watched: true }, { name: 'ssh.service', state: 'active', watched: true }, { name: 'x.service', state: 'failed', watched: false }],
    containers: [c('tache', 'exited'), c('web', 'exited', 'always'), c('boucle', 'restarting'), c('db', 'running', 'no', 'unhealthy'), c('ok', 'running')] };
  assert.deepEqual(severities(hostRules('a', r, T).conds), { cpu: 'warning', 'disk:/': 'warning', 'disk:/d': 'critical', 'unit:nginx.service': 'critical', 'unit:x.service': 'warning',
    'container:web': 'warning', 'container:boucle': 'critical', 'container:db': 'critical' });
  const now = Date.now(), at = (d) => now + d * 864e5 + 36e5;
  const s = siteRules('s', { up: true, cert_expires: at(10), domain_expires: null }, T, now, 'Europe/Paris');
  assert.deepEqual(severities(s.conds), { cert: 'warning' });
  assert.deepEqual(s.held, ['domain']);
  assert.deepEqual(severities(siteRules('s', { up: false, error: 'x', cert_expires: at(-2), domain_expires: at(90) }, T, now, 'Europe/Paris').conds), { down: 'critical', cert: 'critical' });
  const p = { error: '', nodes: [{ name: 'n', online: false }], storages: [], guests: [{ id: 100, status: 'running' }, { id: 101, status: 'stopped' }, { id: 102, status: 'stopped' }] };
  assert.deepEqual(severities(proxmoxRules('p', p, [100, 101, 999], T).conds), { 'node:n': 'critical', 'guest:101': 'critical', 'guest:999': 'critical' });
});

test('sites', async (t) => {
  const srv = http.createServer((q, r) => {
    if (q.url === '/500') r.statusCode = 500;
    if (q.url === '/redir') { r.statusCode = 302; r.setHeader('location', '/500'); }
    if (q.url === '/lent') return setTimeout(() => r.end(), 400);
    r.end('bonjour');
  });
  const base = `http://127.0.0.1:${await listen(srv)}`;
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  for (const [path, opt, up, error] of [['/', {}, true, ''], ['/', { contains: 'bonjour' }, true, ''], ['/', { contains: 'absent' }, false, 'texte attendu'], ['/500', {}, false, 'code HTTP 500'],
    ['/500', { status: 500 }, true, ''], ['/', { status: 204 }, false, 'code HTTP 200'], ['/redir', {}, false, 'code HTTP 500'], ['/redir', { status: 302 }, true, ''], ['/lent', {}, false, 'pas de réponse']]) {
    const r = await checkSite({ url: base + path, status: 0, contains: '', ...opt }, 200);
    assert.equal(r.up, up, `${path} ${r.error}`);
    assert.ok(r.error.includes(error), r.error);
  }
  assert.match((await checkSite({ url: 'http://127.0.0.1:1', status: 0, contains: '' })).error, /connexion refusée/);
});

test('certificats et Proxmox', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ap-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '30', '-subj', '/CN=pve', '-keyout', join(dir, 'k'), '-out', join(dir, 'c')], { stdio: 'ignore' });
  const cert = readFileSync(join(dir, 'c')), seen = [];
  const srv = https.createServer({ key: readFileSync(join(dir, 'k')), cert }, (q, r) => {
    seen.push(`${q.method} ${q.url}`);
    if (q.headers.authorization !== 'PVEAPIToken=u@pve!t=s') { r.statusCode = 401; return r.end(); }
    r.end(JSON.stringify({ data: [{ type: 'node', node: 'pve', status: 'online', cpu: 0.25, mem: 50, maxmem: 100 }, { type: 'qemu', vmid: 100, name: 'web', node: 'pve', status: 'stopped' },
      { type: 'qemu', vmid: 900, template: 1 }, { type: 'storage', storage: 'local', node: 'pve', disk: 90, maxdisk: 100 }, { type: 'sdn' }] }));
  });
  const url = `https://127.0.0.1:${await listen(srv)}`;
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  const site = await checkSite({ url, status: 0, contains: '' });
  assert.equal(site.up, false);
  assert.match(site.error, /auto-signé/);
  assert.equal(site.cert_expires, Date.parse(new X509Certificate(cert).validTo));

  seen.length = 0;
  const p = { url, token_id: 'u@pve!t', secret: 's', fingerprint: new X509Certificate(cert).fingerprint256 };
  const r = await checkProxmox(p);
  assert.equal(r.error, '');
  assert.deepEqual([r.nodes[0].cpu, r.nodes[0].memory, r.guests.length, r.storages[0].percent], [25, 50, 1, 90]);
  await proxmoxCall(p, 'POST', '/nodes/pve/qemu/100/status/start');
  assert.deepEqual(seen, ['GET /api2/json/cluster/resources', 'POST /api2/json/nodes/pve/qemu/100/status/start']);
  assert.match((await checkProxmox({ ...p, fingerprint: '00'.repeat(32) })).error, /empreinte/);
  assert.notEqual((await checkProxmox({ ...p, fingerprint: '' })).error, '');
  assert.equal(seen.length, 2, "le jeton ne doit pas partir vers un serveur dont le certificat n'est pas reconnu");
});

test('expiration du domaine', async (t) => {
  const asked = [];
  const srv = http.createServer((q, r) => {
    asked.push(q.url);
    if (q.url !== '/example.fr') { r.statusCode = 404; return r.end(); }
    r.end('{"events":[{"eventAction":"registration","eventDate":"2001-01-01T00:00:00Z"},{"eventAction":"expiration","eventDate":"2030-05-06T00:00:00Z"}]}');
  });
  const base = `http://127.0.0.1:${await listen(srv)}/`;
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  assert.equal(await domainExpiry('www.example.fr', base), Date.parse('2030-05-06'));
  for (const h of ['nas.local', '192.168.1.2', 'pi']) assert.equal(await domainExpiry(h, base), null);
  assert.deepEqual(asked, ['/www.example.fr', '/example.fr']);
});

test("mesures de l'agent", () => {
  assert.equal(cpuPercent(parseCpu('cpu 100 0 100 700 100 0 0 0 0 0\n'), parseCpu('cpu  150 0 150 770 130 0 0 0 0 0\n')), 50);
  assert.deepEqual(parseMemory('MemTotal:  1000 kB\nMemFree: 1 kB\nMemAvailable: 400 kB\n'), { mem_total: 1024000, memory: 60 });
  assert.deepEqual(parseMounts('/dev/sda1 / ext4 rw 0 0\n/dev/sda1 /var/lib/docker/x ext4 rw 0 0\nproc /proc proc rw 0 0\n/dev/loop3 /snap/a squashfs ro 0 0\n/dev/sr0 /cd iso9660 ro,x 0 0\n/dev/sdb1 /mnt/mes\\040docs xfs rw 0 0\nrpool/ROOT /tank zfs rw 0 0\nrpool/data /tank/data zfs rw 0 0\n'),
    ['/', '/mnt/mes docs', '/tank']);
  assert.deepEqual(parseApt('Inst a [1] (2 Debian-Security:12/stable-security [arm64])\nInst b [1] (2 Debian:12/stable [arm64])\nConf a\n'), { total: 2, security: 1 });
  assert.deepEqual(containerUsage({ cpu_stats: { cpu_usage: { total_usage: 300 }, system_cpu_usage: 2000, online_cpus: 4 }, precpu_stats: { cpu_usage: { total_usage: 200 }, system_cpu_usage: 1000 }, memory_stats: { usage: 500, stats: { inactive_file: 100 } } }), { cpu: 40, mem: 400 });
});

test("Docker et liste fermée d'actions", async (t) => {
  const seen = [];
  const srv = http.createServer((q, r) => {
    seen.push(`${q.method} ${q.url}`);
    if (q.url.startsWith('/containers/json')) return r.end('[{"Id":"a"},{"Id":"supprime"}]');
    if (q.url === '/containers/a/json') return r.end('{"Name":"/web","State":{"Status":"exited","ExitCode":1},"Config":{"Image":"nginx"},"HostConfig":{"RestartPolicy":{"Name":"always"}}}');
    if (q.url === '/containers/web/restart') { r.statusCode = 204; return r.end(); }
    r.statusCode = 404; r.end('{"message":"No such container"}');
  });
  const sock = join(mkdtempSync(join(tmpdir(), 'ap-')), 'd.sock');
  await listen(srv, sock);
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  const d = new Docker(sock);
  assert.deepEqual((await d.containers()).map((c) => [c.name, c.state, c.restart_policy]), [['web', 'exited', 'always']]);
  assert.match(await repair({ action: 'restart_container', target: 'web' }, d), /redémarré/);
  await assert.rejects(repair({ action: 'restart_container', target: 'absent' }, d), /No such container/);
  const n = seen.length;
  for (const a of [{ action: 'restart_container', target: '../images/prune?x=' }, { action: 'restart_service', target: '--now' }, { action: 'restart_service', target: 'a; reboot' }, { action: 'sh', target: 'id' }]) await assert.rejects(repair(a, d), /invalide|inconnue/);
  assert.equal(seen.length, n);
});
