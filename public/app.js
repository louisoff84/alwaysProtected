const root = document.getElementById('app');

/** Crée un élément. Les textes passent toujours par textContent : rien n'est interprété comme du HTML. */
function h(tag, props = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'css') for (const [p, x] of Object.entries(v)) e.style.setProperty(p, x);
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k in e && typeof v !== 'string') e[k] = v;
    else e.setAttribute(k, v);
  }
  e.append(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false));
  return e;
}

const ICONS = {
  etat: 'M12.8 4.1a8 8 0 1 0 7.1 7.1M17.5 6.5h.01', alertes: 'M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15zM10 21h4', reparations: 'M14.5 6a4 4 0 0 1 5-1l-2.6 2.6 1.5 1.5L21 6.5a4 4 0 0 1-5.6 4.9L8 18.8a2 2 0 0 1-2.8-2.8l7.4-7.4a4 4 0 0 1 1.9-2.6z',
  resumes: 'M6 3h9l4 4v14H6zM9.5 11h6M9.5 15h6', config: 'M4 7h9M17 7h3M4 17h3M11 17h9M15 5v4M9 15v4',
  ok: 'M5 12.5l4.5 4.5L19 7.5', warning: 'M12 4l9 16H3zM12 10v4.5M12 17.2v.01', critical: 'M8 3h8l5 5v8l-5 5H8l-5-5V8zM12 7.5v5.5M12 16.2v.01', unknown: 'M12 7v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z',
};
function icon(name) {
  const NS = 'http://www.w3.org/2000/svg', svg = document.createElementNS(NS, 'svg'), path = document.createElementNS(NS, 'path');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  path.setAttribute('d', ICONS[name]);
  svg.append(path);
  return svg;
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
const state = (s, text = STATES[s]) => h('span', { class: `state ${s}` }, icon(s), text);
const plural = (n, one, many = `${one}s`) => `${n} ${n > 1 ? many : one}`;
const hour = (ms) => new Date(ms).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });

/** Jauge avec un repère au seuil d'alerte. */
function gauge(label, v, limit, worse) {
  const over = limit !== undefined && v >= limit;
  return h('div', { class: `gauge ${over ? 'over' : ''} ${v >= worse ? 'critical' : ''}`, title: limit === undefined ? label : `${label} : alerte à partir de ${limit} %` },
    h('div', {}, h('span', {}, label), h('b', {}, `${Math.round(v)} %`)),
    h('div', { class: 'track', role: 'meter', 'aria-label': label, 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(Math.round(v)) },
      h('i', { css: { width: `${Math.min(100, Math.max(0, v))}%` } }), limit !== undefined && h('u', { css: { left: `${limit}%` } })));
}

/** Frise des alertes des dernières 24 heures. */
function strip(alerts, now) {
  const from = now - 864e5, at = (ms) => Math.max(0, Math.min(100, ((ms - from) / 864e5) * 100));
  const text = (a) => `${a.title}, ${a.opened < from ? 'avant' : 'dès'} ${hour(Math.max(a.opened, from))}${a.resolved ? `, résolue à ${hour(a.resolved)}` : ', en cours'}`;
  return h('span', { class: 'strip', role: 'img', 'aria-label': alerts.length ? `${plural(alerts.length, 'alerte')} sur 24 h : ${alerts.map(text).join(' ; ')}` : 'Aucune alerte sur 24 h', title: alerts.length ? '' : 'Aucune alerte sur 24 h' },
    [...alerts].sort((a, b) => (a.severity === 'critical') - (b.severity === 'critical')).map((a) => {
      const left = Math.min(at(a.opened), 99);
      return h('i', { class: a.severity, title: text(a), css: { left: `${left}%`, width: `${at(a.resolved ?? now) - left}%` } });
    }));
}
const hero = (title, lead, ...more) => h('div', { class: 'hero wrap' }, h('div', { class: 'hero-row' }, h('div', {}, h('h1', {}, title), lead && h('p', { class: 'lead' }, lead)), more[0]), more.slice(1));

/** Formulaire décrit par des champs : [nom, libellé, options]. */
function form(fields, submit, onsubmit, cls = '') {
  const error = h('p', { class: 'error wide', role: 'alert' });
  const button = h('button', { class: 'main' }, submit);
  const inputs = fields.map((f) => { if (typeof f === 'string') return h('h3', { class: 'wide' }, f); const [name, label, { hint, value, wide, ...o } = {}] = f;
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
  const d = h('dialog', { onclose: () => d.remove() }, h('div', { class: 'head' }, h('h2', { id: 'dialog-title' }, title), h('button', { type: 'button', onclick: () => d.close() }, 'Fermer')), content);
  d.setAttribute('aria-labelledby', 'dialog-title');
  document.body.append(d);
  d.showModal();
  return d;
}

/** Demande une confirmation et montre l'erreur éventuelle sur place. */
function ask(title, text, label, action, cls = 'main') {
  const error = h('p', { class: 'error', role: 'alert' });
  const ok = h('button', { type: 'button', class: cls, onclick: async () => {
    ok.disabled = true;
    try { await action(); d.close(); } catch (e) { error.textContent = e.message; ok.disabled = false; }
  } }, label);
  const d = dialog(title, h('p', {}, text), error, h('div', { class: 'actions' }, ok));
}

// --- Entrée

const brand = () => h('a', { class: 'brand', href: '#etat' }, h('img', { src: '/icon.svg', alt: '', width: 32, height: 32 }), 'alwaysProtected');

async function start() {
  const s = await (await fetch('/api/session')).json();
  document.querySelectorAll('dialog').forEach((d) => d.close());
  if (s.logged) return render();
  const enter = async (path, v) => { await api('POST', path, v); if (s.setup) location.hash = 'config'; await render(); };
  root.replaceChildren(h('div', { class: 'gate' }, h('div', { class: 'top' }, brand(), h('h1', {}, 'Votre infrastructure, sous bonne garde')), h('main', {}, h('h2', {}, s.setup ? 'Première configuration' : 'Connexion'), s.setup
    ? [h('p', { class: 'soft' }, 'Le code de démarrage est affiché dans le journal du serveur :'), h('code', {}, "sudo journalctl -u alwaysprotected -o cat | grep 'Code de démarrage' | tail -1"),
      form([['code', 'Code de démarrage', { required: true, autocomplete: 'off' }], ['password', 'Choisissez un mot de passe', { type: 'password', required: true, minLength: 12, autocomplete: 'new-password', hint: '12 caractères minimum' }]], 'Commencer', (v) => enter('/api/setup', v))]
    : form([['password', 'Mot de passe', { type: 'password', required: true, autocomplete: 'current-password', autofocus: true }]], 'Se connecter', (v) => enter('/api/login', v)))));
}

// --- Pages

function details(s, t) {
  const d = s.data, soft = (...parts) => h('p', { class: 'soft full' }, parts.filter(Boolean).join(', '));
  if (!d) return soft(s.kind === 'host' ? "L'agent n'a encore rien envoyé" : 'Premier contrôle en cours');
  const gauges = (...g) => h('div', { class: 'gauges full' }, g);
  if (s.kind === 'host') {
    const running = d.containers.filter((c) => c.state === 'running').length;
    return [gauges(gauge('CPU', d.cpu, t.cpu), gauge('Mémoire', d.memory, t.memory), d.disks.map((x) => gauge(`Disque ${x.mount}`, x.percent, t.disk, t.disk_critical))),
      soft(d.os, `en marche depuis ${plural(Math.floor(d.uptime_s / 86400), 'jour')}`, d.containers.length && `${running} conteneurs actifs sur ${d.containers.length}`,
        d.updates?.total && `${plural(d.updates.total, 'mise')} à jour dont ${d.updates.security} de sécurité`, d.reboot_required && 'redémarrage nécessaire', !d.can_repair && 'lecture seule')];
  }
  if (s.kind === 'site') return [h('p', { class: 'full' }, d.up ? `Répond en ${d.latency_ms} ms` : d.error), soft(d.url, d.cert_expires && `certificat valable jusqu'au ${day(d.cert_expires)}`, d.domain_expires && `domaine jusqu'au ${day(d.domain_expires)}`)];
  if (d.error) return h('p', { class: 'full' }, d.error);
  return [gauges(d.nodes.map((n) => [gauge(`${n.name}, CPU`, n.cpu), gauge(`${n.name}, mémoire`, n.memory)]), d.storages.map((x) => gauge(`Stockage ${x.name}`, x.percent))),
    soft(`${d.guests.filter((g) => g.status === 'running').length} VM et conteneurs actifs sur ${d.guests.length}`)];
}

const RANK = { critical: 0, warning: 1, unknown: 2, ok: 3 };
const group = (title, items, empty) => h('section', { class: 'group' }, title && h('h2', {}, title), items.length ? h('ul', { class: 'list' }, items.map((x) => h('li', {}, x))) : h('p', { class: 'empty' }, empty));

// Chaque page renvoie son bandeau, son contenu et, pour l'état, la couleur du bandeau.
const PAGES = {
  etat: ['État', async () => {
    const s = await api('GET', '/api/status');
    if (!s.sources.length) return { hero: hero('Rien à surveiller pour le moment', 'Ajoutez une première machine, un site ou un Proxmox.', h('a', { class: 'cta', href: '#config' }, 'Ouvrir la configuration')), body: [] };
    const now = s.now, bad = s.sources.filter((x) => x.state === 'critical').length, watch = s.sources.filter((x) => x.state === 'warning').length;
    const title = bad ? plural(bad, 'problème en cours', 'problèmes en cours') : watch ? plural(watch, 'point à surveiller', 'points à surveiller') : s.sources.every((x) => x.state === 'unknown') ? 'En attente des premières mesures' : 'Tout va bien';
    const names = s.sources.filter((x) => RANK[x.state] < 2).sort((a, b) => RANK[a.state] - RANK[b.state]).map((x) => x.name);
    const lead = names.length ? `${plural(s.open_alerts, 'alerte')} en cours : ${names.slice(0, 4).join(', ')}${names.length > 4 ? ` et ${names.length - 4} de plus` : ''}` : `${plural(s.sources.length, 'élément surveillé', 'éléments surveillés')}, aucune alerte en cours`;
    const all = s.sources.flatMap((x) => x.alerts.map((a) => ({ ...a, title: `${x.name} : ${a.title}` })));
    const urgent = (kind) => Math.min(...s.sources.filter((x) => x.kind === kind).map((x) => RANK[x.state]));
    const groups = [['host', 'Machines'], ['proxmox', 'Proxmox'], ['site', 'Sites et API']].sort((a, b) => urgent(a[0]) - urgent(b[0]) || 0).map(([kind, name]) => {
      const list = s.sources.filter((x) => x.kind === kind).sort((a, b) => RANK[a.state] - RANK[b.state] || a.name.localeCompare(b.name));
      return list.length > 0 && group(name, list.map((x) => h('div', { class: 'source' }, h('div', { class: 'title' }, h('h3', {}, x.name), state(x.state), h('span', { class: 'soft' }, x.seen ? `mesuré à ${hour(x.seen)}` : '')), strip(x.alerts, now),
        x.alerts.filter((a) => !a.resolved).map((a) => h('p', { class: 'why full' }, a.title)), details(x, s.thresholds))));
    });
    return { state: bad ? 'critical' : watch ? 'warning' : 'ok',
      hero: hero(title, lead, s.pending > 0 && h('a', { class: 'cta', href: '#reparations' }, `${plural(s.pending, 'réparation')} à approuver`),
        h('div', { class: 'day' }, h('p', {}, 'Alertes des dernières 24 heures'), strip(all, now), h('div', { class: 'hours', 'aria-hidden': 'true' }, [24, 18, 12, 6].map((x) => h('span', {}, hour(now - x * 36e5))), h('span', {}, 'maintenant')))),
      body: h('div', { class: 'split' }, h('div', { class: 'stack' }, groups), h('section', { class: 'report' }, h('h2', {}, 'Dernier résumé'), s.summary
        ? [h('p', { class: 'soft' }, when(s.summary.ts)), h('h3', {}, s.summary.title), h('p', { class: 'pre' }, s.summary.body), h('a', { href: '#resumes' }, 'Lire les résumés')]
        : h('p', { class: 'soft' }, "Il arrivera ici chaque jour, à l'heure choisie dans la configuration."))) };
  }, 15_000],
  alertes: ['Alertes', async () => {
    const list = await api('GET', '/api/alerts'), open = list.filter((a) => !a.resolved), closed = list.filter((a) => a.resolved);
    const row = (a) => h('div', { class: 'entry' }, h('div', { class: 'title' }, h('h3', {}, a.title), a.resolved ? state('ok', 'Résolue') : state(a.severity)), h('p', {}, a.detail),
      a.advice && h('p', { class: 'advice' }, h('strong', {}, "Avis de l'IA : "), a.advice), h('p', { class: 'soft' }, `Depuis le ${when(a.opened)}${a.resolved ? `, jusqu'au ${when(a.resolved)}` : ''}`));
    return { hero: hero('Alertes', open.length ? `${plural(open.length, 'alerte')} en cours.` : 'Aucune alerte en cours.'), body: [open.length > 0 && group('En cours', open.map(row)), group('Résolues ces 7 derniers jours', closed.map(row), 'Aucune alerte résolue sur cette période.')] };
  }, 15_000],
  reparations: ['Réparations', async () => {
    const S = { pending: ['warning', 'À approuver'], approved: ['unknown', 'Approuvée'], running: ['unknown', 'En cours'], done: ['ok', 'Effectuée'], failed: ['critical', 'Échec'], rejected: ['unknown', 'Refusée'], expired: ['unknown', 'Expirée'] };
    const list = await api('GET', '/api/proposals'), wait = list.filter((p) => p.status === 'pending'), rest = list.filter((p) => p.status !== 'pending');
    const row = (p) => h('div', { class: 'entry' }, h('div', { class: 'title' }, h('h3', {}, p.title), state(...S[p.status])), h('p', {}, p.reason), h('p', { class: 'soft' }, p.effect),
      p.result && h('p', { class: 'pre advice' }, h('strong', {}, 'Résultat : '), p.result), h('p', { class: 'soft' }, `${when(p.created)}${p.decided_by ? `, décidée par ${p.decided_by}` : ''}`));
    return { hero: hero('Réparations', "L'IA propose, vous décidez. L'approbation se fait uniquement depuis l'application Android."),
      body: [wait.length > 0 && group('À approuver sur le téléphone', wait.map(row)), group(wait.length ? 'Historique' : '', rest.map(row), "Aucune réparation pour le moment. Si une alerte peut être corrigée, la proposition de l'IA apparaîtra ici.")] };
  }, 5000],
  resumes: ['Résumés', async () => {
    const list = await api('GET', '/api/summaries');
    const error = h('p', { class: 'error', role: 'alert' });
    const b = h('button', { class: 'main', onclick: async () => {
      b.disabled = true; b.textContent = 'Rédaction en cours…';
      try { await api('POST', '/api/summaries', {}); await show(); } catch (e) { error.textContent = e.message; b.disabled = false; b.textContent = 'Rédiger maintenant'; }
    } }, 'Rédiger maintenant');
    return { hero: hero('Résumés', 'Un point par jour sur toute votre infrastructure.'), body: [h('div', {}, b, error),
      group('', list.map((s) => h('article', { class: 'entry' }, h('div', { class: 'title' }, h('h2', {}, s.title), h('span', { class: 'soft' }, when(s.ts))), h('p', { class: 'pre' }, s.body), h('p', { class: 'soft' }, s.model ? `Rédigé par ${s.model}` : 'Rédigé sans IA'))), 'Aucun résumé pour le moment.')] };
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

const block = (title, action, items, empty) => h('section', {}, h('div', { class: 'head' }, h('h2', {}, title), action), group('', items, empty));
const line = (name, text, ...buttons) => h('div', { class: 'item' }, h('div', {}, h('h3', {}, name), h('p', { class: 'soft' }, text)), buttons);

function section(kind, title, items, settings, describe, empty) {
  return block(title, h('button', { onclick: () => (kind === 'proxmox' ? connectProxmox(settings) : edit(kind, null, settings)), 'aria-label': `Ajouter : ${title}` }, 'Ajouter'), items.map((x) => line(x.name, describe(x),
    kind === 'hosts' && h('button', { onclick: () => ask(`Réinstaller l'agent de ${x.name} ?`, "Un nouveau jeton sera créé. L'agent actuel cessera de fonctionner jusqu'à sa réinstallation.", 'Créer un nouveau jeton',
      async () => { showToken((await api('POST', `/api/hosts/${x.id}/token`, {})).token, settings.public_url); }) }, "Réinstaller l'agent"),
    h('button', { onclick: () => edit(kind, x, settings), 'aria-label': `Modifier ${x.name}` }, 'Modifier'), h('button', { class: 'danger', onclick: () => remove(kind, x), 'aria-label': `Supprimer ${x.name}` }, 'Supprimer'))), empty);
}

function remove(kind, x) {
  const phone = kind === 'devices';
  ask(`${phone ? 'Révoquer' : 'Supprimer'} ${x.name} ?`, phone ? "Ce téléphone ne recevra plus d'alertes et ne pourra plus approuver de réparation." : "Cet élément ne sera plus surveillé et son historique sera effacé.", phone ? 'Révoquer' : 'Supprimer',
    async () => { await api('DELETE', `/api/${kind}/${x.id}`); await show(); }, 'main destroy');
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
  return { hero: hero('Configuration'), body: [
    !ready.every(Boolean) && h('section', { class: 'panel' }, h('h2', {}, 'Pour commencer'), h('ol', { class: 'steps' }, step(s.public_url, "Enregistrer l'adresse publique (tunnel Cloudflare)"), step(s.has_ai_key, 'Ajouter la clé OpenRouter'),
      step(ready[2], 'Ajouter une machine, un site ou un Proxmox'), step(devices.length, 'Associer le téléphone'))),
    section('hosts', 'Machines Linux', hosts, s, (x) => (x.services.length ? `Services surveillés : ${x.services.join(', ')}` : 'Aucun service surveillé en particulier'), 'Un petit agent mesure le CPU, la mémoire, les disques et les conteneurs de chaque machine.'),
    section('sites', 'Sites et API', sites, s, (x) => x.url, 'Le serveur vérifie que vos sites répondent et que leurs certificats sont valables.'),
    section('proxmox', 'Proxmox', proxmox, s, (x) => x.url, 'Ajoutez votre Proxmox avec son adresse et le mot de passe root.'),
    block('Téléphones', h('button', { onclick: pair }, 'Associer'), devices.map((x) => line(x.name, `Vu le ${when(x.seen)}`, h('button', { class: 'danger', onclick: () => remove('devices', x), 'aria-label': `Révoquer ${x.name}` }, 'Révoquer'))), "Associez votre téléphone pour recevoir les alertes et approuver les réparations."),
    h('section', {}, h('div', { class: 'head' }, h('h2', {}, 'Réglages')), h('div', { class: 'panel' }, form([
      'Accès',
      ['public_url', 'Adresse publique', { value: s.public_url || location.origin, type: 'url', required: true, wide: true, hint: "celle du tunnel Cloudflare, utilisée par l'application et les agents" }],
      'IA et résumé',
      ['ai_key', 'Clé OpenRouter', { type: 'password', autocomplete: 'off', placeholder: s.has_ai_key ? 'enregistrée' : 'sk-or-…', hint: s.has_ai_key ? 'vide : inchangée' : 'à créer sur openrouter.ai/keys' }],
      ['ai_model', 'Modèle', { value: s.ai_model, required: true, hint: 'ex. openrouter/auto, ou un nom de openrouter.ai/models' }],
      ['summary_time', 'Heure du résumé', { value: s.summary_time, type: 'time', required: true }], ['timezone', 'Fuseau horaire', { value: s.timezone, required: true }],
      ['ai_repair', "L'IA analyse les alertes et propose des réparations", { value: s.ai_repair, type: 'checkbox', wide: true }],
      ['ai_daily_limit', 'Analyses IA par jour (maximum)', n(s.ai_daily_limit)],
      "Seuils d'alerte",
      ['cpu', 'Alerte CPU (%)', n(t.cpu)], ['memory', 'Alerte mémoire (%)', n(t.memory)], ['disk', 'Alerte disque (%)', n(t.disk)], ['disk_critical', 'Disque critique (%)', n(t.disk_critical)],
      ['cert_days', 'Certificat : prévenir avant (jours)', n(t.cert_days)], ['domain_days', 'Domaine : prévenir avant (jours)', n(t.domain_days)], ['host_timeout_s', 'Machine muette après (secondes)', n(t.host_timeout_s)],
      ['retention_days', 'Historique conservé (jours)', n(s.retention_days)],
    ], 'Enregistrer', async ({ cpu, memory, disk, disk_critical, cert_days, domain_days, host_timeout_s, ...v }) => {
      await api('PUT', '/api/settings', { ...v, thresholds: { cpu, memory, disk, disk_critical, cert_days, domain_days, host_timeout_s } });
      await show();
    }, 'cols'))),
    s.has_ai_key && h('div', { class: 'item' }, h('button', { onclick: async (e) => {
      e.target.disabled = true; test.textContent = 'Test en cours…';
      try { test.textContent = `Ça marche, réponse de ${(await api('POST', '/api/ai-test', {})).model}.`; } catch (x) { test.textContent = x.message; }
      e.target.disabled = false;
    } }, "Tester l'IA"), test)] };
}

// --- Navigation

let timer, turn = 0;
async function show(auto) {
  clearTimeout(timer);
  const id = PAGES[location.hash.slice(1)] ? location.hash.slice(1) : 'etat';
  const [title, page, refresh] = PAGES[id], mine = ++turn;
  let r;
  try { r = await page(); } catch (e) { r = { hero: hero(title), body: h('p', { class: 'error', role: 'alert' }, e.message) }; }
  const main = document.querySelector('main.page'), top = document.querySelector('.top');
  if (mine !== turn || !main) return;
  for (const a of document.querySelectorAll('nav a')) if (a.hash === `#${id}`) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  document.title = `${title} - alwaysProtected`;
  // Une actualisation automatique ne doit pas faire perdre sa place au clavier.
  const focusable = () => [...root.querySelectorAll('a,button,input')], at = auto === true ? focusable().indexOf(document.activeElement) : -1;
  top.dataset.state = r.state ?? 'ok';
  top.querySelector('.hero')?.remove();
  top.append(r.hero);
  main.replaceChildren(...[r.body].flat(Infinity).filter(Boolean));
  if (at >= 0) focusable()[at]?.focus({ preventScroll: true });
  if (refresh) timer = setTimeout(show, refresh, true);
}
async function render() {
  root.replaceChildren(h('header', { class: 'top' }, h('div', { class: 'bar wrap' }, brand(), h('nav', { 'aria-label': 'Pages' }, Object.entries(PAGES).map(([id, [title]]) => h('a', { href: `#${id}` }, icon(id), title))),
    h('button', { class: 'quit', onclick: async () => { await api('POST', '/api/logout', {}); start(); } }, 'Se déconnecter'))), h('main', { class: 'page wrap' }));
  root.className = 'first';
  await show();
  setTimeout(() => { root.className = ''; }, 1000);
}
addEventListener('hashchange', async () => { await show(); scrollTo(0, 0); });
start();
