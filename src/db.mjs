// Stockage SQLite. Toutes les dates sont des millisecondes depuis 1970.
import { DatabaseSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';
import { chmodSync } from 'node:fs';

const SCHEMA = `
PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA cache_size=-2000; PRAGMA secure_delete=ON;
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS hosts(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, token TEXT NOT NULL UNIQUE, services TEXT NOT NULL DEFAULT '[]');
CREATE TABLE IF NOT EXISTS sites(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, url TEXT NOT NULL, interval INTEGER NOT NULL, status INTEGER NOT NULL, contains TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS proxmox(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, url TEXT NOT NULL, token_id TEXT NOT NULL, secret TEXT NOT NULL, fingerprint TEXT NOT NULL, must_run TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS devices(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, token TEXT NOT NULL UNIQUE, created INTEGER NOT NULL, seen INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS snapshots(source TEXT PRIMARY KEY, ts INTEGER NOT NULL, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS samples(source TEXT NOT NULL, metric TEXT NOT NULL, ts INTEGER NOT NULL, value REAL NOT NULL);
CREATE INDEX IF NOT EXISTS samples_ts ON samples(ts);
CREATE TABLE IF NOT EXISTS alerts(id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, key TEXT NOT NULL, severity TEXT NOT NULL,
  title TEXT NOT NULL, detail TEXT NOT NULL, advice TEXT NOT NULL DEFAULT '', opened INTEGER NOT NULL, resolved INTEGER);
CREATE UNIQUE INDEX IF NOT EXISTS alerts_open ON alerts(source, key) WHERE resolved IS NULL;
CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, kind TEXT NOT NULL, severity TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS summaries(id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, day TEXT UNIQUE, title TEXT NOT NULL, body TEXT NOT NULL, model TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS proposals(id INTEGER PRIMARY KEY AUTOINCREMENT, alert_id INTEGER NOT NULL, source TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL,
  title TEXT NOT NULL, effect TEXT NOT NULL, reason TEXT NOT NULL, status TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL, decided_by TEXT NOT NULL DEFAULT '', result TEXT NOT NULL DEFAULT '');
`;

export const DEFAULTS = {
  public_url: '', timezone: 'Europe/Paris', retention_days: 14,
  thresholds: { cpu: 90, memory: 90, disk: 85, disk_critical: 95, cert_days: 14, domain_days: 30, host_timeout_s: 180 },
  summary_time: '08:00', ai_key: '', ai_model: 'openrouter/auto', ai_repair: true, ai_daily_limit: 20,
};

export class Db extends EventEmitter {
  #cache = new Map();

  constructor(path) {
    super();
    this.setMaxListeners(0);
    this.sql = new DatabaseSync(path);
    this.sql.exec(SCHEMA);
    if (path !== ':memory:') chmodSync(path, 0o600); // contient la clé OpenRouter et le secret Proxmox
    this.settings = { ...DEFAULTS, ...this.getSetting('config', {}) };
    this.settings.thresholds = { ...DEFAULTS.thresholds, ...this.settings.thresholds };
  }

  #stmt(q) {
    let s = this.#cache.get(q);
    if (!s) this.#cache.set(q, (s = this.sql.prepare(q)));
    return s;
  }
  run(q, ...a) { return this.#stmt(q).run(...a); }
  get(q, ...a) { return this.#stmt(q).get(...a); }
  all(q, ...a) { return this.#stmt(q).all(...a); }
  tx(fn) {
    this.sql.exec('BEGIN');
    try { const r = fn(); this.sql.exec('COMMIT'); return r; } catch (e) { this.sql.exec('ROLLBACK'); throw e; }
  }
  close() { this.sql.close(); }

  getSetting(key, fallback) {
    const r = this.get('SELECT value FROM settings WHERE key=?', key);
    return r ? JSON.parse(r.value) : fallback;
  }
  setSetting(key, value) {
    this.run('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, JSON.stringify(value));
  }
  saveConfig(next) {
    this.setSetting('config', next);
    this.settings = next;
  }

  hosts() { return this.all('SELECT * FROM hosts ORDER BY name').map((h) => ({ ...h, services: JSON.parse(h.services) })); }
  sites() { return this.all('SELECT * FROM sites ORDER BY name'); }
  proxmox() { return this.all('SELECT * FROM proxmox ORDER BY name').map((p) => ({ ...p, must_run: JSON.parse(p.must_run) })); }
  sources() {
    return [['host', this.hosts()], ['site', this.sites()], ['proxmox', this.proxmox()]]
      .flatMap(([kind, list]) => list.map((x) => ({ source: `${kind}/${x.id}`, kind, id: x.id, name: x.name })));
  }

  snapshot(source) {
    const r = this.get('SELECT ts, data FROM snapshots WHERE source=?', source);
    return r && { ts: r.ts, data: JSON.parse(r.data) };
  }
  saveSnapshot(source, ts, data, metrics) {
    this.tx(() => {
      this.run('INSERT INTO snapshots VALUES(?,?,?) ON CONFLICT(source) DO UPDATE SET ts=excluded.ts, data=excluded.data', source, ts, JSON.stringify(data));
      for (const [m, v] of Object.entries(metrics)) if (Number.isFinite(v)) this.run('INSERT INTO samples VALUES(?,?,?,?)', source, m, ts, v);
    });
  }
  /** Oublie une source retirée de la configuration, sans notification. */
  forget(source, now) {
    this.tx(() => {
      this.run('DELETE FROM snapshots WHERE source=?', source);
      this.run('DELETE FROM samples WHERE source=?', source);
      this.run('UPDATE alerts SET resolved=? WHERE source=? AND resolved IS NULL', now, source);
      this.run("UPDATE proposals SET status='expired', updated=? WHERE source=? AND status IN ('pending','approved')", now, source);
    });
  }

  openAlerts() { return this.all('SELECT * FROM alerts WHERE resolved IS NULL ORDER BY opened DESC, id DESC'); }

  /** Ajoute une notification et réveille les téléphones en attente. */
  event(ts, kind, severity, title, body) {
    this.run('INSERT INTO events(ts,kind,severity,title,body) VALUES(?,?,?,?,?)', ts, kind, severity, title, body);
    setImmediate(() => this.emit('event'));
  }
  lastEventId() { return this.get("SELECT seq FROM sqlite_sequence WHERE name='events'")?.seq ?? 0; }

  purge(now) {
    const before = now - this.settings.retention_days * 864e5;
    for (const q of ['samples WHERE ts<?', 'events WHERE ts<?', 'summaries WHERE ts<?', 'alerts WHERE resolved<?']) this.run(`DELETE FROM ${q}`, before);
    this.run('DELETE FROM proposals WHERE updated<?', before);
    this.run('DELETE FROM sessions WHERE expires<?', now);
  }
}
