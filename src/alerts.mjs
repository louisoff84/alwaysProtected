// Règles d'alerte, et suivi des alertes de leur ouverture à leur résolution.
const CLEAR_AFTER = 2; // évite les alertes qui clignotent autour d'un seuil
const day = 864e5;
const pct = (v) => `${Math.round(v)} %`;
const date = (ms, tz) => new Date(ms).toLocaleDateString('fr-FR', { timeZone: tz });

export class Alerts {
  #pending = new Map();
  #clear = new Map();

  constructor(db, onOpen = () => {}) { this.db = db; this.onOpen = onOpen; }

  /**
   * Compare les constats d'une source à ses alertes ouvertes.
   * held : préfixes de clés non vérifiés cette fois-ci, dont les alertes restent telles quelles.
   */
  reconcile(source, now, conds, held = []) {
    const { db } = this;
    const open = new Map(db.openAlerts().filter((a) => a.source === source).map((a) => [a.key, a]));
    const seen = new Set();
    const id = (key) => `${source}|${key}`;
    for (const c of conds) {
      if (seen.has(c.key)) continue;
      seen.add(c.key);
      this.#clear.delete(id(c.key));
      const a = open.get(c.key);
      if (a) {
        if (a.severity === c.severity && a.title === c.title && a.detail === c.detail) continue;
        db.tx(() => {
          db.run('UPDATE alerts SET severity=?, title=?, detail=? WHERE id=?', c.severity, c.title, c.detail, a.id);
          if (a.severity !== 'critical' && c.severity === 'critical') db.event(now, 'alert', c.severity, c.title, c.detail);
        });
        continue;
      }
      const n = (this.#pending.get(id(c.key)) ?? 0) + 1;
      if (n < (c.need ?? 1)) { this.#pending.set(id(c.key), n); continue; }
      this.#pending.delete(id(c.key));
      const alertId = db.tx(() => {
        const r = db.run('INSERT INTO alerts(source,key,severity,title,detail,opened) VALUES(?,?,?,?,?,?)', source, c.key, c.severity, c.title, c.detail, now);
        db.event(now, 'alert', c.severity, c.title, c.detail);
        return Number(r.lastInsertRowid);
      });
      this.onOpen(alertId);
    }
    const skip = (key) => seen.has(key) || held.some((h) => key.startsWith(h));
    for (const k of this.#pending.keys()) if (k.startsWith(id('')) && !skip(k.slice(source.length + 1))) this.#pending.delete(k);
    for (const [key, a] of open) {
      if (skip(key)) continue;
      const n = (this.#clear.get(id(key)) ?? 0) + 1;
      if (n < CLEAR_AFTER) { this.#clear.set(id(key), n); continue; }
      this.#clear.delete(id(key));
      db.tx(() => {
        db.run('UPDATE alerts SET resolved=? WHERE id=?', now, a.id);
        db.run("UPDATE proposals SET status='expired', updated=? WHERE alert_id=? AND status IN ('pending','approved')", now, a.id);
        db.event(now, 'resolved', 'info', `Résolu : ${a.title}`, `Problème terminé après ${Math.max(1, Math.round((now - a.opened) / 6e4))} min`);
      });
    }
  }
}

function disk(key, title, percent, t) {
  if (percent < Math.min(t.disk, t.disk_critical)) return [];
  return [{ key, title, severity: percent >= t.disk_critical ? 'critical' : 'warning', detail: `Utilisé à ${pct(percent)}` }];
}

export function offlineRule(name, ts, tz) {
  return { key: 'offline', severity: 'critical', title: `${name} ne répond plus`,
    detail: `Dernier rapport de l'agent : ${new Date(ts).toLocaleString('fr-FR', { timeZone: tz, dateStyle: 'short', timeStyle: 'short' })}` };
}

export function hostRules(name, r, t) {
  const conds = [], held = [];
  if (r.cpu >= t.cpu) conds.push({ key: 'cpu', severity: 'warning', need: 10, title: `${name} : processeur saturé`, detail: `CPU à ${pct(r.cpu)}, charge ${r.load.toFixed(1)}` });
  if (r.memory >= t.memory) conds.push({ key: 'mem', severity: 'warning', need: 10, title: `${name} : mémoire presque pleine`, detail: `Mémoire à ${pct(r.memory)}` });
  for (const d of r.disks) conds.push(...disk(`disk:${d.mount}`, `${name} : disque ${d.mount} presque plein`, d.percent, t));
  if (r.units_error) {
    held.push('unit:');
    conds.push({ key: 'systemd', severity: 'warning', need: 3, title: `${name} : services non vérifiés`, detail: r.units_error });
  }
  for (const u of r.units) {
    if (u.watched && !['active', 'reloading', 'activating'].includes(u.state)) {
      conds.push({ key: `unit:${u.name}`, severity: 'critical', need: 2, title: `${name} : service ${u.name} arrêté`, detail: `État : ${u.state}` });
    } else if (u.state === 'failed') {
      conds.push({ key: `unit:${u.name}`, severity: 'warning', title: `${name} : service ${u.name} en échec`, detail: 'État : failed' });
    }
  }
  if (r.docker_error) {
    held.push('container:');
    conds.push({ key: 'docker', severity: 'critical', need: 2, title: `${name} : Docker inaccessible`, detail: r.docker_error });
  }
  for (const c of r.containers) {
    const base = { key: `container:${c.name}`, need: 2 };
    if (c.state === 'restarting') {
      conds.push({ ...base, severity: 'critical', title: `${name} : conteneur ${c.name} redémarre en boucle`, detail: `Dernier code de sortie : ${c.exit_code}` });
    } else if (c.health === 'unhealthy') {
      conds.push({ ...base, severity: 'critical', title: `${name} : conteneur ${c.name} en mauvaise santé`, detail: 'Le healthcheck Docker échoue' });
    } else if (['exited', 'dead'].includes(c.state) && ['always', 'unless-stopped'].includes(c.restart_policy)) {
      conds.push({ ...base, severity: 'warning', title: `${name} : conteneur ${c.name} arrêté`, detail: `Code de sortie : ${c.exit_code}` });
    }
  }
  return { conds, held };
}

export function siteRules(name, r, t, now, tz) {
  const conds = [], held = [];
  if (!r.up) conds.push({ key: 'down', severity: 'critical', need: 2, title: `${name} est inaccessible`, detail: r.error });
  for (const [key, what, at, days] of [['cert', 'certificat TLS', r.cert_expires, t.cert_days], ['domain', 'nom de domaine', r.domain_expires, t.domain_days]]) {
    if (!at) { held.push(key); continue; }
    const left = Math.floor((at - now) / day);
    if (left >= days) continue;
    conds.push(at <= now
      ? { key, severity: 'critical', title: `${name} : ${what} expiré`, detail: `Expiré depuis le ${date(at, tz)}` }
      : { key, severity: left < 3 ? 'critical' : 'warning', title: `${name} : ${what} bientôt expiré`, detail: `Expire le ${date(at, tz)} (${left} jours)` });
  }
  return { conds, held };
}

export function proxmoxRules(name, r, mustRun, t) {
  if (r.error) {
    return { conds: [{ key: 'api', severity: 'critical', need: 2, title: `Proxmox ${name} inaccessible`, detail: r.error }], held: ['node:', 'guest:', 'storage:'] };
  }
  const conds = r.nodes.filter((n) => !n.online)
    .map((n) => ({ key: `node:${n.name}`, severity: 'critical', need: 2, title: `Nœud Proxmox ${n.name} hors ligne`, detail: `Cluster ${name}` }));
  for (const s of r.storages) conds.push(...disk(`storage:${s.node}/${s.name}`, `Stockage Proxmox ${s.name} (${s.node}) presque plein`, s.percent, t));
  for (const id of mustRun) {
    const g = r.guests.find((x) => x.id === id);
    if (g?.status === 'running') continue;
    conds.push({ key: `guest:${id}`, severity: 'critical', need: 2,
      title: g ? `VM ${id} (${g.name}) arrêtée` : `VM ${id} introuvable`,
      detail: g ? `État : ${g.status} sur ${g.node}` : `Absente de Proxmox ${name}, ou jeton sans droit de lecture` });
  }
  return { conds, held: [] };
}
