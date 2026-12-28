import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Db } from '../src/db.mjs';
import { Ai } from '../src/ai.mjs';
import { Monitor } from '../src/monitor.mjs';
import { createApp } from '../src/http.mjs';

const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${s.address().port}`)));
const settings = { public_url: 'https://m.example.com', timezone: 'Europe/Paris', retention_days: 14, summary_time: '08:00', ai_key: 'cle-secrete', ai_model: 'm/x', ai_repair: true, ai_daily_limit: 5,
  thresholds: { cpu: 90, memory: 90, disk: 85, disk_critical: 95, cert_days: 14, domain_days: 30, host_timeout_s: 180 } };
const REPORT = { cpu: 1, load: 0, memory: 10, disks: [{ mount: '/', percent: 20 }], units: [], can_repair: true, containers: [{ name: 'web', state: 'restarting', exit_code: 1, restart_policy: 'always' }] };

async function setup(t) {
  const ai = { reply: '{}', status: 200, calls: [] };
  const aiServer = http.createServer(async (q, r) => {
    let b = '';
    for await (const c of q) b += c;
    ai.calls.push({ auth: q.headers.authorization, url: q.url, ...JSON.parse(b) });
    r.statusCode = ai.status;
    r.end(JSON.stringify(ai.status === 200 ? { model: 'm/x-1', choices: [{ message: { content: ai.reply } }] } : { error: { message: 'refusé' } }));
  });
  const db = new Db(':memory:');
  const client = new Ai(db, { base: await listen(aiServer), retryMs: 1 });
  const monitor = new Monitor(db, client);
  const app = createApp({ db, monitor, ai: client });
  const base = await listen(app);
  t.after(() => { for (const s of [app, aiServer]) { s.closeAllConnections(); s.close(); } });
  const call = async (method, path, { data, token, cookie } = {}) => {
    const res = await fetch(base + path, { method, headers: { ...(data && { 'content-type': 'application/json' }), ...(token && { authorization: `Bearer ${token}` }), ...(cookie && { cookie }) }, body: data && JSON.stringify(data) });
    return { code: res.status, doc: await res.json(), cookie: res.headers.get('set-cookie')?.split(';')[0], raw: res.headers.get('set-cookie') };
  };
  return { ai, db, monitor, app, base, call };
}

async function ready(t) {
  const x = await setup(t);
  const { cookie } = await x.call('POST', '/api/setup', { data: { code: x.app.setupCode(), password: 'motdepasse-long' } });
  assert.equal((await x.call('PUT', '/api/settings', { cookie, data: settings })).code, 200);
  const host = (await x.call('POST', '/api/hosts', { cookie, data: { name: 'vps', services: ['nginx'] } })).doc.token;
  const pair = (await x.call('POST', '/api/pairing', { cookie, data: {} })).doc;
  const device = (await x.call('POST', '/api/pair', { data: { code: pair.code.toLowerCase(), name: 'Pixel' } })).doc.token;
  return { ...x, cookie, host, device, code: pair.code };
}
const until = async (fn) => { for (let i = 0; i < 200; i++) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 10)); } throw new Error('délai dépassé'); };

test('première configuration et connexion', async (t) => {
  const { call, app, base } = await setup(t);
  assert.equal((await call('POST', '/api/setup', { data: { code: 'AAAAAAAAAA', password: 'motdepasse-long' } })).code, 403);
  assert.equal((await call('POST', '/api/setup', { data: { code: app.setupCode(), password: 'court' } })).code, 400);
  const ok = await call('POST', '/api/setup', { data: { code: app.setupCode(), password: 'motdepasse-long' } });
  assert.match(ok.raw, /HttpOnly; SameSite=Strict/);
  assert.equal((await call('POST', '/api/setup', { data: { code: 'x', password: 'motdepasse-long' } })).code, 409);
  assert.equal((await fetch(`${base}/api/login`, { method: 'POST', body: 'password=x' })).status, 415);
  for (let i = 0; i < 9; i++) assert.equal((await call('POST', '/api/login', { data: { password: 'faux' } })).code, 403);
  assert.equal((await call('POST', '/api/login', { data: { password: 'motdepasse-long' } })).code, 429);
  assert.equal((await call('POST', '/api/logout', { cookie: ok.cookie, data: {} })).code, 200);
  assert.equal((await call('GET', '/api/config', { cookie: ok.cookie })).code, 401);
});

test('chaque identité reste dans son rôle', async (t) => {
  const { call, cookie, host, device, code } = await ready(t);
  assert.equal((await call('POST', '/api/pair', { data: { code, name: 'b' } })).code, 403, 'le code ne sert qu’une fois');
  for (const [path, who] of [['/api/config', { token: device }], ['/api/config', { token: host }], ['/api/status', { token: host }], ['/api/status', {}]]) assert.equal((await call('GET', path, who)).code, 401);
  assert.equal((await call('POST', '/api/agent/report', { token: device, data: REPORT })).code, 401);
  assert.equal((await call('POST', '/api/proposals/1/decision', { cookie, data: { approve: true } })).code, 401, 'le site ne peut pas approuver');
  const cfg = await call('GET', '/api/config', { cookie });
  assert.ok(!JSON.stringify(cfg.doc).includes('cle-secrete'));
  assert.deepEqual(cfg.doc.hosts, [{ id: 1, name: 'vps', services: ['nginx.service'] }]);
  await call('DELETE', '/api/devices/1', { cookie });
  assert.equal((await call('GET', '/api/status', { token: device })).code, 401, 'un téléphone révoqué est coupé');
});

test('validation des formulaires', async (t) => {
  const { call, cookie, db } = await ready(t);
  const site = { name: 'web', url: 'https://example.com', interval: 60 };
  assert.equal((await call('POST', '/api/sites', { cookie, data: site })).code, 200);
  assert.equal((await call('POST', '/api/sites', { cookie, data: site })).code, 409);
  assert.equal((await call('PUT', '/api/sites/1', { cookie, data: { ...site, contains: 'ok' } })).code, 200);
  assert.equal(db.sites()[0].contains, 'ok');
  for (const bad of [{ ...site, name: 'b', url: 'file:///etc/passwd' }, { ...site, name: '' }, { ...site, name: 'c', interval: 1 }]) assert.equal((await call('POST', '/api/sites', { cookie, data: bad })).code, 400);
  assert.equal((await call('POST', '/api/hosts', { cookie, data: { name: 'x', services: ['a; rm -rf /'] } })).code, 400);
  const pve = { name: 'pve', url: 'https://10.0.0.1:8006', token_id: 'u@pve!t', secret: 's3cret', must_run: [100] };
  assert.equal((await call('POST', '/api/proxmox', { cookie, data: pve })).code, 200);
  assert.equal((await call('PUT', '/api/proxmox/1', { cookie, data: { ...pve, secret: '', name: 'pve2' } })).code, 200);
  assert.deepEqual([db.proxmox()[0].secret, db.proxmox()[0].name], ['s3cret', 'pve2'], 'un secret vide reste inchangé');
  await call('PUT', '/api/settings', { cookie, data: { ...settings, ai_key: '' } });
  assert.equal(db.settings.ai_key, 'cle-secrete');
  assert.equal((await call('PUT', '/api/settings', { cookie, data: { ...settings, timezone: 'Mars/Base' } })).code, 400);
  await call('DELETE', '/api/sites/1', { cookie });
  assert.equal(db.sites().length, 0);
});

test("alerte, proposition de l'IA, approbation, exécution", async (t) => {
  const { call, host, device, ai, db } = await ready(t);
  ai.reply = 'Voici :\n```json\n{"diagnostic": "Le conteneur web redémarre en boucle.", "choix": 0}\n```';
  const waiting = call('GET', '/api/events?after=0&wait=20', { token: device });
  const report = () => call('POST', '/api/agent/report', { token: host, data: REPORT });
  assert.deepEqual((await report()).doc, { services: ['nginx.service'], actions: [] });
  await report();
  assert.match((await waiting).doc.events[0].title, /web redémarre en boucle/);

  const p = await until(async () => (await call('GET', '/api/proposals', { token: device })).doc[0]);
  assert.deepEqual([p.status, p.action, p.target, p.title], ['pending', 'restart_container', 'web', 'Redémarrer le conteneur web sur vps']);
  assert.equal(ai.calls[0].auth, 'Bearer cle-secrete');
  assert.deepEqual((await report()).doc.actions, [], 'rien ne part avant approbation');

  const decide = (approve) => call('POST', `/api/proposals/${p.id}/decision`, { token: device, data: { approve } });
  assert.equal((await decide(true)).code, 200);
  assert.equal((await decide(false)).code, 409);
  assert.equal((await call('POST', '/api/agent/result', { token: host, data: { id: p.id, ok: true, result: 'x' } })).doc.ok, false, 'pas de résultat avant remise');
  assert.deepEqual((await report()).doc.actions, [{ id: p.id, action: 'restart_container', target: 'web' }]);
  assert.deepEqual((await report()).doc.actions, [], 'une action est remise une seule fois');
  assert.equal((await call('POST', '/api/agent/result', { token: host, data: { id: p.id, ok: true, result: 'Fait.' } })).doc.ok, true);
  const done = db.get('SELECT * FROM proposals WHERE id=?', p.id);
  assert.deepEqual([done.status, done.result, done.decided_by], ['done', 'Fait.', 'Pixel']);
});

test("l'IA ne peut pas sortir de la liste, et une approbation périmée n'agit pas", async (t) => {
  const { host, call, ai, db, monitor } = await ready(t);
  const analyse = async (choix) => { ai.reply = JSON.stringify({ diagnostic: 'd', choix }); await monitor.repair.analyse(1); return db.get('SELECT COUNT(*) n FROM proposals').n; };
  db.saveConfig({ ...db.settings, ai_repair: false });
  for (let i = 0; i < 2; i++) await call('POST', '/api/agent/report', { token: host, data: REPORT });
  db.saveConfig({ ...db.settings, ai_repair: true });
  for (const c of [null, 99, -1, 'rm -rf /', { action: 'sh' }]) assert.equal(await analyse(c), 0);
  assert.equal(await analyse(0), 0, 'limite de 5 analyses par jour');
  assert.equal(ai.calls.length, 5);
  assert.equal(db.openAlerts()[0].advice, 'd');
  db.saveConfig({ ...db.settings, ai_daily_limit: 50 });
  assert.equal(await analyse(0), 1);
  assert.equal(await analyse(0), 1, 'pas de doublon');

  assert.equal(monitor.repair.decide(1, true, 'Pixel'), undefined);
  assert.deepEqual(monitor.repair.take('host/1', Date.now() + 6 * 6e4), []);
  assert.match(db.get('SELECT result FROM proposals').result, /Annulé/);
  assert.equal(await analyse(0), 2);
  for (let i = 0; i < 2; i++) await call('POST', '/api/agent/report', { token: host, data: { ...REPORT, containers: [] } });
  assert.match(monitor.repair.decide(2, true, 'Pixel'), /plus en attente/, "l'alerte est résolue : la proposition tombe");
});

test('machine en lecture seule et rapport malformé', async (t) => {
  const { host, call, monitor } = await ready(t);
  assert.equal((await call('POST', '/api/agent/report', { token: host, data: { ...REPORT, can_repair: false } })).code, 200);
  assert.deepEqual(monitor.repair.candidates(Date.now()), []);
  assert.equal((await call('POST', '/api/agent/report', { token: host, data: { cpu: 'x', disks: [null, 3], containers: 'non' } })).code, 200);
});

test('résumé quotidien, avec repli sans IA', async (t) => {
  const { monitor, ai, db } = await ready(t);
  const at = (d, h, m) => Date.UTC(2026, 2, d, h - 1, m); // Paris = UTC+1 en mars
  ai.reply = '## Tout va bien\n\nRien à faire.';
  await monitor.daily(at(1, 7, 59));
  assert.equal(ai.calls.length, 0);
  await monitor.daily(at(1, 8, 0));
  await monitor.daily(at(1, 8, 1));
  assert.equal(ai.calls.length, 1);
  assert.match(ai.calls[0].messages[1].content, /"sources_sans_donnees_recentes":\["vps"\]/);
  assert.deepEqual({ ...db.get('SELECT title, body, model FROM summaries') }, { title: 'Tout va bien', body: 'Rien à faire.', model: 'm/x-1' });
  ai.status = 401;
  await monitor.daily(at(2, 9, 0));
  assert.equal(ai.calls.length, 2, 'une clé refusée ne se réessaie pas');
  assert.match(db.get('SELECT title FROM summaries ORDER BY id DESC').title, /sans données/);
});

test('machine muette', async (t) => {
  const { monitor, host, call, db } = await ready(t);
  await call('POST', '/api/agent/report', { token: host, data: { ...REPORT, containers: [] } });
  monitor.offline(Date.now() + 1000);
  assert.equal(db.openAlerts().length, 0);
  monitor.offline(Date.now() + 200_000);
  assert.match(db.openAlerts()[0].title, /vps ne répond plus/);
});

test('Proxmox : le mot de passe root crée un accès limité puis est oublié', async (t) => {
  const { call, cookie, db, device } = await ready(t);
  const dir = mkdtempSync(join(tmpdir(), 'ap-')), PASSWORD = ' mot de passe & root=1 ', log = [], users = [];
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '30', '-subj', '/CN=pve', '-keyout', join(dir, 'k'), '-out', join(dir, 'c')], { stdio: 'ignore' });
  let tfa = false;
  const pve = https.createServer({ key: readFileSync(join(dir, 'k')), cert: readFileSync(join(dir, 'c')) }, async (q, r) => {
    let b = '';
    for await (const c of q) b += c;
    const f = Object.fromEntries(new URLSearchParams(b)), path = decodeURIComponent(q.url.replace('/api2/json', ''));
    log.push([q.method, path, f]);
    const send = (data, code = 200) => { r.statusCode = code; r.end(JSON.stringify({ data })); };
    if (path === '/access/ticket') {
      if (f['tfa-challenge']) return f.password === 'totp:123456' ? send({ ticket: 'PVE:ok', CSRFPreventionToken: 'csrf' }) : send(null, 401);
      if (f.username !== 'root@pam' || f.password !== PASSWORD) return send(null, 401);
      return tfa ? send({ ticket: 'PVE:!tfa!x', NeedTFA: 1 }) : send({ ticket: 'PVE:ok', CSRFPreventionToken: 'csrf' });
    }
    if (q.headers.cookie !== 'PVEAuthCookie=PVE%3Aok' || (q.method !== 'GET' && q.headers.csrfpreventiontoken !== 'csrf')) return send(null, 401);
    if (q.method === 'POST' && path === '/access/users') users.push(f);
    if (path.includes('/token/')) return send({ value: 'secret-du-jeton' });
    send(q.method === 'GET' ? (path === '/access/users' ? users : []) : null);
  });
  const url = (await listen(pve)).replace('http:', 'https:');
  t.after(() => { pve.closeAllConnections(); pve.close(); });
  const connect = (data, who = { cookie }) => call('POST', '/api/proxmox/connect', { ...who, data: { name: 'pve', url, password: PASSWORD, allow_start: true, ...data } });

  assert.equal((await connect({}, { token: device })).code, 401);
  assert.equal((await connect({ url: url.replace('https', 'http') })).code, 400);
  const { confirm } = (await connect({})).doc;
  assert.match(confirm, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
  assert.match((await connect({ fingerprint: '00'.repeat(32) })).doc.error, /empreinte/);
  assert.equal(log.length, 0, 'rien ne part avant confirmation du certificat');
  assert.match((await connect({ fingerprint: confirm, password: 'faux' })).doc.error, /refusé/);

  log.length = 0;
  assert.equal((await connect({ fingerprint: confirm })).code, 200);
  assert.deepEqual(log.filter(([m]) => m !== 'GET').slice(1).map(([m, p]) => `${m} ${p.replace(/ap-\w+/, 'ap')}`),
    ['POST /access/users', 'PUT /access/acl', 'POST /access/roles', 'PUT /access/acl', 'POST /access/users/alwaysprotected@pve/token/ap']);
  const saved = db.proxmox()[0];
  assert.match(saved.token_id, /^alwaysprotected@pve!ap-/);
  assert.deepEqual([saved.secret, saved.fingerprint], ['secret-du-jeton', confirm]);
  for (const table of ['settings', 'proxmox', 'events']) assert.ok(!JSON.stringify(db.all(`SELECT * FROM ${table}`)).includes('mot de passe & root'));

  tfa = true;
  log.length = 0;
  assert.match((await connect({ name: 'b', fingerprint: confirm })).doc.error, /double authentification/);
  assert.equal((await connect({ name: 'b', fingerprint: confirm, otp: '123 456', allow_start: false })).code, 200);
  assert.ok(!log.some(([, , f]) => f.privs), 'lecture seule sans autorisation de démarrage');
});

test("l'état donne les seuils, le dernier résumé et les alertes des dernières 24 h", async (t) => {
  const { call, cookie, host, device, db } = await ready(t), now = Date.now(), H = 36e5;
  await call('POST', '/api/agent/report', { token: host, data: { ...REPORT, containers: [] } });
  const [{ source }] = db.sources();
  const add = (title, opened, resolved) => db.run("INSERT INTO alerts(source,key,severity,title,detail,opened,resolved) VALUES(?,?,'warning',?,'',?,?)", source, title, title, opened, resolved);
  add('ancienne', now - 50 * H, now - 30 * H);
  add('résolue', now - 30 * H, now - 2 * H);
  add('ouverte', now - H, null);
  db.run("INSERT INTO summaries(ts,day,title,body,model) VALUES(?,'j','Titre','Texte','')", now);
  for (const who of [{ cookie }, { token: device }]) {
    const { code, doc } = await call('GET', '/api/status', who);
    assert.equal(code, 200);
    assert.deepEqual(doc.sources[0].alerts.map((a) => a.title), ['résolue', 'ouverte']);
    assert.equal(doc.sources[0].state, 'warning');
    assert.equal(doc.thresholds.disk, 85);
    assert.equal(doc.summary.title, 'Titre');
  }
});
