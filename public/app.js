const root = document.getElementById('app');

/** Crée un élément. Les textes passent toujours par textContent : rien n'est interprété comme du HTML. */
function h(tag, props = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k in e && typeof v !== 'string') e[k] = v;
    else e.setAttribute(k, v);
  }
  e.append(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false));
  return e;
}

async function api(method, path, data) {
  const res = await fetch(path, { method, headers: data ? { 'content-type': 'application/json' } : {}, body: data && JSON.stringify(data) });
  const doc = await res.json().catch(() => ({}));
  if (res.status === 401) { start(); throw new Error('Session expirée'); }
  if (!res.ok) throw new Error(doc.error ?? `Erreur ${res.status}`);
  return doc;
}

const when = (ms) => (ms ? new Date(ms).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' }) : 'jamais');
const day = (ms) => new Date(ms).toLocaleDateString('fr-FR');
const STATES = { ok: 'Tout va bien', warning: 'À surveiller', critical: 'Problème', unknown: 'En attente de données' };
const state = (s, text = STATES[s]) => h('span', { class: `state ${s}` }, text);
const meter = (label, v) => h('div', { class: 'm' }, h('span', {}, label), h('meter', { min: 0, max: 100, low: 80, high: 90, optimum: 0, value: v, 'aria-label': label }), h('b', {}, `${Math.round(v)} %`));

/** Formulaire décrit par des champs : [nom, libellé, options]. */
function form(fields, submit, onsubmit, cls = '') {
  const error = h('p', { class: 'error wide', role: 'alert' });
  const button = h('button', { class: 'main' }, submit);
  const inputs = fields.map(([name, label, { hint, value, wide, ...o } = {}]) => {
    const input = h('input', { name, ...o });
    if (o.type === 'checkbox') input.checked = Boolean(value); else input.value = value ?? '';
    return h('label', { class: `${o.type === 'checkbox' ? 'check' : ''} ${wide ? 'wide' : ''}` }, o.type === 'checkbox' ? [input, label] : [label, input], hint && h('small', {}, hint));
  });
  return h('form', { class: cls, onsubmit: async (e) => {
    e.preventDefault();
    const v = {};
    for (const i of e.target.querySelectorAll('input')) v[i.name] = i.type === 'checkbox' ? i.checked : i.type === 'number' ? (i.value === '' ? 0 : Number(i.value)) : i.value;
    button.disabled = true;
    error.textContent = '';
    try { await onsubmit(v); } catch (x) { error.textContent = x.message; } finally { button.disabled = false; }
  } }, inputs, error, h('div', { class: 'wide' }, button));
}

function dialog(title, ...content) {
  const d = h('dialog', { onclose: () => d.remove() }, h('div', { class: 'row' }, h('h3', { class: 'grow' }, title), h('button', { type: 'button', onclick: () => d.close() }, 'Fermer')), content);
  document.body.append(d);
  d.showModal();
  return d;
}

// --- Entrée

async function start() {
  const s = await (await fetch('/api/session')).json();
  document.querySelectorAll('dialog').forEach((d) => d.close());
  if (s.logged) return render();
  const enter = async (path, v) => { await api('POST', path, v); if (s.setup) location.hash = 'config'; await render(); };
  root.replaceChildren(h('main', { class: 'narrow' }, h('div', { class: 'card' }, h('h1', {}, s.setup ? 'Première configuration' : 'alwaysProtected'), s.setup
    ? [h('p', { class: 'soft' }, 'Le code de démarrage est affiché dans le journal du serveur :'), h('code', {}, 'sudo journalctl -u alwaysprotected | grep Code'),
      form([['code', 'Code de démarrage', { required: true, autocomplete: 'off' }], ['password', 'Choisissez un mot de passe', { type: 'password', required: true, minLength: 12, autocomplete: 'new-password', hint: '12 caractères minimum' }]], 'Commencer', (v) => enter('/api/setup', v))]
    : form([['password', 'Mot de passe', { type: 'password', required: true, autocomplete: 'current-password', autofocus: true }]], 'Se connecter', (v) => enter('/api/login', v)))));
}

// --- Pages

function details(s) {
  const d = s.data;
  if (!d) return h('p', { class: 'soft' }, s.kind === 'host' ? "L'agent n'a encore rien envoyé." : 'Premier contrôle en cours…');
  if (s.kind === 'host') {
    const running = d.containers.filter((c) => c.state === 'running').length;
    return [meter('CPU', d.cpu), meter('Mémoire', d.memory), d.disks.map((x) => meter(x.mount, x.percent)),
      h('p', { class: 'soft' }, [d.os, `actif depuis ${Math.floor(d.uptime_s / 86400)} j`, d.containers.length && `${running}/${d.containers.length} conteneurs actifs`,
        d.updates?.total && `${d.updates.total} mises à jour (${d.updates.security} de sécurité)`, d.reboot_required && 'redémarrage nécessaire', !d.can_repair && 'lecture seule'].filter(Boolean).join(' · '))];
  }
  if (s.kind === 'site') {
    return [h('p', {}, d.up ? `Répond en ${d.latency_ms} ms` : d.error),
      h('p', { class: 'soft' }, [d.url, d.cert_expires && `certificat jusqu'au ${day(d.cert_expires)}`, d.domain_expires && `domaine jusqu'au ${day(d.domain_expires)}`].filter(Boolean).join(' · '))];
  }
  if (d.error) return h('p', {}, d.error);
  return [d.nodes.map((n) => [meter(`${n.name} CPU`, n.cpu), meter(`${n.name} mém.`, n.memory)]), d.storages.map((x) => meter(x.name, x.percent)),
    h('p', { class: 'soft' }, `${d.guests.filter((g) => g.status === 'running').length}/${d.guests.length} VM et LXC actifs`)];
}

const PAGES = {
  etat: ['État', async () => {
    const s = await api('GET', '/api/status');
    if (!s.sources.length) return [h('h1', {}, 'Rien à surveiller pour le moment'), h('p', {}, 'Ajoutez une machine ou un site dans ', h('a', { href: '#config' }, 'Configuration'), '.')];
    return [h('h1', {}, s.open_alerts ? `${s.open_alerts} alerte${s.open_alerts > 1 ? 's' : ''} en cours` : 'Aucune alerte en cours'),
      s.pending > 0 && h('p', {}, h('a', { href: '#reparations' }, `${s.pending} réparation${s.pending > 1 ? 's' : ''} à approuver dans l'application`)),
      [['host', 'Machines'], ['proxmox', 'Proxmox'], ['site', 'Sites et API']].map(([kind, title]) => {
        const list = s.sources.filter((x) => x.kind === kind);
        return list.length > 0 && [h('h2', {}, title), h('div', { class: 'grid' }, list.map((x) => h('div', { class: 'card' },
          h('div', { class: 'row' }, h('h3', { class: 'grow' }, x.name), state(x.state)), details(x), h('p', { class: 'soft' }, `Dernière mesure : ${when(x.seen)}`))))];
      })];
  }, 15_000],
  alertes: ['Alertes', async () => {
    const list = await api('GET', '/api/alerts');
    return [h('h1', {}, 'Alertes des 7 derniers jours'), !list.length && h('p', {}, 'Aucune alerte.'), list.map((a) => h('div', { class: 'card' },
      h('div', { class: 'row' }, h('h3', { class: 'grow' }, a.title), a.resolved ? state('ok', 'Résolue') : state(a.severity)), h('p', {}, a.detail),
      a.advice && h('p', {}, h('strong', {}, "Avis de l'IA : "), a.advice), h('p', { class: 'soft' }, `Depuis le ${when(a.opened)}${a.resolved ? `, jusqu'au ${when(a.resolved)}` : ''}`)))];
  }, 15_000],
  reparations: ['Réparations', async () => {
    const S = { pending: ['warning', 'À approuver'], approved: ['unknown', 'Approuvée'], running: ['unknown', 'En cours'], done: ['ok', 'Effectuée'], failed: ['critical', 'Échec'], rejected: ['unknown', 'Refusée'], expired: ['unknown', 'Expirée'] };
    const list = await api('GET', '/api/proposals');
    return [h('h1', {}, 'Réparations'), h('p', { class: 'soft' }, "L'IA propose, vous décidez. L'approbation se fait uniquement depuis l'application Android."), !list.length && h('p', {}, 'Aucune proposition.'),
      list.map((p) => h('div', { class: 'card' }, h('div', { class: 'row' }, h('h3', { class: 'grow' }, p.title), state(...S[p.status])), h('p', {}, p.reason), h('p', { class: 'soft' }, p.effect),
        p.result && h('p', { class: 'pre' }, h('strong', {}, 'Résultat : '), p.result), h('p', { class: 'soft' }, `${when(p.created)}${p.decided_by ? ` · décidée par ${p.decided_by}` : ''}`)))];
  }, 5000],
  resumes: ['Résumés', async () => {
    const list = await api('GET', '/api/summaries');
    const error = h('p', { class: 'error', role: 'alert' });
    const b = h('button', { onclick: async () => {
      b.disabled = true; b.textContent = 'Rédaction en cours…';
      try { await api('POST', '/api/summaries', {}); await show(); } catch (e) { error.textContent = e.message; b.disabled = false; b.textContent = 'Rédiger maintenant'; }
    } }, 'Rédiger maintenant');
    return [h('div', { class: 'row' }, h('h1', { class: 'grow' }, 'Résumés quotidiens'), b), error, !list.length && h('p', {}, 'Aucun résumé pour le moment.'),
      list.map((s) => h('div', { class: 'card' }, h('h3', {}, s.title), h('p', { class: 'pre' }, s.body), h('p', { class: 'soft' }, `${when(s.ts)} · ${s.model ? `rédigé par ${s.model}` : 'rédigé sans IA'}`)))];
  }],
  config: ['Configuration', configPage],
};

// --- Configuration

const list = (text) => text.split(',').map((s) => s.trim()).filter(Boolean);
const FORMS = {
  hosts: { title: 'Machine', fields: (x = {}) => [['name', 'Nom', { value: x.name, required: true }], ['services', 'Services à surveiller', { value: x.services?.join(', '), hint: 'séparés par des virgules, ex. nginx, ssh' }]],
    read: (v) => ({ ...v, services: list(v.services) }) },
  sites: { title: 'Site ou API', fields: (x = {}) => [['name', 'Nom', { value: x.name, required: true }], ['url', 'Adresse', { value: x.url, type: 'url', required: true, placeholder: 'https://example.com' }],
    ['interval', 'Intervalle (secondes)', { value: x.interval ?? 60, type: 'number', min: 10 }], ['status', 'Code HTTP attendu', { value: x.status || '', type: 'number', hint: 'vide : tout code inférieur à 400' }],
    ['contains', 'Texte attendu dans la page', { value: x.contains, hint: 'facultatif' }]], read: (v) => v },
  proxmox: { title: 'Proxmox', fields: (x = {}) => [['name', 'Nom', { value: x.name, required: true }], ['url', 'Adresse', { value: x.url, type: 'url', required: true, placeholder: 'https://192.168.1.10:8006' }],
    ['token_id', 'Identifiant du jeton', { value: x.token_id, required: true, placeholder: 'monitoring@pve!alwaysprotected' }], ['secret', 'Secret du jeton', { type: 'password', autocomplete: 'off', required: !x.id, hint: x.id ? 'vide : inchangé' : '' }],
    ['fingerprint', 'Empreinte SHA-256 du certificat', { value: x.fingerprint, hint: 'requise si le certificat est auto-signé' }], ['must_run', 'VM qui doivent toujours tourner', { value: x.must_run?.join(', '), hint: 'numéros séparés par des virgules' }]],
    read: (v) => ({ ...v, must_run: list(v.must_run).map(Number) }) },
};

function showToken(token, publicUrl) {
  const url = publicUrl || location.origin;
  dialog("Installer l'agent", h('p', {}, 'Lancez cette commande sur la machine à surveiller :'), h('code', {}, `curl -fsSL ${url}/install.sh | sudo bash -s -- --url ${url} --token ${token}`),
    h('p', { class: 'soft' }, "Le jeton n'est affiché qu'une fois. Ajoutez --lecture-seule pour interdire toute réparation sur cette machine."));
}

function edit(kind, item, settings) {
  const F = FORMS[kind];
  const d = dialog(item ? `Modifier ${item.name}` : `Ajouter : ${F.title.toLowerCase()}`, form(F.fields(item ?? undefined), 'Enregistrer', async (v) => {
    const r = await api(item ? 'PUT' : 'POST', `/api/${kind}${item ? `/${item.id}` : ''}`, F.read(v));
    d.close();
    await show();
    if (r.token) showToken(r.token, settings.public_url);
  }));
}

/** Ajout d'un Proxmox avec le mot de passe root, utilisé une seule fois. */
function connectProxmox(settings) {
  const connect = async (v) => {
    const r = await api('POST', '/api/proxmox/connect', v);
    d.close();
    if (!r.confirm) return show();
    const error = h('p', { class: 'error', role: 'alert' });
    const ok = h('button', { class: 'main', onclick: async () => {
      ok.disabled = true;
      try { await api('POST', '/api/proxmox/connect', { ...v, fingerprint: r.confirm }); c.close(); await show(); } catch (e) { error.textContent = e.message; ok.disabled = false; }
    } }, "C'est bien mon Proxmox");
    const c = dialog('Vérifier le certificat', h('p', {}, "Ce Proxmox utilise un certificat auto-signé, ce qui est habituel. Le mot de passe n'a pas encore été envoyé. Son empreinte est :"), h('code', {}, r.confirm),
      h('p', { class: 'soft' }, 'Pour la comparer, dans Proxmox : votre nœud, Système, Certificats, pveproxy-ssl.pem ou pve-ssl.pem.'), error, ok);
  };
  const d = dialog('Ajouter : Proxmox', form([['name', 'Nom', { required: true, placeholder: 'pve' }], ['url', 'Adresse', { required: true, placeholder: '192.168.1.10', hint: 'port 8006 par défaut' }],
    ['username', 'Utilisateur', { value: 'root', required: true }], ['password', 'Mot de passe root', { type: 'password', required: true, autocomplete: 'off', hint: 'utilisé une seule fois pour créer un accès limité, jamais enregistré' }],
    ['otp', 'Code à deux facteurs', { autocomplete: 'off', inputmode: 'numeric', hint: 'seulement si ce compte en utilise un' }],
    ['allow_start', "Autoriser le démarrage d'une VM arrêtée, après votre approbation", { type: 'checkbox', value: true }]], 'Connecter', connect),
    h('p', {}, h('button', { type: 'button', onclick: () => { d.close(); edit('proxmox', null, settings); } }, "J'ai déjà un jeton API")));
}

function section(kind, title, items, settings, describe) {
  return [h('div', { class: 'row' }, h('h2', { class: 'grow' }, title), h('button', { onclick: () => (kind === 'proxmox' ? connectProxmox(settings) : edit(kind, null, settings)) }, 'Ajouter')), !items.length && h('p', { class: 'soft' }, 'Aucun élément.'),
    items.map((x) => h('div', { class: 'card row' }, h('div', { class: 'grow' }, h('h3', {}, x.name), h('span', { class: 'soft' }, describe(x))),
      kind === 'hosts' && h('button', { onclick: async () => { if (confirm(`Créer un nouveau jeton pour ${x.name} ? L'ancien cessera de fonctionner.`)) showToken((await api('POST', `/api/hosts/${x.id}/token`, {})).token, settings.public_url); } }, "Réinstaller l'agent"),
      h('button', { onclick: () => edit(kind, x, settings) }, 'Modifier'), h('button', { class: 'danger', onclick: () => remove(kind, x) }, 'Supprimer')))];
}

async function remove(kind, x) {
  if (!confirm(`Supprimer ${x.name} ?`)) return;
  await api('DELETE', `/api/${kind}/${x.id}`);
  await show();
}

async function pair() {
  let p;
  try { p = await api('POST', '/api/pairing', {}); } catch (e) { return dialog('Associer un téléphone', h('p', { class: 'error' }, e.message)); }
  dialog('Associer un téléphone', h('p', {}, "Installez l'application, puis scannez ce code avec l'appareil photo du téléphone :"),
    h('img', { class: 'qr', alt: "Code QR d'association", src: `data:image/svg+xml,${encodeURIComponent(p.svg)}` }),
    h('p', {}, `Ou saisissez dans l'application l'adresse ${p.url} et le code :`), h('p', { class: 'code' }, p.code), h('p', { class: 'soft' }, 'Valable 10 minutes, pour un seul téléphone.'));
}

async function configPage() {
  const { settings: s, hosts, sites, proxmox, devices } = await api('GET', '/api/config');
  const t = s.thresholds, n = (value) => ({ value, type: 'number', required: true });
  const step = (done, text) => h('li', { class: done ? 'done' : '' }, text);
  const ready = [s.public_url, s.has_ai_key, hosts.length + sites.length + proxmox.length, devices.length];
  const test = h('span', { class: 'soft', role: 'status' });
  return [h('h1', {}, 'Configuration'),
    !ready.every(Boolean) && h('div', { class: 'card' }, h('h3', {}, 'Pour commencer'), h('ol', { class: 'steps' }, step(s.public_url, "Enregistrer l'adresse publique (tunnel Cloudflare)"), step(s.has_ai_key, 'Ajouter la clé OpenRouter'),
      step(ready[2], 'Ajouter une machine ou un site'), step(devices.length, 'Associer le téléphone'))),
    section('hosts', 'Machines Linux', hosts, s, (x) => (x.services.length ? `Services : ${x.services.join(', ')}` : 'Aucun service surveillé en particulier')),
    section('sites', 'Sites et API', sites, s, (x) => x.url), section('proxmox', 'Proxmox', proxmox, s, (x) => x.url),
    h('div', { class: 'row' }, h('h2', { class: 'grow' }, 'Téléphones'), h('button', { onclick: pair }, 'Associer')), !devices.length && h('p', { class: 'soft' }, 'Aucun téléphone.'),
    devices.map((x) => h('div', { class: 'card row' }, h('div', { class: 'grow' }, h('h3', {}, x.name), h('span', { class: 'soft' }, `Vu le ${when(x.seen)}`)), h('button', { class: 'danger', onclick: () => remove('devices', x) }, 'Révoquer'))),
    h('h2', {}, 'Réglages'), h('div', { class: 'card' }, form([
      ['public_url', 'Adresse publique', { value: s.public_url || location.origin, type: 'url', required: true, wide: true, hint: "celle du tunnel Cloudflare, utilisée par l'application et les agents" }],
      ['ai_key', 'Clé OpenRouter', { type: 'password', autocomplete: 'off', placeholder: s.has_ai_key ? 'enregistrée' : 'sk-or-…', hint: s.has_ai_key ? 'vide : inchangée' : 'à créer sur openrouter.ai/keys' }],
      ['ai_model', 'Modèle', { value: s.ai_model, required: true, hint: 'ex. openrouter/auto, ou un nom de openrouter.ai/models' }],
      ['summary_time', 'Heure du résumé', { value: s.summary_time, type: 'time', required: true }], ['timezone', 'Fuseau horaire', { value: s.timezone, required: true }],
      ['ai_repair', "L'IA analyse les alertes et propose des réparations", { value: s.ai_repair, type: 'checkbox', wide: true }],
      ['ai_daily_limit', 'Analyses IA par jour (maximum)', n(s.ai_daily_limit)], ['retention_days', 'Historique conservé (jours)', n(s.retention_days)],
      ['cpu', 'Alerte CPU (%)', n(t.cpu)], ['memory', 'Alerte mémoire (%)', n(t.memory)], ['disk', 'Alerte disque (%)', n(t.disk)], ['disk_critical', 'Disque critique (%)', n(t.disk_critical)],
      ['cert_days', 'Certificat : prévenir avant (jours)', n(t.cert_days)], ['domain_days', 'Domaine : prévenir avant (jours)', n(t.domain_days)], ['host_timeout_s', 'Machine muette après (secondes)', n(t.host_timeout_s)],
    ], 'Enregistrer', async ({ cpu, memory, disk, disk_critical, cert_days, domain_days, host_timeout_s, ...v }) => {
      await api('PUT', '/api/settings', { ...v, thresholds: { cpu, memory, disk, disk_critical, cert_days, domain_days, host_timeout_s } });
      await show();
    }, 'cols')),
    s.has_ai_key && h('div', { class: 'row' }, h('button', { onclick: async (e) => {
      e.target.disabled = true; test.textContent = 'Test en cours…';
      try { test.textContent = `Ça marche, réponse de ${(await api('POST', '/api/ai-test', {})).model}.`; } catch (x) { test.textContent = x.message; }
      e.target.disabled = false;
    } }, "Tester l'IA"), test)];
}

// --- Navigation

let timer, turn = 0;
async function show() {
  clearTimeout(timer);
  const id = PAGES[location.hash.slice(1)] ? location.hash.slice(1) : 'etat';
  const [, page, refresh] = PAGES[id], mine = ++turn;
  let content;
  try { content = await page(); } catch (e) { content = [h('p', { class: 'error' }, e.message)]; }
  const main = document.querySelector('main.page');
  if (mine !== turn || !main) return;
  for (const a of document.querySelectorAll('nav a')) if (a.hash === `#${id}`) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  main.replaceChildren(...[content].flat(Infinity).filter(Boolean));
  if (refresh) timer = setTimeout(show, refresh);
}
function render() {
  root.replaceChildren(h('header', {}, h('div', {}, h('img', { src: '/icon.svg', alt: '' }), h('strong', {}, 'alwaysProtected'), h('button', { onclick: async () => { await api('POST', '/api/logout', {}); start(); } }, 'Se déconnecter'),
    h('nav', {}, Object.entries(PAGES).map(([id, [title]]) => h('a', { href: `#${id}` }, title))))), h('main', { class: 'page' }));
  return show();
}
addEventListener('hashchange', show);
start();
