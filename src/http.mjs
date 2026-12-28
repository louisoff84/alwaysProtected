// API HTTP et site web. Trois identités : le site (session), l'application (appareil), les agents (machine).
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import qrcode from 'qrcode-generator';
import { checkPassword, cleanCode, hash, hashPassword, Limiter, newCode, newToken, same } from './auth.mjs';
import { proxmoxConnect } from './probes.mjs';
import * as valid from './validate.mjs';

const ROOT = new URL('..', import.meta.url);
const file = (path, type) => ({ type, body: readFileSync(new URL(path, ROOT)) });
const STATIC = {
  '/': file('public/index.html', 'text/html; charset=utf-8'), '/app.js': file('public/app.js', 'text/javascript; charset=utf-8'),
  '/style.css': file('public/style.css', 'text/css; charset=utf-8'), '/icon.svg': file('public/icon.svg', 'image/svg+xml'),
  '/barlow-400.woff2': file('public/barlow-400.woff2', 'font/woff2'), '/barlow-600.woff2': file('public/barlow-600.woff2', 'font/woff2'),
  '/agent.mjs': file('agent/agent.mjs', 'text/javascript; charset=utf-8'), '/install.sh': file('agent/install.sh', 'text/plain; charset=utf-8'),
};
const SESSION_MS = 30 * 864e5;
const PAIR_MS = 10 * 6e4;
const MAX_BODY = 1 << 20;

class HttpError extends Error { constructor(code, message) { super(message); this.code = code; } }

async function body(req) {
  // Exiger du JSON empêche aussi un autre site d'envoyer un formulaire à la place de l'utilisateur.
  if (!req.headers['content-type']?.startsWith('application/json')) throw new HttpError(415, 'JSON attendu');
  const chunks = [];
  let size = 0;
  for await (const c of req) { if ((size += c.length) > MAX_BODY) throw new HttpError(413, 'Requête trop grande'); chunks.push(c); }
  let v;
  try { v = JSON.parse(Buffer.concat(chunks)); } catch { throw new HttpError(400, 'JSON invalide'); }
  if (!v || typeof v !== 'object') throw new HttpError(400, 'JSON invalide');
  return v;
}

export function createApp({ db, monitor, ai }) {
  const limiter = new Limiter();
  const admin = () => db.getSetting('admin', null);
  let setupCode = admin() ? null : newCode();
  let pairing = null; // { code, until }

  const ip = (req) => req.headers['cf-connecting-ip'] ?? req.socket.remoteAddress;
  const bearer = (req) => /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
  const cookie = (req) => /(?:^|;\s*)ap_session=([0-9a-f]{64})/.exec(req.headers.cookie ?? '')?.[1];
  const session = (req) => { const t = cookie(req); return t && db.get('SELECT * FROM sessions WHERE token=? AND expires>?', hash(t), Date.now()); };
  const device = (req) => {
    const t = bearer(req), d = t && db.get('SELECT * FROM devices WHERE token=?', hash(t));
    if (d && Date.now() - d.seen > 6e4) db.run('UPDATE devices SET seen=? WHERE id=?', Date.now(), d.id);
    return d;
  };
  const setSession = (req, res, token, maxAge) => {
    const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    res.setHeader('set-cookie', `ap_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure}`);
  };
  const openSession = (req, res) => {
    const t = newToken();
    db.run('INSERT INTO sessions VALUES(?,?)', hash(t), Date.now() + SESSION_MS);
    setSession(req, res, t, SESSION_MS / 1000);
  };
  const guard = async (req, check, message) => {
    if (limiter.blocked(ip(req))) throw new HttpError(429, "Trop d'essais. Réessayez dans 15 minutes.");
    if (await check()) return;
    limiter.fail(ip(req));
    throw new HttpError(403, message);
  };
  const unique = (fn) => { try { return fn(); } catch (e) { if (/UNIQUE/.test(e.message)) throw new HttpError(409, 'Ce nom est déjà utilisé.'); throw e; } };
  const found = (r) => { if (!r.changes) throw new HttpError(404, 'Introuvable'); return { ok: true }; };

  const routes = [];
  const on = (who, method, path, fn) => routes.push({ who, method, re: new RegExp(`^${path.replace(':id', '(\\d+)')}$`), fn });

  on('all', 'GET', '/api/session', ({ req }) => ({ setup: !admin(), logged: Boolean(session(req)) }));
  on('all', 'POST', '/api/setup', async ({ req, res, data }) => {
    if (admin()) throw new HttpError(409, 'Déjà configuré.');
    await guard(req, () => same(cleanCode(data.code), setupCode), 'Code de démarrage incorrect.');
    if (typeof data.password !== 'string' || data.password.length < 12 || data.password.length > 200) throw new HttpError(400, 'Mot de passe : 12 caractères minimum.');
    const h = await hashPassword(data.password);
    if (admin()) throw new HttpError(409, 'Déjà configuré.');
    db.setSetting('admin', h);
    setupCode = null;
    openSession(req, res);
    return { ok: true };
  });
  on('all', 'POST', '/api/login', async ({ req, res, data }) => {
    if (!admin()) throw new HttpError(409, 'Pas encore configuré.');
    await guard(req, () => checkPassword(data.password, admin()), 'Mot de passe incorrect.');
    openSession(req, res);
    return { ok: true };
  });
  on('session', 'POST', '/api/logout', ({ req, res }) => {
    db.run('DELETE FROM sessions WHERE token=?', hash(cookie(req)));
    setSession(req, res, '', 0);
    return { ok: true };
  });
  on('all', 'POST', '/api/pair', async ({ req, data }) => {
    await guard(req, () => pairing && pairing.until > Date.now() && same(cleanCode(data.code), pairing.code), 'Code incorrect ou expiré.');
    pairing = null; // utilisable une seule fois
    const token = newToken();
    db.run('INSERT INTO devices(name,token,created,seen) VALUES(?,?,?,?)', String(data.name || 'Téléphone').slice(0, 60), hash(token), Date.now(), Date.now());
    return { token, last_event_id: db.lastEventId() };
  });

  // --- Agents
  on('host', 'POST', '/api/agent/report', ({ who, data }) => {
    monitor.report(who, valid.report(data));
    return { services: who.services, actions: data.can_repair === true ? monitor.repair.take(`host/${who.id}`) : [] };
  });
  on('host', 'POST', '/api/agent/result', ({ who, data }) =>
    ({ ok: monitor.repair.finish(Number(data.id) || 0, `host/${who.id}`, data.ok === true, String(data.result ?? '').slice(0, 2000)) }));

  // --- Lecture : site et application
  on('user', 'GET', '/api/status', () => {
    const open = db.openAlerts(), now = Date.now();
    const recent = db.all('SELECT source,severity,title,opened,resolved FROM alerts WHERE resolved IS NULL OR resolved>? ORDER BY opened', now - 864e5);
    return { now, sources: db.sources().map((s) => {
      const snap = db.snapshot(s.source), mine = open.filter((a) => a.source === s.source);
      const state = !snap ? 'unknown' : mine.some((a) => a.severity === 'critical') ? 'critical' : mine.length ? 'warning' : 'ok';
      return { ...s, state, seen: snap?.ts ?? null, data: snap?.data ?? null, alerts: recent.filter((a) => a.source === s.source).map(({ source, ...a }) => a) };
    }), thresholds: db.settings.thresholds, summary: db.get('SELECT ts,title,body FROM summaries ORDER BY id DESC LIMIT 1') ?? null, open_alerts: open.length, pending: db.get("SELECT COUNT(*) n FROM proposals WHERE status='pending'").n };
  });
  on('user', 'GET', '/api/alerts', () => db.all('SELECT * FROM alerts WHERE resolved IS NULL OR resolved>? ORDER BY resolved IS NOT NULL, opened DESC LIMIT 200', Date.now() - 7 * 864e5));
  on('user', 'GET', '/api/proposals', () => { monitor.repair.expire(); return db.all("SELECT * FROM proposals ORDER BY status<>'pending', id DESC LIMIT 50"); });
  on('user', 'GET', '/api/summaries', () => db.all('SELECT * FROM summaries ORDER BY id DESC LIMIT 30'));
  on('user', 'POST', '/api/summaries', async () => (await monitor.summary()) ?? Promise.reject(new HttpError(409, 'Un résumé est déjà en cours de rédaction.')));
  // Attente longue : la réponse part dès qu'une notification existe (Cloudflare coupe à 100 s).
  on('user', 'GET', '/api/events', async ({ req, res, query }) => {
    const after = Number(query.get('after')) || 0;
    const until = Date.now() + Math.min(Math.max(Number(query.get('wait')) || 0, 0), 55) * 1000;
    for (;;) {
      const events = db.all('SELECT * FROM events WHERE id>? ORDER BY id LIMIT 100', after), last = db.lastEventId(), left = until - Date.now();
      if (events.length || last < after || left <= 0 || res.destroyed) return { events, last_event_id: last };
      await new Promise((resolve) => {
        const done = () => { clearTimeout(timer); db.off('event', done); res.off('close', done); resolve(); };
        const timer = setTimeout(done, left);
        db.on('event', done);
        res.on('close', done);
      });
      if (!(device(req) || session(req))) throw new HttpError(401, 'Accès révoqué'); // révoqué pendant l'attente
    }
  });

  // --- Approbation : uniquement depuis un téléphone associé, jamais depuis le site
  on('device', 'POST', '/api/proposals/:id/decision', ({ who, id, data }) => {
    if (typeof data.approve !== 'boolean') throw new HttpError(400, 'Décision invalide');
    const error = monitor.repair.decide(id, data.approve, who.name);
    if (error) throw new HttpError(409, error);
    return { ok: true };
  });

  // --- Configuration : site uniquement
  on('session', 'GET', '/api/config', () => {
    const { ai_key, ...settings } = db.settings;
    return { settings: { ...settings, has_ai_key: Boolean(ai_key) }, hosts: db.hosts().map(({ token, ...h }) => h), sites: db.sites(),
      proxmox: db.proxmox().map(({ secret, ...p }) => p), devices: db.all('SELECT id, name, created, seen FROM devices ORDER BY id') };
  });
  on('session', 'PUT', '/api/settings', ({ data }) => { db.saveConfig(valid.settings(data, db.settings)); return { ok: true }; });
  on('session', 'POST', '/api/ai-test', async () => {
    try { return { ok: true, model: (await ai.ask('Réponds uniquement : OK', { test: true }, 200)).model }; } catch (e) { throw new HttpError(502, e.message); }
  });
  on('session', 'POST', '/api/hosts', ({ data }) => {
    const h = valid.host(data), token = newToken();
    unique(() => db.run('INSERT INTO hosts(name,token,services) VALUES(?,?,?)', h.name, hash(token), JSON.stringify(h.services)));
    return { token };
  });
  on('session', 'PUT', '/api/hosts/:id', ({ id, data }) => {
    const h = valid.host(data);
    return found(unique(() => db.run('UPDATE hosts SET name=?, services=? WHERE id=?', h.name, JSON.stringify(h.services), id)));
  });
  on('session', 'POST', '/api/hosts/:id/token', ({ id }) => { const token = newToken(); found(db.run('UPDATE hosts SET token=? WHERE id=?', hash(token), id)); return { token }; });

  const crud = (table, parse) => {
    const save = (id, data) => {
      const v = parse(data, id && db.get(`SELECT * FROM ${table} WHERE id=?`, id));
      const keys = Object.keys(v), values = Object.values(v).map((x) => (Array.isArray(x) ? JSON.stringify(x) : x));
      return unique(() => (id ? db.run(`UPDATE ${table} SET ${keys.map((k) => `${k}=?`)} WHERE id=?`, ...values, id)
        : db.run(`INSERT INTO ${table}(${keys}) VALUES(${keys.map(() => '?')})`, ...values)));
    };
    const source = (id) => `${table === 'sites' ? 'site' : table}/${id}`;
    on('session', 'POST', `/api/${table}`, ({ data }) => { save(0, data); return { ok: true }; });
    on('session', 'PUT', `/api/${table}/:id`, ({ id, data }) => { const r = found(save(id, data)); monitor.reset(source(id)); return r; });
  };
  crud('sites', valid.site);
  crud('proxmox', valid.proxmox);
  // Le mot de passe administrateur sert une fois, à créer un accès limité. Il n'est jamais enregistré.
  on('session', 'POST', '/api/proxmox/connect', async ({ data }) => {
    const v = valid.proxmoxLogin(data);
    if (db.get('SELECT 1 FROM proxmox WHERE name=?', v.name)) throw new HttpError(409, 'Ce nom est déjà utilisé.');
    let r;
    try { r = await proxmoxConnect(v); } catch (e) { throw new HttpError(502, e.message); }
    if (r.confirm) return r;
    unique(() => db.run('INSERT INTO proxmox(name,url,token_id,secret,fingerprint,must_run) VALUES(?,?,?,?,?,?)', v.name, v.url, r.token_id, r.secret, r.fingerprint, '[]'));
    return { ok: true };
  });
  for (const [table, kind] of [['hosts', 'host'], ['sites', 'site'], ['proxmox', 'proxmox']]) {
    on('session', 'DELETE', `/api/${table}/:id`, ({ id }) => { const r = found(db.run(`DELETE FROM ${table} WHERE id=?`, id)); db.forget(`${kind}/${id}`, Date.now()); return r; });
  }
  on('session', 'DELETE', '/api/devices/:id', ({ id }) => found(db.run('DELETE FROM devices WHERE id=?', id)));
  on('session', 'POST', '/api/pairing', () => {
    const url = db.settings.public_url;
    if (!url) throw new HttpError(400, "Enregistrez d'abord l'adresse publique dans les réglages.");
    pairing = { code: newCode(), until: Date.now() + PAIR_MS };
    const qr = qrcode(0, 'M');
    qr.addData(`alwaysprotected://pair?${new URLSearchParams({ url, code: pairing.code })}`);
    qr.make();
    return { url, code: pairing.code, until: pairing.until, svg: qr.createSvgTag({ cellSize: 5, margin: 20 }) };
  });

  const identify = {
    all: () => true, session, device, user: (req) => device(req) ?? session(req),
    host: (req) => { const t = bearer(req), h = t && db.get('SELECT * FROM hosts WHERE token=?', hash(t)); return h && { ...h, services: JSON.parse(h.services) }; },
  };

  const server = createServer(async (req, res) => {
    const send = (code, value) => { if (!res.destroyed) res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(value)); };
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('content-security-policy', "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'");
    try {
      const url = new URL(req.url, 'http://x');
      if (req.method === 'GET' || req.method === 'HEAD') {
        if (url.pathname === '/healthz') return send(200, { ok: true });
        const f = STATIC[url.pathname];
        if (f) return res.writeHead(200, { 'content-type': f.type, 'cache-control': 'no-cache' }).end(req.method === 'HEAD' ? undefined : f.body);
      }
      for (const r of routes) {
        const m = r.method === req.method && r.re.exec(url.pathname);
        if (!m) continue;
        const who = identify[r.who](req);
        if (!who) throw new HttpError(401, 'Connexion requise');
        const data = req.method === 'POST' || req.method === 'PUT' ? await body(req) : {};
        return send(200, await r.fn({ req, res, who, data, query: url.searchParams, id: Number(m[1]) }));
      }
      throw new HttpError(404, 'Introuvable');
    } catch (e) {
      const code = e instanceof HttpError ? e.code : e instanceof valid.Invalid ? 400 : 500;
      if (code === 500) console.error(req.method, req.url.split('?')[0], e);
      if (code === 413) res.setHeader('connection', 'close');
      send(code, { error: code === 500 ? 'Erreur interne' : e.message });
    }
  });
  server.setupCode = () => setupCode;
  return server;
}
