// Contrôle de tout ce qui vient de l'extérieur : formulaires et rapports des agents.
export class Invalid extends Error {}
const fail = (m) => { throw new Invalid(m); };

const text = (v, label, max = 200) => {
  if (typeof v !== 'string' || v.length > max) fail(`${label} : texte invalide`);
  return v.trim();
};
const name = (v) => {
  const s = text(v, 'Nom', 60);
  return s && !/[\p{Cc}]/u.test(s) ? s : fail('Nom : requis');
};
const int = (v, label, min, max) => (Number.isInteger(v) && v >= min && v <= max ? v : fail(`${label} : nombre entre ${min} et ${max} attendu`));
const webUrl = (v, label) => {
  const s = text(v, label, 1000);
  try { if (/^https?:$/.test(new URL(s).protocol)) return s; } catch { /* message ci-dessous */ }
  return fail(`${label} : adresse http:// ou https:// attendue`);
};
export const UNIT = /^[A-Za-z0-9:_.\\@-]{1,200}$/;

export const host = (b) => {
  const services = Array.isArray(b.services) ? b.services.map((s) => text(s, 'Service')).filter(Boolean) : [];
  if (services.length > 50 || services.some((s) => !UNIT.test(s) || s.startsWith('-'))) fail('Services : nom invalide');
  return { name: name(b.name), services: [...new Set(services.map((s) => (s.includes('.') ? s : `${s}.service`)))] };
};

export const site = (b) => ({
  name: name(b.name), url: webUrl(b.url, 'Adresse'), interval: int(b.interval ?? 60, 'Intervalle (s)', 10, 86400),
  status: b.status ? int(b.status, 'Code HTTP', 100, 599) : 0, contains: text(b.contains ?? '', 'Texte attendu'),
});

export const proxmox = (b, old) => {
  const p = {
    name: name(b.name), url: webUrl(b.url, 'Adresse'), token_id: text(b.token_id, 'Identifiant du jeton'), secret: text(b.secret ?? '', 'Secret') || old?.secret || '',
    fingerprint: text(b.fingerprint ?? '', 'Empreinte'), must_run: Array.isArray(b.must_run) ? b.must_run.map((v) => int(v, 'VMID', 1, 999999999)) : [],
  };
  if (!/^[^\s@!]+@[^\s@!]+![^\s@!]+$/.test(p.token_id)) fail('Identifiant du jeton : format utilisateur@pve!nom attendu');
  if (!/^[\x21-\x7e]+$/.test(p.secret)) fail('Secret : requis');
  if (p.fingerprint && !/^[0-9a-f]{64}$/i.test(p.fingerprint.replaceAll(':', ''))) fail('Empreinte : SHA-256 attendu');
  return p;
};

export const proxmoxLogin = (b) => {
  let url = text(b.url, 'Adresse', 1000);
  if (!url.includes('://')) url = `https://${url}`;
  const u = new URL(webUrl(url, 'Adresse'));
  if (u.protocol !== 'https:') fail('Adresse : https:// requis pour envoyer le mot de passe');
  if (!/:\d+$/.test(url.split('/')[2])) u.port = '8006';
  // Le mot de passe est pris tel quel, espaces compris.
  if (typeof b.password !== 'string' || !b.password || b.password.length > 500) fail('Mot de passe : requis');
  const v = { name: name(b.name), url: u.origin, username: text(b.username || 'root', 'Utilisateur', 100), password: b.password, otp: text(b.otp ?? '', 'Code à deux facteurs', 20).replace(/\s/g, ''),
    allow_start: b.allow_start === true, fingerprint: text(b.fingerprint ?? '', 'Empreinte') };
  if (!v.username.includes('@')) v.username += '@pam';
  if (v.fingerprint && !/^[0-9a-f]{64}$/i.test(v.fingerprint.replaceAll(':', ''))) fail('Empreinte : SHA-256 attendu');
  return v;
};

export const settings = (b, old) => {
  const t = b.thresholds ?? {}, percent = (k, l) => int(t[k], l, 1, 100);
  const s = {
    public_url: webUrl(b.public_url, 'Adresse publique').replace(/\/+$/, ''), timezone: text(b.timezone, 'Fuseau horaire'),
    retention_days: int(b.retention_days, 'Conservation (jours)', 2, 365), summary_time: text(b.summary_time, 'Heure du résumé'),
    thresholds: { cpu: percent('cpu', 'Seuil CPU'), memory: percent('memory', 'Seuil mémoire'), disk: percent('disk', 'Seuil disque'), disk_critical: percent('disk_critical', 'Seuil disque critique'),
      cert_days: int(t.cert_days, 'Certificat (jours)', 1, 365), domain_days: int(t.domain_days, 'Domaine (jours)', 1, 365), host_timeout_s: int(t.host_timeout_s, 'Machine muette (s)', 90, 86400) },
    ai_key: text(b.ai_key ?? '', 'Clé OpenRouter') || old.ai_key, ai_model: text(b.ai_model, 'Modèle') || fail('Modèle : requis'),
    ai_repair: b.ai_repair === true, ai_daily_limit: int(b.ai_daily_limit, 'Analyses IA par jour', 0, 500),
  };
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(s.summary_time)) fail('Heure du résumé : format HH:MM attendu');
  if (!/^[\x21-\x7e]*$/.test(s.ai_key)) fail('Clé OpenRouter : caractères invalides');
  try { new Date().toLocaleString('fr-FR', { timeZone: s.timezone }); } catch { fail('Fuseau horaire : inconnu'); }
  return s;
};

/** Ne garde d'un rapport que les champs connus, avec les bons types. */
export function report(b) {
  if (!b || typeof b !== 'object') fail('rapport invalide');
  const s = (v, max = 300) => (typeof v === 'string' ? v.slice(0, max) : '');
  const n = (v) => (Number.isFinite(v) ? v : 0);
  const list = (v, max, fn) => (Array.isArray(v) ? v.slice(0, max).filter((x) => x && typeof x === 'object').map(fn) : []);
  return {
    hostname: s(b.hostname), os: s(b.os), uptime_s: n(b.uptime_s), cpu: n(b.cpu), load: n(b.load), memory: n(b.memory), mem_total: n(b.mem_total),
    disks: list(b.disks, 50, (d) => ({ mount: s(d.mount), total: n(d.total), used: n(d.used), percent: n(d.percent) })),
    units: list(b.units, 200, (u) => ({ name: s(u.name), state: s(u.state), watched: u.watched === true })).filter((u) => UNIT.test(u.name) && !u.name.startsWith('-')),
    units_error: s(b.units_error), docker_error: s(b.docker_error),
    containers: list(b.containers, 300, (c) => ({ name: s(c.name), image: s(c.image), state: s(c.state), health: s(c.health), exit_code: n(c.exit_code), restart_policy: s(c.restart_policy), cpu: n(c.cpu), mem: n(c.mem) }))
      .filter((c) => /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(c.name)),
    updates: b.updates ? { total: n(b.updates.total), security: n(b.updates.security) } : null,
    reboot_required: b.reboot_required === true, can_repair: b.can_repair === true,
  };
}
