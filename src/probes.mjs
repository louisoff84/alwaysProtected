// Contrôles à distance : sites web, noms de domaine, Proxmox.
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

const UA = 'alwaysProtected';
const MAX_BODY = 2 << 20;
const TLS_ERRORS = {
  CERT_HAS_EXPIRED: 'certificat TLS expiré', ERR_TLS_CERT_ALTNAME_INVALID: 'le certificat TLS ne correspond pas au nom du site',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'certificat TLS auto-signé', UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'chaîne de certificats TLS incomplète',
};
const NET_ERRORS = { ECONNREFUSED: 'connexion refusée', ENOTFOUND: 'nom introuvable (DNS)', EAI_AGAIN: 'résolution DNS impossible', ECONNRESET: 'connexion coupée', EHOSTUNREACH: 'machine injoignable' };

/** Une requête sur une connexion neuve, pour tester aussi le DNS, le TCP et le TLS. */
function request(url, { signal, wantBody }) {
  return new Promise((resolve, reject) => {
    const mod = url.protocol === 'https:' ? https : http;
    // Le certificat est vérifié juste après : on veut sa date même quand il est invalide.
    const req = mod.get(url, { agent: false, signal, rejectUnauthorized: false, headers: { 'user-agent': UA } }, (res) => {
      const secure = url.protocol === 'https:';
      const out = {
        status: res.statusCode, location: res.headers.location, body: '',
        cert: secure ? Date.parse(res.socket.getPeerCertificate().valid_to) || null : null,
        tlsError: secure && !res.socket.authorized ? String(res.socket.authorizationError) : '',
      };
      if (!wantBody) { res.destroy(); return resolve(out); }
      const chunks = [];
      let size = 0;
      const done = () => { out.body = Buffer.concat(chunks).toString(); resolve(out); };
      res.on('data', (c) => { chunks.push(c); if ((size += c.length) > MAX_BODY) { done(); res.destroy(); } });
      res.on('end', done);
      res.on('error', reject);
    });
    req.on('error', reject);
  });
}

export async function checkSite(site, timeout = 10_000) {
  const r = { url: site.url, up: false, status: 0, latency_ms: 0, error: '', cert_expires: null, domain_expires: null };
  const start = performance.now();
  const signal = AbortSignal.timeout(timeout);
  try {
    let url = new URL(site.url), res;
    for (let hop = 0; ; hop++) {
      res = await request(url, { signal, wantBody: Boolean(site.contains) });
      if (hop === 0) r.cert_expires = res.cert;
      if (res.tlsError) throw new Error(TLS_ERRORS[res.tlsError] ?? `certificat TLS invalide (${res.tlsError})`);
      const redirect = [301, 302, 303, 307, 308].includes(res.status) && res.location && res.status !== site.status;
      if (!redirect) break;
      if (hop === 5) throw new Error('trop de redirections');
      url = new URL(res.location, url);
      if (!/^https?:$/.test(url.protocol)) throw new Error('redirection vers une adresse non web');
    }
    r.status = res.status;
    if (site.status ? res.status !== site.status : res.status >= 400) throw new Error(`code HTTP ${res.status}`);
    if (site.contains && !res.body.includes(site.contains)) throw new Error(`texte attendu « ${site.contains} » absent de la page`);
    r.up = true;
  } catch (e) {
    r.error = signal.aborted ? `pas de réponse en ${timeout / 1000} s` : NET_ERRORS[e.code] ?? e.message;
  }
  r.latency_ms = Math.round(performance.now() - start);
  return r;
}

/** Date d'expiration du domaine via RDAP, ou null. Essaie www.exemple.fr puis exemple.fr. */
export async function domainExpiry(hostname, base = 'https://rdap.org/domain/') {
  if (net.isIP(hostname.replace(/[[\]]/g, '')) || /(^|\.)(local|lan|home|internal|localhost|arpa)$/.test(hostname)) return null;
  const labels = hostname.split('.');
  for (let i = 0; i < labels.length - 1; i++) {
    try {
      const res = await fetch(base + encodeURIComponent(labels.slice(i).join('.')), { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) { await res.body?.cancel(); continue; }
      const doc = await res.json();
      const e = doc.events?.find((x) => x.eventAction === 'expiration');
      if (e) return Date.parse(e.eventDate) || null;
    } catch { return null; }
  }
  return null;
}

const normal = (fp) => fp.replaceAll(':', '').toLowerCase();

/** Appel à l'API Proxmox. L'empreinte est vérifiée avant l'envoi du jeton. */
export async function proxmoxCall(p, method, path, signal = AbortSignal.timeout(15_000)) {
  const url = new URL(p.url.replace(/\/+$/, '') + '/api2/json' + path);
  const headers = { host: url.host, authorization: `PVEAPIToken=${p.token_id}=${p.secret}`, 'user-agent': UA };
  let socket;
  if (url.protocol === 'https:') {
    const host = url.hostname.replace(/[[\]]/g, '');
    socket = await new Promise((resolve, reject) => {
      const s = tls.connect({ host, port: url.port || 443, servername: net.isIP(host) ? '' : host, rejectUnauthorized: !p.fingerprint });
      const abort = () => s.destroy(new Error('Proxmox ne répond pas'));
      signal.addEventListener('abort', abort, { once: true });
      s.once('error', reject);
      s.once('secureConnect', () => {
        if (p.fingerprint && normal(s.getPeerCertificate().fingerprint256) !== normal(p.fingerprint)) {
          s.destroy();
          return reject(new Error("l'empreinte du certificat ne correspond pas"));
        }
        resolve(s);
      });
    });
  }
  return new Promise((resolve, reject) => {
    const opt = { method, signal, headers, host: url.hostname, port: url.port || 80, path: url.pathname };
    // Sans « agent », Node utilise bien la connexion déjà vérifiée.
    if (socket) opt.createConnection = () => socket; else opt.agent = false;
    const req = http.request(opt, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => {
        socket?.destroy();
        if (res.statusCode !== 200) return reject(new Error(`API Proxmox : code ${res.statusCode} ${res.statusMessage}`));
        try { resolve(JSON.parse(Buffer.concat(chunks)).data); } catch { reject(new Error('réponse Proxmox illisible')); }
      });
    });
    req.on('error', (e) => { socket?.destroy(); reject(e); });
    req.end();
  });
}

export async function checkProxmox(p) {
  const r = { error: '', nodes: [], guests: [], storages: [] };
  const ratio = (a, b) => (b > 0 ? (a / b) * 100 : 0);
  try {
    for (const d of await proxmoxCall(p, 'GET', '/cluster/resources')) {
      if (d.type === 'node') r.nodes.push({ name: d.node, online: d.status === 'online', cpu: (d.cpu ?? 0) * 100, memory: ratio(d.mem, d.maxmem) });
      else if ((d.type === 'qemu' || d.type === 'lxc') && !d.template) r.guests.push({ id: d.vmid, name: d.name ?? '', type: d.type, node: d.node, status: d.status });
      else if (d.type === 'storage' && d.maxdisk > 0) r.storages.push({ name: d.storage, node: d.node, percent: ratio(d.disk, d.maxdisk) });
    }
    if (!r.nodes.length) r.error = 'aucun nœud visible : donnez le rôle PVEAuditor au jeton';
  } catch (e) {
    r.error = NET_ERRORS[e.code] ?? e.message;
  }
  return r;
}
