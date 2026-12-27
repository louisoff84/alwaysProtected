// Tâches de fond : contrôles, machines muettes, résumé quotidien, purge.
import { Alerts, hostRules, offlineRule, proxmoxRules, siteRules } from './alerts.mjs';
import { checkProxmox, checkSite, domainExpiry } from './probes.mjs';
import { writeSummary } from './ai.mjs';
import { Repair } from './repair.mjs';

export class Monitor {
  #busy = new Set();
  #due = new Map();
  #domains = new Map();
  #timers = [];
  #started = Date.now();
  #summary = null;

  constructor(db, ai) {
    this.db = db;
    this.ai = ai;
    this.repair = new Repair(db, ai);
    this.alerts = new Alerts(db, (id) => this.repair.enqueue(id));
  }

  start() {
    const every = (ms, fn) => {
      const safe = async () => { try { await fn(); } catch (e) { console.error(e); } };
      safe();
      this.#timers.push(setInterval(safe, ms));
    };
    every(5000, () => this.probes(Date.now()));
    every(15_000, () => { this.offline(Date.now()); this.repair.expire(); });
    every(30_000, () => this.daily(Date.now()));
    every(36e5, () => this.db.purge(Date.now()));
  }
  stop() { this.#timers.forEach(clearInterval); }

  /** Relance un contrôle dès le prochain passage, après un changement de configuration. */
  reset(source) { this.#due.delete(source); this.#domains.delete(source); }

  probes(now) {
    const once = (source, seconds, fn) => {
      if (this.#busy.has(source) || (this.#due.get(source) ?? 0) > now) return;
      this.#busy.add(source);
      this.#due.set(source, now + seconds * 1000);
      return fn().catch((e) => console.error(source, e)).finally(() => this.#busy.delete(source));
    };
    return Promise.all([
      ...this.db.sites().map((s) => once(`site/${s.id}`, s.interval, () => this.site(s))),
      ...this.db.proxmox().map((p) => once(`proxmox/${p.id}`, 60, () => this.proxmox(p))),
    ]);
  }

  /** La configuration a pu changer pendant le contrôle : le résultat est alors ignoré. */
  #current(table, row) { return JSON.stringify(this.db.get(`SELECT * FROM ${table} WHERE id=?`, row.id)); }

  async site(site) {
    const source = `site/${site.id}`, before = this.#current('sites', site);
    const r = await checkSite(site);
    const d = this.#domains.get(source);
    if (!d || d.next < Date.now()) {
      const at = await domainExpiry(new URL(site.url).hostname);
      this.#domains.set(source, { at: at ?? d?.at ?? null, next: Date.now() + (at ? 24 : 6) * 36e5 });
    }
    if (before !== this.#current('sites', site)) return;
    r.domain_expires = this.#domains.get(source).at;
    const now = Date.now();
    this.db.saveSnapshot(source, now, r, { disponibilite_pct: r.up ? 100 : 0, ...(r.up && { latence_ms: r.latency_ms }) });
    const { conds, held } = siteRules(site.name, r, this.db.settings.thresholds, now, this.db.settings.timezone);
    this.alerts.reconcile(source, now, conds, held);
  }

  async proxmox(p) {
    const source = `proxmox/${p.id}`, before = this.#current('proxmox', p);
    const r = await checkProxmox(p);
    if (before !== this.#current('proxmox', p)) return;
    const m = {}, now = Date.now();
    for (const n of r.nodes) { m[`${n.name} cpu_pct`] = n.cpu; m[`${n.name} memoire_pct`] = n.memory; }
    for (const s of r.storages) m[`${s.node}/${s.name} stockage_pct`] = s.percent;
    this.db.saveSnapshot(source, now, r, m);
    const { conds, held } = proxmoxRules(p.name, r, p.must_run, this.db.settings.thresholds);
    this.alerts.reconcile(source, now, conds, held);
  }

  report(host, r, now = Date.now()) {
    const source = `host/${host.id}`;
    const m = { cpu_pct: r.cpu, memoire_pct: r.memory };
    for (const d of r.disks) m[`disque_pct ${d.mount}`] = d.percent;
    this.db.saveSnapshot(source, now, r, m);
    const { conds, held } = hostRules(host.name, r, this.db.settings.thresholds);
    this.alerts.reconcile(source, now, conds, held);
  }

  offline(now) {
    const { thresholds: t, timezone } = this.db.settings;
    const limit = t.host_timeout_s * 1000;
    if (now - this.#started < limit) return; // laisse les agents revenir après un redémarrage du serveur
    for (const h of this.db.hosts()) {
      const s = this.db.snapshot(`host/${h.id}`);
      if (s && now - s.ts > limit) this.alerts.reconcile(`host/${h.id}`, now, [offlineRule(h.name, s.ts, timezone)], ['']);
    }
  }

  async daily(now) {
    const { timezone, summary_time } = this.db.settings;
    if (!this.db.sources().length) return;
    const local = new Date(now).toLocaleString('sv-SE', { timeZone: timezone }); // 2026-01-31 08:00:00
    const [day, time] = local.split(' ');
    if (time.slice(0, 5) < summary_time || this.db.get('SELECT 1 FROM summaries WHERE day=?', day)) return;
    await this.summary(now, day);
  }

  /** Une seule rédaction à la fois ; une demande concurrente renvoie null. */
  async summary(now = Date.now(), day = null) {
    if (this.#summary) return null;
    this.#summary = writeSummary(this.db, this.ai, now, day);
    try { return await this.#summary; } finally { this.#summary = null; }
  }
}
