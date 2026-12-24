// PC Remoto per desktop: stessa logica dell'app Android (ui/MainViewModel.kt), in una pagina sola.
// Le richieste passano dal server locale (pc-remoto.cjs), che aggiunge il token e le gira all'agent o al relay.

const $ = (sel) => document.querySelector(sel);
const main = $('#main');
const nav = $('#nav');

const COLORS = { green: '#34C38F', amber: '#F2B33D', grey: '#8A8F98', red: '#EF5350', game: '#8B7CF6', claude: '#D97757', screen: '#4FB3E8', engine: '#5B8DEF' };
const APP_COLORS = { localai: '#9ACD4C', japonika: '#F2734B', moviez: '#EC6FA9', immagini: '#3EC1B0' };
const SPARE = ['#4DB6AC', '#FFB74D', '#7986CB', '#BA68C8'];

const state = {
  settings: null,
  view: 'home',          // home | login | settings | users | terminal
  pc: 'unknown',         // unknown | offline | waking | online
  mode: '',              // server | xbox | ''
  needsSetup: false,
  user: null,
  apps: [],
  system: null, displays: null, gaming: null, claude: null, ssh: null, approvals: [],
  users: [],
  busy: new Set(),
};
let wakingUntil = 0;
let gameRequested = false;

// ---------- utilità ----------

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt1 = (n) => n.toLocaleString('it-IT', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const fmt0 = (n) => Math.round(n).toLocaleString('it-IT');
const isAdmin = () => state.user?.role === 'admin';
const wasAdmin = () => state.user ? isAdmin() : (state.settings?.loggedIn && state.settings.role === 'admin');
const levelColor = (f, warn = 0.75, hot = 0.9) => (f >= hot ? COLORS.red : f >= warn ? COLORS.amber : COLORS.green);
const isEngine = (a) => (a.kind ? a.kind === 'engine' : ['ollama', 'comfy'].includes(a.id));
function appColor(a) {
  if (isEngine(a)) return COLORS.engine;
  if (APP_COLORS[a.id]) return APP_COLORS[a.id];
  let h = 0;
  for (const ch of a.id) h = (h * 31 + ch.charCodeAt(0)) | 0;
  return SPARE[((h % SPARE.length) + SPARE.length) % SPARE.length];
}
const monogram = (a) => ({ japonika: '日', comfy: 'Cf', voce: '♪' }[a.id] || (a.name || a.id).replace(/[^\p{L}\p{N}]/gu, '').slice(0, 2) || '?');
function agentHost() {
  try { return new URL(state.settings.agentUrl).hostname; } catch { return ''; }
}
/** "http://{host}:3100" → indirizzo del PC preso dall'URL dell'agent. */
const resolveOpenUrl = (t) => (agentHost() ? t.replaceAll('{host}', agentHost()) : t);

let toastTimer;
function toast(text) {
  if (!text) return;
  const t = $('#toast');
  t.textContent = text;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 4500);
}

class ApiError extends Error {
  constructor(status, message, offline = false) { super(message); this.status = status; this.offline = offline; }
}

/** Richiesta al server locale. `path` comincia con /api/ (agent) o /local/. */
async function call(path, { method = 'GET', body, timeout = 15000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: { 'x-pc-remoto': '1', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctrl.signal,
    });
  } catch (e) {
    throw new ApiError(0, e.name === 'AbortError' ? 'Il PC non risponde (tempo scaduto)' : 'PC Remoto non risponde: è stato chiuso?', true);
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* non JSON */ }
  if (!res.ok) {
    const msg = data?.error || ({ 401: 'Accesso scaduto, entra di nuovo', 403: 'Non abilitato', 429: 'Troppi tentativi, riprova tra un minuto' }[res.status]) || `Errore HTTP ${res.status}`;
    throw new ApiError(res.status, msg, !!data?.offline);
  }
  return data;
}
const post = (path, body, timeout) => call(path, { method: 'POST', body: body ?? {}, timeout });

// ---------- stato ----------

async function loadSettings() {
  state.settings = await call('/local/settings');
}

function signedOut(message) {
  state.settings = { ...state.settings, loggedIn: false, role: '' };
  state.user = null;
  state.apps = [];
  state.system = state.displays = state.gaming = state.claude = state.ssh = null;
  state.approvals = [];
  if (message) toast(message);
  show('login');
}

async function refresh() {
  if (!state.settings?.agentUrl) {
    if (state.view !== 'settings') show('settings');
    return;
  }
  let health = null;
  try {
    const h = await call('/api/health', { timeout: 4000 });
    if (h?.ok) health = h.mode ?? '';
  } catch { /* spento o non raggiungibile */ }

  if (health === null) {
    state.pc = Date.now() < wakingUntil ? 'waking' : 'offline';
    if (state.pc === 'offline') gameRequested = false;
    state.apps = [];
    state.system = null;
    render();
    return;
  }
  wakingUntil = 0;
  state.pc = 'online';
  state.mode = health;

  if (!state.settings.loggedIn) {
    try { state.needsSetup = !!(await call('/api/auth/status', { timeout: 4000 }))?.setup; } catch { state.needsSetup = false; }
    if (state.view === 'home') show('login'); else render();
    return;
  }
  if (gameRequested) {
    gameRequested = false;
    try { await post('/api/mode/game', {}, 60000); toast('Il PC resta in modalità gioco: collegati con Moonlight'); }
    catch (e) { toast(`Modalità gioco non riuscita: ${e.message}`); }
  }
  try {
    const me = await call('/api/me');
    const apps = await call('/api/apps');
    state.user = me;
    state.apps = apps;
    if (me.role === 'admin') {
      // Dati dell'amministratore in parallelo; ognuno può mancare (agent vecchio, Tailscale spento...)
      const opt = (p, t = 10000) => call(p, { timeout: t }).catch(() => null);
      const [system, displays, gaming, claude, ssh, approvals] = await Promise.all([
        opt('/api/system'), opt('/api/displays'), opt('/api/gaming'), opt('/api/claude'), opt('/api/ssh'), opt('/api/approvals', 5000),
      ]);
      Object.assign(state, { system: system ?? state.system, displays, gaming, claude, ssh, approvals: approvals || [] });
    } else {
      Object.assign(state, { system: null, displays: null, gaming: null, claude: null, ssh: null, approvals: [] });
    }
  } catch (e) {
    if (e.status === 401) return signedOut('Accesso scaduto, entra di nuovo');
    toast(e.message);
  }
  if (state.view === 'login') show('home'); else render();
}

const showGaming = () => state.gaming && (state.gaming.active || state.mode === 'xbox');

let pollTimer;
async function poll() {
  clearTimeout(pollTimer);
  try { await refresh(); } catch (e) { toast(e.message); }
  // Mentre si gioca i dati della GPU cambiano in fretta: ogni 2 s
  const ms = state.pc === 'waking' ? 3000 : (showGaming() && state.gaming?.active ? 2000 : 5000);
  pollTimer = setTimeout(poll, ms);
}

/** Comando con pulsante occupato e messaggio finale, come command() nell'app Android. */
async function command(key, okMessage, fn) {
  if (state.busy.has(key)) return;
  state.busy.add(key);
  render();
  try {
    await fn();
    if (okMessage) toast(okMessage);
  } catch (e) {
    if (e.status === 401 && state.settings.loggedIn) signedOut('Accesso scaduto, entra di nuovo');
    else toast(e.message || 'Errore di rete');
  } finally {
    state.busy.delete(key);
    await refresh().catch(() => {});
    render();
  }
}

// ---------- azioni ----------

const actions = {
  refresh: () => poll(),
  wake: () => command('wake', 'Richiesta di accensione inviata', async () => {
    await post('/local/wake');
    wakingUntil = Date.now() + 3 * 60 * 1000;
    state.pc = 'waking';
  }),
  wakeGame: () => command('wake', 'Accensione per giocare inviata', async () => {
    await post('/local/wake');
    gameRequested = true;
    wakingUntil = Date.now() + 3 * 60 * 1000;
    state.pc = 'waking';
  }),
  game: () => command('game', 'Modalità gioco: collegati con Moonlight', async () => {
    const r = await post('/api/mode/game', {}, 60000);
    state.mode = r?.mode ?? state.mode;
  }),
  power: (el) => {
    const a = el.dataset.arg;
    const label = { shutdown: 'Spegni', restart: 'Riavvia', sleep: 'Sospendi' }[a];
    if (!confirm(`${label} il PC?\nLe app aperte verranno chiuse.`)) return;
    command('power', { shutdown: 'Il PC si spegne', restart: 'Il PC si riavvia', sleep: 'Il PC va in sospensione' }[a], async () => {
      await post(`/api/system/${a}`);
      state.pc = 'offline';
    });
  },
  display: () => command('display', null, async () => {
    const r = await post('/api/system/display', {}, 40000);
    toast(r?.message || 'Fatto');
  }),
  freeGpu: () => command('gpu', 'VRAM liberata', () => post('/api/gpu/free', {}, 60000)),
  start: (el) => command(el.dataset.arg, null, () => post(`/api/apps/${encodeURIComponent(el.dataset.arg)}/start`)),
  stop: (el) => {
    const app = state.apps.find((a) => a.id === el.dataset.arg);
    command(el.dataset.arg, `${app?.name || 'App'} chiusa`, () => post(`/api/apps/${encodeURIComponent(el.dataset.arg)}/stop`, {}, 60000));
  },
  open: (el) => window.open(resolveOpenUrl(el.dataset.arg), '_blank', 'noopener'),
  logs: (el) => {
    const app = state.apps.find((a) => a.id === el.dataset.arg);
    command(`logs-${el.dataset.arg}`, null, async () => {
      const r = await call(`/api/apps/${encodeURIComponent(el.dataset.arg)}/logs?lines=300`);
      openDialog(`Log di ${app?.name || el.dataset.arg}`, `<pre class="mono">${esc((r?.lines || []).join('\n') || 'Nessuna riga')}</pre>`);
      const pre = $('#dialog pre');
      pre.scrollTop = pre.scrollHeight;
    });
  },
  decide: (el) => {
    const allow = el.dataset.allow === '1';
    command(`approval-${el.dataset.arg}`, allow ? 'Consentito' : 'Rifiutato', async () => {
      await post(`/api/approvals/${encodeURIComponent(el.dataset.arg)}/decide`, { allow });
      state.approvals = state.approvals.filter((a) => a.id !== el.dataset.arg);
    });
  },
  startClaude: () => command('claude', "Claude si apre sul PC: lo trovi nell'app Claude tra le sessioni", async () => {
    state.claude = await post('/api/claude/start', {}, 20000);
  }),
  stopClaude: () => command('claude', 'Claude chiuso', async () => { state.claude = await post('/api/claude/stop', {}, 20000); }),
  openClaude: () => window.open('https://claude.ai/code', '_blank', 'noopener'),
  copySsh: async () => {
    const s = state.ssh;
    const cmd = `ssh ${s.user}@${agentHost()}${s.port !== 22 ? ` -p ${s.port}` : ''}`;
    try { await navigator.clipboard.writeText(cmd); toast(`Copiato «${cmd}»: incollalo nel Terminale di Windows`); }
    catch { prompt('Comando SSH da copiare:', cmd); }
  },
  view: (el) => show(el.dataset.arg),
  logout: () => {
    post('/local/logout').catch(() => {});
    signedOut(null);
  },
  closeDialog: () => $('#dialog').close(),
  termRestart: () => { closeTerminal(); openTerminal(); },
  termClose: () => { closeTerminal(); show('home'); },
  userSave: (el) => saveUser(el.dataset.arg),
  userDelete: (el) => {
    const name = el.dataset.arg;
    if (!confirm(`Eliminare l'utente ${name}?`)) return;
    command('users', `Utente ${name} eliminato`, async () => {
      await call(`/api/users/${encodeURIComponent(name)}`, { method: 'DELETE' });
      await loadUsers();
    });
  },
};

document.addEventListener('click', (ev) => {
  const el = ev.target.closest('[data-act]');
  if (!el || el.disabled) return;
  ev.preventDefault();
  actions[el.dataset.act]?.(el);
});

function openDialog(title, html) {
  const d = $('#dialog');
  d.innerHTML = `<div class="card-head"><h2>${esc(title)}</h2><button class="btn" data-act="closeDialog">Chiudi</button></div>${html}`;
  if (!d.open) d.showModal();
}

// ---------- viste ----------

function show(view) {
  if (state.view === 'terminal' && view !== 'terminal') closeTerminal();
  state.view = view;
  if (view === 'login' || view === 'settings' || view === 'users' || view === 'terminal') {
    renderStatic();
    if (view === 'users') loadUsers().then(() => renderStatic()).catch((e) => toast(e.message));
    if (view === 'terminal') openTerminal();
  }
  render();
}

function renderNav() {
  const b = (act, label, arg, on) => `<button class="btn${on ? ' on' : ''}" data-act="${act}"${arg ? ` data-arg="${arg}"` : ''}>${label}</button>`;
  const logged = state.settings?.loggedIn;
  nav.innerHTML = [
    logged ? b('view', 'Home', 'home', state.view === 'home') : '',
    b('refresh', 'Aggiorna'),
    logged && wasAdmin() ? b('view', 'Terminale', 'terminal', state.view === 'terminal') : '',
    logged && wasAdmin() ? b('view', 'Utenti', 'users', state.view === 'users') : '',
    b('view', 'Impostazioni', 'settings', state.view === 'settings'),
    logged ? b('logout', `Esci (${esc(state.user?.name || state.settings.name || '')})`) : '',
  ].join('');
}

/** Le viste con campi da compilare si disegnano una volta sola (il giro di aggiornamento non le tocca). */
function renderStatic() {
  if (state.view === 'login') main.innerHTML = loginView();
  else if (state.view === 'settings') main.innerHTML = settingsView();
  else if (state.view === 'users') main.innerHTML = usersView();
  else if (state.view === 'terminal') main.innerHTML = terminalView();
  bindForms();
}

function render() {
  renderNav();
  if (state.view === 'home') main.innerHTML = homeView();
  else if (state.view === 'login') {
    const box = $('#login-pc');
    if (box) box.innerHTML = pcStatusLine();
    const setupNow = !!$('#setup-form');
    if (setupNow !== (state.needsSetup && state.pc === 'online')) renderStatic();
  }
}

function pcLabel() {
  const admin = isAdmin();
  switch (state.pc) {
    case 'online':
      if (!admin) return [COLORS.green, 'Acceso'];
      if (state.gaming?.stream?.streaming) return [COLORS.green, 'Acceso, in stream con Moonlight'];
      if (state.mode === 'server') return [COLORS.green, 'Acceso, modalità server'];
      if (state.mode === 'xbox') return [COLORS.green, 'Acceso, modalità Xbox'];
      return [COLORS.green, 'Acceso'];
    case 'waking': return [COLORS.amber, 'In accensione…'];
    case 'offline': return [COLORS.grey, 'Spento o non raggiungibile'];
    default: return [COLORS.grey, 'Controllo…'];
  }
}

function pcStatusLine() {
  const [c, t] = pcLabel();
  const canWake = !!state.settings?.relayUrl;
  const off = state.pc !== 'online';
  return `<div class="row"><span class="dot" style="--c:${c}"></span><span>${esc(t)}</span></div>
    ${state.pc === 'waking' ? '<div class="progress"></div>' : ''}
    ${off && canWake ? `<button class="btn tonal" data-act="wake" ${state.busy.has('wake') || state.pc === 'waking' ? 'disabled' : ''}>Accendi il PC</button>` : ''}`;
}

const tile = (lbl, val, color) => `<div class="tile"><div class="lbl">${esc(lbl)}</div><div class="val"${color ? ` style="--c:${color}"` : ''}>${esc(val)}</div></div>`;
const pill = (text, color) => `<span class="pill" style="--c:${color}">${esc(text)}</span>`;
const spinner = '<span class="spinner"></span>';
const btn = (label, act, { arg, cls = '', disabled = false, extra = '' } = {}) =>
  `<button class="btn ${cls}" data-act="${act}"${arg !== undefined ? ` data-arg="${esc(arg)}"` : ''}${disabled ? ' disabled' : ''}${extra}>${label}</button>`;
function panel(title, accent, trailing, body) {
  return `<section class="card accent" style="--accent:${accent}"><div class="card-head"><h2>${esc(title)}</h2>${trailing || ''}</div>${body}</section>`;
}

function homeView() {
  const admin = isAdmin();
  const left = [pcCard()];
  const right = [];
  if (state.pc === 'online') {
    if (admin) {
      if (state.approvals.length) left.push(approvalsPanel());
      if (showGaming()) right.push(gamingPanel(state.gaming));
      if (state.system) right.push(gpuPanel(state.system));
      if (state.claude) right.push(claudePanel(state.claude));
      if (state.ssh || state.claude) right.push(terminalPanel(state.ssh));
      if (state.displays) right.push(displaysPanel(state.displays));
    }
    const engines = state.apps.filter(isEngine);
    const others = state.apps.filter((a) => !isEngine(a));
    if (engines.length) {
      left.push(sectionHeader('Motori AI', 'Si dividono la GPU: uno alla volta in memoria', COLORS.engine));
      left.push(...engines.map((a) => (admin ? appCard(a) : userAppCard(a))));
    }
    left.push(sectionHeader(admin ? 'App' : 'Le tue app', admin ? 'Usano i motori qui sopra quando servono' : '', 'var(--primary)'));
    if (!admin && !state.apps.length) left.push('<p class="muted small">Nessuna app abilitata: chiedi ad Andrea.</p>');
    left.push(...others.map((a) => (admin ? appCard(a) : userAppCard(a))));
  }
  if (!right.length) return `<div class="col" style="max-width:640px;margin:0 auto">${left.join('')}</div>`;
  return `<div class="grid"><div class="col">${left.join('')}</div><div class="col">${right.join('')}</div></div>`;
}

const sectionHeader = (t, sub, color) =>
  `<div class="section"><span class="dot" style="--c:${color}"></span><h2>${esc(t)}</h2>${sub ? `<span class="sub">${esc(sub)}</span>` : ''}</div>`;

function formatUptime(sec) {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return h > 0 ? `${h} h ${m} min` : `${m} min`;
}

function pcCard() {
  const admin = isAdmin();
  const [color, text] = pcLabel();
  const sys = admin && state.pc === 'online' ? state.system : null;
  let body = '';
  if (sys) {
    const g = sys.gpu?.[0];
    const mem = sys.memory || {};
    const used = ((mem.totalMiB || 0) - (mem.freeMiB || 0)) / 1024;
    body += `<div class="tiles">${tile('RAM', `${fmt0(used)}/${fmt0((mem.totalMiB || 0) / 1024)} GB`)}${tile('GPU', g?.utilPct != null ? `${g.utilPct}%` : '–')}${
      tile('TEMP GPU', g?.tempC != null ? `${g.tempC} °C` : '–', levelColor((g?.tempC || 0) / 90, 0.8, 0.92))}</div>`;
  }
  if (state.pc === 'waking') body += '<div class="progress"></div>';
  const wakeBusy = state.busy.has('wake') || state.pc === 'waking';
  if (state.pc !== 'online') {
    if (state.settings.relayUrl) {
      body += btn('Accendi il PC', 'wake', { cls: 'primary wide', disabled: wakeBusy });
      // Solo l'amministratore: per giocare il countdown non avvia Ollama e ComfyUI
      if (wasAdmin()) body += btn('Accendi per giocare (Steam Deck)', 'wakeGame', { cls: 'wide', disabled: wakeBusy });
    } else {
      body += '<p class="small muted">Per accendere il PC da qui imposta il relay del telefono di casa nelle impostazioni.</p>';
    }
  } else if (admin) {
    if (state.mode !== 'xbox') body += btn('Passa a modalità gioco', 'game', { cls: 'tonal wide', disabled: state.busy.has('game') });
    const off = state.busy.has('power');
    body += `<div class="row">${btn('Spegni', 'power', { arg: 'shutdown', disabled: off })}${btn('Riavvia', 'power', { arg: 'restart', disabled: off })}${
      btn('Sospendi', 'power', { arg: 'sleep', disabled: off })}${btn('Schermo del PC', 'display', { disabled: off || state.busy.has('display'),
      extra: ' title="Riporta l\'immagine sul monitor se è rimasta sullo schermo virtuale di Moonlight"' })}</div>`;
  }
  return `<section class="card pc" style="--state:${color}">
    <div class="pc-title"><span class="dot lg" style="--c:${color}"></span><div class="grow"><div class="big">${esc(text)}</div>
    ${sys ? `<div class="small muted">${esc(sys.hostname)} · acceso da ${formatUptime(sys.uptimeSec || 0)}</div>` : ''}</div></div>
    ${body}</section>`;
}

function stateLabel(a) {
  if (a.virtual && a.detail) return a.detail;
  return { running: a.managed ? 'attiva' : "attiva (avviata fuori dall'agent)", starting: 'in avvio…', stopping: 'in chiusura…' }[a.state] || 'ferma';
}

function appShell(a, inner) {
  return `<section class="card app${isEngine(a) ? ' engine' : ''}" style="--c:${appColor(a)}">${inner}</section>`;
}

function appCard(a) {
  const running = a.state === 'running';
  const busy = state.busy.has(a.id) || a.state === 'starting' || a.state === 'stopping';
  const dot = running ? COLORS.green : busy ? COLORS.amber : COLORS.grey;
  let html = `<div class="app-head"><div class="badge">${esc(monogram(a))}</div>
    <div class="grow"><div class="app-name">${esc(a.name)}</div><div class="small muted"><span class="dot" style="--c:${dot}"></span> ${esc(stateLabel(a))}</div></div>
    ${isEngine(a) ? pill('motore gpu', COLORS.engine) : a.port ? `<span class="small muted">:${esc(a.port)}</span>` : ''}</div>`;
  if (a.lastError) html += `<div class="small err">${esc(a.lastError)}</div>`;
  if (a.requires?.length && !running) html += `<div class="small muted">Avvia anche: ${esc(a.requires.join(', '))}</div>`;
  if (!a.virtual) {
    let row = '';
    if (busy) row += spinner;
    else if (running) row += btn('Ferma', 'stop', { arg: a.id });
    else row += btn('Avvia', 'start', { arg: a.id, cls: 'primary' });
    if (running && a.openUrl) row += btn('Apri', 'open', { arg: a.openUrl });
    if (a.managed) row += btn('Log', 'logs', { arg: a.id, cls: 'text', disabled: state.busy.has(`logs-${a.id}`) });
    html += `<div class="row">${row}</div>`;
  }
  return appShell(a, html);
}

/** App per chi non è amministratore: solo se è pronta, il pulsante per avviarla e quello per aprirla. */
function userAppCard(a) {
  const running = a.state === 'running';
  const busy = state.busy.has(a.id) || a.state === 'starting' || a.state === 'stopping';
  let html = `<div class="app-head"><div class="badge">${esc(monogram(a))}</div><div class="grow app-name">${esc(a.name)}</div>
    <span class="dot" style="--c:${running ? COLORS.green : busy ? COLORS.amber : COLORS.grey}"></span>
    <span class="small">${running ? 'pronta' : busy ? 'si sta avviando…' : 'spenta'}</span></div>`;
  if (busy) html += spinner;
  else if (running) html += a.openUrl ? `<div class="row">${btn('Apri', 'open', { arg: a.openUrl, cls: 'primary' })}</div>` : '';
  else html += `<div class="row">${btn('Avvia', 'start', { arg: a.id, cls: 'primary' })}</div>`;
  return appShell(a, html);
}

function gpuPanel(sys) {
  let body = '';
  const gpus = sys.gpu;
  if (!gpus?.length) body += '<p class="small muted">Dati non disponibili (nvidia-smi non risponde)</p>';
  for (const g of gpus || []) {
    const used = g.memUsedMiB || 0;
    const total = g.memTotalMiB || 0;
    body += `<div>${esc(g.name)}</div>`;
    if (total > 0) body += `<div class="bar"><i style="width:${Math.min(100, (used / total) * 100)}%;--c:${levelColor(used / total, 0.85, 0.95)}"></i></div>`;
    body += `<div class="small muted">${[total > 0 ? `VRAM ${fmt1(used / 1024)} / ${fmt1(total / 1024)} GB` : null,
      g.utilPct != null ? `carico ${g.utilPct}%` : null, g.tempC != null ? `${g.tempC} °C` : null].filter(Boolean).join(' · ')}</div>`;
  }
  const models = sys.ollamaModels;
  body += `<div class="small">${models == null ? 'Ollama spento' : !models.length ? 'Nessun modello Ollama in memoria'
    : `In memoria: ${esc(models.map((m) => `${m.name} (${fmt1((m.sizeVramMiB || 0) / 1024)} GB)`).join(', '))}`}</div>`;
  body += `<div class="row">${state.busy.has('gpu') ? spinner : btn('Libera VRAM', 'freeGpu')}</div>`;
  return panel('GPU e modelli', COLORS.engine, '', body);
}

function gauge(label, value, fraction, color, sub) {
  const f = Math.max(0, Math.min(1, fraction ?? 0));
  // Arco di 270°: circonferenza r=40 → 251,3; il pezzo visibile è 3/4
  const len = 251.3 * 0.75;
  return `<div class="gauge"><svg viewBox="0 0 100 100">
    <circle cx="50" cy="50" r="40" fill="none" stroke="var(--card3)" stroke-width="9" stroke-linecap="round" stroke-dasharray="${len} 251.3" transform="rotate(135 50 50)"/>
    ${fraction != null ? `<circle cx="50" cy="50" r="40" fill="none" stroke="${color}" stroke-width="9" stroke-linecap="round" stroke-dasharray="${len * f} 251.3" transform="rotate(135 50 50)"/>` : ''}
    <text x="50" y="${sub ? 52 : 57}" text-anchor="middle" font-size="19" font-weight="700" fill="currentColor">${esc(value)}</text>
    ${sub ? `<text x="50" y="68" text-anchor="middle" font-size="10" fill="var(--muted)">${esc(sub)}</text>` : ''}
    </svg><div class="lbl">${esc(label)}</div></div>`;
}

const fpsColor = (fps) => (fps == null ? COLORS.grey : fps >= 60 ? COLORS.green : fps >= 30 ? COLORS.amber : COLORS.red);
function presentModeLabel(m) {
  if (/independent flip/i.test(m)) return 'schermo intero';
  if (/composed/i.test(m)) return 'in finestra';
  return m;
}

function fpsBlock(f) {
  if (!f) return `<div class="fps small">FPS: l'agent sul PC va aggiornato per misurarli.</div>`;
  if (!f.available) return `<div class="fps small">FPS non disponibili: ${esc(f.reason || 'PresentMon non risponde')}</div>`;
  if (f.idle) return '<div class="fps small muted">Gli FPS si misurano appena parte un gioco.</div>';
  if (f.fps == null) return `<div class="fps small row">${spinner} Misuro gli FPS… (nessun gioco sta disegnando frame)</div>`;
  const extra = [f.game?.process, f.displayedFps != null && f.fps - f.displayedFps > 3 ? `${f.displayedFps} mostrati` : null,
    f.game?.presentMode ? presentModeLabel(f.game.presentMode) : null].filter(Boolean).join(' · ');
  return `<div class="fps"><div class="row" style="align-items:flex-end">
    <span class="n" style="--c:${fpsColor(f.fps)}">${f.fps}</span><span class="muted" style="margin-bottom:4px">FPS</span>
    <span class="grow"></span><div style="text-align:right"><div style="color:${fpsColor(f.low1)};font-weight:600">1% low ${f.low1 ?? '–'}</div>
    ${f.frameTimeMs != null ? `<div class="small muted">${fmt1(f.frameTimeMs)} ms per frame</div>` : ''}</div></div>
    ${extra ? `<div class="small muted">${esc(extra)}</div>` : ''}</div>`;
}

function gamingPanel(g) {
  const st = g.stream || {};
  const trailing = st.streaming ? pill('in stream', COLORS.game) : g.game ? pill('in gioco', COLORS.game) : pill('in attesa', COLORS.grey);
  let body = `<div class="big" style="font-size:19px;font-weight:600">${esc(g.game ? g.game.name : st.streaming ? 'Moonlight collegato (desktop o gioco fuori da Steam)' : 'Nessun gioco aperto')}</div>`;
  if (st.streaming && st.since) body += `<div class="small muted">Stream dalle ${esc(String(st.since).split('T')[1]?.slice(0, 5) || '')}</div>`;
  body += fpsBlock(g.fps);
  for (const gpu of g.gpu || []) {
    body += `<div class="muted">${esc(String(gpu.name || '').replace(/^NVIDIA /, '').replace(/^GeForce /, ''))}</div>`;
    const p = gpu.powerW, lim = gpu.powerLimitW;
    const pf = p != null && lim ? p / lim : null;
    body += `<div class="gauges">${gauge('CARICO GPU', gpu.utilPct != null ? `${gpu.utilPct}%` : '–', gpu.utilPct != null ? gpu.utilPct / 100 : null, levelColor((gpu.utilPct || 0) / 100, 0.95, 1.01))}${
      gauge('TEMPERATURA', gpu.tempC != null ? `${gpu.tempC}°` : '–', gpu.tempC != null ? gpu.tempC / 90 : null, levelColor((gpu.tempC || 0) / 90, 0.8, 0.92))}${
      gauge('POTENZA', p != null ? `${fmt0(p)} W` : '–', pf, levelColor(pf || 0, 0.9, 0.98), lim != null ? `di ${fmt0(lim)}` : null)}</div>`;
    const used = gpu.memUsedMiB, total = gpu.memTotalMiB;
    body += `<div class="tiles">${tile('FREQUENZA', gpu.clockMHz != null ? `${gpu.clockMHz} MHz` : '–')}${tile('MEMORIA', gpu.memClockMHz != null ? `${gpu.memClockMHz} MHz` : '–')}${
      tile('VENTOLE', gpu.fanPct != null ? `${gpu.fanPct}%` : '–')}${
      tile('VRAM', used != null && total != null ? `${fmt1(used / 1024)}/${fmt0(total / 1024)} GB` : '–', levelColor(used != null && total ? used / total : 0, 0.85, 0.95))}${
      tile('ENCODER', gpu.encoderPct != null ? `${gpu.encoderPct}%` : '–', levelColor((gpu.encoderPct || 0) / 100, 0.8, 0.95))}${tile('STATO', gpu.pstate || '–')}</div>`;
    const limits = (gpu.throttle || []).filter((t) => t !== 'a riposo');
    if (limits.length) body += `<div class="small" style="color:${COLORS.amber}">⚠ Frenata da: ${esc(limits.join(', '))}</div>`;
  }
  if (!g.gpu?.length) body += '<p class="small muted">Dati della GPU non disponibili (nvidia-smi non risponde)</p>';
  const mem = g.memory || {};
  const usedGb = ((mem.totalMiB || 0) - (mem.freeMiB || 0)) / 1024;
  body += `<div class="tiles">${tile('CPU', g.cpuPct != null ? `${g.cpuPct}%` : '–', levelColor((g.cpuPct || 0) / 100, 0.85, 0.95))}${
    tile('RAM', `${fmt1(usedGb)}/${fmt0((mem.totalMiB || 0) / 1024)} GB`, levelColor(mem.totalMiB ? (usedGb * 1024) / mem.totalMiB : 0, 0.85, 0.95))}</div>`;
  return panel('Modalità gioco', COLORS.game, trailing, body);
}

function displaysPanel(d) {
  const active = (d.displays || []).filter((s) => s.active).length;
  let body = d.available ? '' : `<p class="small muted">${esc(d.reason || 'Elenco degli schermi non disponibile')}</p>`;
  for (const s of (d.displays || []).filter((x) => !x.disconnected || x.active)) {
    const info = [s.active ? 'acceso' : 'spento', s.active && s.resolution ? s.resolution.replace(' X ', '×') : null,
      s.active && s.hz ? `${s.hz} Hz` : null, String(s.name || '').replace(/^\\\\\.\\/, '') || null].filter(Boolean).join(' · ');
    body += `<div class="inner"><div class="row"><span class="dot" style="--c:${s.active ? COLORS.green : COLORS.grey}"></span>
      <div class="grow"><div>${esc((s.monitor || s.name) + (s.virtual ? ' (virtuale)' : ''))}</div><div class="small muted">${esc(info)}</div></div>
      ${s.moonlight ? pill('moonlight', COLORS.game) : ''}${s.primary && s.active ? pill('principale', COLORS.screen) : ''}</div></div>`;
  }
  const st = d.stream || {};
  body += `<div class="small muted">${esc(!st.available ? 'Sunshine non trovato: non so se Moonlight è collegato'
    : st.streaming ? `Moonlight è collegato${st.outputName ? ` (Sunshine trasmette: ${st.outputName})` : ''}` : 'Moonlight non è collegato')}</div>`;
  return panel('Monitor', COLORS.screen, `<span class="small muted">${active} acces${active === 1 ? 'o' : 'i'}</span>`, body);
}

function claudePanel(c) {
  const app = (c.mode || 'code') === 'app';
  const text = app
    ? (c.running ? "L'app Claude è aperta sul PC: da claude.ai o dall'app Claude vedi e usi il PC." : "Apre l'app Claude sul desktop del PC, così da qui vedi e usi il PC.")
    : (c.running ? `Controllo remoto acceso in ${c.cwd}. Scrivigli dall'app Claude (sessione «${c.name}»).` : `Apre Claude in una finestra sul PC con il controllo remoto acceso, nella cartella ${c.cwd}.`);
  let body = `<div class="small muted">${esc(text)}</div>`;
  if (c.approvals) body += '<div class="small muted">Le richieste di permesso arrivano anche qui.</div>';
  body += `<div class="row">${state.busy.has('claude') ? spinner : c.running
    ? btn('Apri Claude', 'openClaude', { cls: 'claude' }) + btn('Chiudi', 'stopClaude')
    : btn('▶ Avvia Claude', 'startClaude', { cls: 'claude' })}</div>`;
  return panel('Claude sul PC', COLORS.claude, c.running ? pill('attivo', COLORS.green) : pill('spento', COLORS.grey), body);
}

function terminalPanel(ssh) {
  const trailing = ssh?.running ? pill('ssh attivo', COLORS.green) : ssh?.installed ? pill('ssh spento', COLORS.amber) : pill('ssh da attivare', COLORS.grey);
  const text = ssh?.running ? `PowerShell del PC via SSH come ${ssh.user}, solo attraverso Tailscale (serve la chiave di questo PC fra quelle autorizzate).`
    : ssh?.installed ? 'Il server SSH è installato ma spento: avvialo dal terminale qui sotto con «Start-Service sshd».'
      : 'Per il terminale vero lancia una volta boot\\installa-ssh.ps1 sul PC con la chiave pubblica di questo computer.';
  return panel('Terminale del PC', COLORS.engine, trailing, `<div class="small muted">${esc(text)}</div>
    <div class="row">${ssh?.running ? btn('Copia comando SSH', 'copySsh', { cls: 'primary' }) : ''}${btn('Comandi rapidi', 'view', { arg: 'terminal' })}</div>`);
}

function approvalsPanel() {
  let body = '';
  for (const a of state.approvals) {
    const off = state.busy.has(`approval-${a.id}`);
    const minutes = Math.max(0, Math.floor((a.expiresAt - Date.now()) / 60000));
    body += `<div class="inner"><div class="small" style="color:${COLORS.amber};font-weight:600">${esc(String(a.source || 'PC').toUpperCase())}</div>
      <div>${esc(a.title)}</div>
      ${a.detail && a.detail !== a.title ? `<pre class="detail mono">${esc(a.detail)}</pre>` : ''}
      <div class="small muted">Scade tra ${minutes} min: poi la domanda resta solo sul PC</div>
      <div class="row">${btn('Consenti', 'decide', { arg: a.id, cls: 'ok', disabled: off, extra: ' data-allow="1"' })}${btn('Rifiuta', 'decide', { arg: a.id, cls: 'danger', disabled: off, extra: ' data-allow="0"' })}</div></div>`;
  }
  return panel('Permessi richiesti', COLORS.amber, pill(String(state.approvals.length), COLORS.amber), body);
}

// ---------- accesso e impostazioni ----------

function loginView() {
  const setup = state.needsSetup && state.pc === 'online';
  const status = `<div id="login-pc">${pcStatusLine()}</div>`;
  if (setup) {
    return `<form class="card narrow" id="setup-form"><h2>Primo accesso di Andrea</h2>${status}
      <p class="small muted">Scegli la password di Andrea. Serve il token dell'agent (in <span class="mono">agent\\config.json</span> sul PC).</p>
      ${state.settings.hasAgentToken ? '<p class="small muted">Token dell\'agent già salvato.</p>' : '<label>Token dell\'agent<input type="password" name="agentToken" required autocomplete="off"></label>'}
      <label>Password<input type="password" name="password" required minlength="6" autocomplete="new-password"></label>
      <label>Ripeti la password<input type="password" name="password2" required autocomplete="new-password"></label>
      <button class="btn primary wide" type="submit">Salva e entra</button></form>`;
  }
  return `<form class="card narrow" id="login-form"><h2>Accedi</h2>${status}
    <label>Nome<input type="text" name="name" required autocomplete="username" value="${esc(state.settings.name || '')}"></label>
    <label>Password<input type="password" name="password" required autocomplete="current-password"></label>
    <button class="btn primary wide" type="submit">Entra</button>
    <p class="small muted">Per entrare il PC deve essere acceso. PC: <span class="mono">${esc(state.settings.agentUrl)}</span></p></form>`;
}

function settingsView() {
  const s = state.settings;
  return `<form class="card narrow" id="settings-form"><h2>Impostazioni</h2>
    <p class="small muted">Gli stessi dati dell'app sul telefono. Questo PC deve essere nella rete Tailscale.</p>
    <label>Indirizzo del PC (agent)<input type="text" name="agentUrl" required placeholder="http://latereyes-pc:7070" value="${esc(s.agentUrl)}"></label>
    <label>Relay del telefono di casa (per accendere il PC)<input type="text" name="relayUrl" placeholder="http://telefono-casa:8765" value="${esc(s.relayUrl)}"></label>
    <label>Token del relay<input type="password" name="relayToken" autocomplete="off" placeholder="${s.hasRelayToken ? 'salvato (lascia vuoto per non cambiarlo)' : ''}"></label>
    <label>Token dell'agent (solo per il primo accesso di Andrea)<input type="password" name="agentToken" autocomplete="off" placeholder="${s.hasAgentToken ? 'salvato (lascia vuoto per non cambiarlo)' : 'facoltativo'}"></label>
    <p class="small muted">Se Andrea ha messo il relay in <span class="mono">config.json</span> sul PC, relay e token arrivano da soli dopo l'accesso. Per cancellare un token salvato scrivi «-».</p>
    <button class="btn primary wide" type="submit">Salva</button>
    <p class="small muted center">PC Remoto ${esc(s.version || '')}</p></form>`;
}

function bindForms() {
  const login = $('#login-form');
  if (login) login.onsubmit = (ev) => {
    ev.preventDefault();
    const f = new FormData(login);
    command('login', null, async () => {
      const r = await post('/local/login', { name: f.get('name'), password: f.get('password') });
      state.settings = r.settings;
      state.user = r.user;
      show('home');
    });
  };
  const setup = $('#setup-form');
  if (setup) setup.onsubmit = (ev) => {
    ev.preventDefault();
    const f = new FormData(setup);
    if (f.get('password') !== f.get('password2')) return toast('Le due password non sono uguali');
    command('login', 'Password salvata', async () => {
      const r = await post('/local/setup', { agentToken: f.get('agentToken') || '', password: f.get('password') });
      state.settings = r.settings;
      state.user = r.user;
      state.needsSetup = false;
      show('home');
    });
  };
  const settings = $('#settings-form');
  if (settings) settings.onsubmit = async (ev) => {
    ev.preventDefault();
    const f = new FormData(settings);
    try {
      const before = state.settings.agentUrl;
      state.settings = await post('/local/settings', Object.fromEntries(f.entries()));
      if (state.settings.agentUrl !== before) { state.user = null; state.pc = 'unknown'; }
      toast('Impostazioni salvate');
      show(state.settings.loggedIn ? 'home' : 'login');
      poll();
    } catch (e) { toast(e.message); }
  };
  const newUser = $('#new-user');
  if (newUser) newUser.onsubmit = (ev) => {
    ev.preventDefault();
    const f = new FormData(newUser);
    const name = String(f.get('name')).trim();
    command('users', `Utente ${name} creato`, async () => {
      await post('/api/users', { name, password: f.get('password'), apps: f.getAll('apps') });
      await loadUsers();
      renderStatic();
    });
  };
  const term = $('#term-form');
  if (term) term.onsubmit = (ev) => {
    ev.preventDefault();
    const input = term.elements.line;
    sendTerminal(input.value);
    input.value = '';
  };
  // Cursore nel primo campo da riempire (nome, password, indirizzo, comando)
  if (state.view !== 'users') [...main.querySelectorAll('input[type=text], input[type=password]')].find((i) => !i.value)?.focus();
}

// ---------- utenti ----------

async function loadUsers() {
  state.users = await call('/api/users');
}

function appChecks(prefix, selected) {
  const list = state.apps.filter((a) => !a.virtual);
  if (!list.length) return '<p class="small muted">Elenco delle app non disponibile (PC spento?)</p>';
  return `<div class="row">${list.map((a) => `<label class="check"><input type="checkbox" name="apps" value="${esc(a.id)}" data-user="${esc(prefix)}"${selected.includes(a.id) ? ' checked' : ''}>${esc(a.name)}</label>`).join('')}</div>`;
}

function usersView() {
  const cards = state.users.map((u) => {
    if (u.role === 'admin') return `<section class="card"><div class="card-head"><h2>${esc(u.name)}</h2>${pill('amministratore', COLORS.green)}</div><p class="small muted">Vede e avvia tutto.</p></section>`;
    return `<section class="card" data-user-card="${esc(u.name)}"><div class="card-head"><h2>${esc(u.name)}</h2></div>
      ${appChecks(u.name, u.apps || [])}
      <label class="small muted" style="display:flex;flex-direction:column;gap:4px">Nuova password (vuota = non cambia)<input type="password" data-pass="${esc(u.name)}" autocomplete="new-password"></label>
      <div class="row">${btn('Salva', 'userSave', { arg: u.name, cls: 'primary' })}${btn('Elimina', 'userDelete', { arg: u.name, cls: 'danger' })}</div></section>`;
  }).join('');
  return `<div class="col" style="max-width:720px;margin:0 auto">
    <p class="small muted">Gli utenti normali vedono solo se il PC è acceso, il pulsante per accenderlo e le app abilitate qui.</p>
    ${cards || '<p class="muted">Carico gli utenti…</p>'}
    <form class="card" id="new-user"><h2>Nuovo utente</h2>
      <label>Nome<input type="text" name="name" required></label>
      <label>Password<input type="password" name="password" required minlength="6" autocomplete="new-password"></label>
      ${appChecks('', [])}
      <button class="btn primary" type="submit">Crea utente</button></form></div>`;
}

function saveUser(name) {
  const apps = [...document.querySelectorAll('input[name=apps]')].filter((i) => i.dataset.user === name && i.checked).map((i) => i.value);
  const pass = [...document.querySelectorAll('input[data-pass]')].find((i) => i.dataset.pass === name)?.value || '';
  command('users', `Utente ${name} aggiornato`, async () => {
    await post(`/api/users/${encodeURIComponent(name)}`, pass ? { apps, password: pass } : { apps });
    await loadUsers();
    renderStatic();
  });
}

// ---------- terminale ----------

let term = null; // { id, since, alive, stop }

function terminalView() {
  return `<div class="col">
    <div class="card-head"><h2>Comandi rapidi (PowerShell sul PC)</h2><div class="row">${btn('Ricomincia', 'termRestart', { extra: ' title="Chiude la shell e ne apre una nuova (come Ctrl+C)"' })}${btn('Chiudi', 'termClose')}</div></div>
    <pre class="term" id="term-out"></pre>
    <form class="term-in" id="term-form"><input type="text" name="line" autocomplete="off" placeholder="Scrivi un comando e premi Invio"><button class="btn primary" type="submit">Invia</button></form>
    <p class="small muted">Per un terminale completo usa SSH (pannello «Terminale del PC»). La shell si chiude dopo 15 minuti senza uso.</p></div>`;
}

function termWrite(text) {
  const out = $('#term-out');
  if (!out) return;
  const atBottom = out.scrollHeight - out.scrollTop - out.clientHeight < 40;
  out.textContent = (out.textContent + text).slice(-200000);
  if (atBottom) out.scrollTop = out.scrollHeight;
}

async function openTerminal() {
  if (term?.alive) return;
  const mine = { id: null, since: 0, alive: true, stop: false };
  term = mine;
  termWrite('Apro il terminale sul PC…\n');
  try {
    mine.id = (await post('/api/terminal')).id;
  } catch (e) {
    mine.alive = false;
    termWrite(`\n${e.message}\n`);
    return;
  }
  let errors = 0;
  while (!mine.stop) {
    try {
      const c = await call(`/api/terminal/${encodeURIComponent(mine.id)}?since=${mine.since}&wait=15000`, { timeout: 25000 });
      errors = 0;
      mine.since = c.next;
      if (c.text) termWrite(c.text);
      if (c.alive === false) { mine.alive = false; termWrite('\n[la shell si è chiusa: premi «Ricomincia»]\n'); break; }
    } catch (e) {
      if (mine.stop) break;
      if (e.status === 403 || e.status === 404) { mine.alive = false; termWrite(`\n${e.message}\n`); break; }
      // Rete che va e viene: riprova con calma
      if (++errors > 20) { mine.alive = false; termWrite(`\nCollegamento perso: ${e.message}\n`); break; }
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
}

function sendTerminal(line) {
  if (!term?.id || !term.alive) return toast('Il terminale non è aperto');
  post(`/api/terminal/${encodeURIComponent(term.id)}/input`, { line }).catch((e) => toast(`Comando non inviato: ${e.message}`));
}

function closeTerminal() {
  if (!term) return;
  term.stop = true;
  term.alive = false;
  if (term.id) call(`/api/terminal/${encodeURIComponent(term.id)}`, { method: 'DELETE', timeout: 5000 }).catch(() => {});
  term = null;
}

// ---------- avvio ----------

window.addEventListener('beforeunload', closeTerminal);

(async () => {
  try {
    await loadSettings();
  } catch (e) {
    main.innerHTML = `<p class="err center">${esc(e.message)}</p>`;
    return;
  }
  if (!state.settings.agentUrl) show('settings');
  else if (!state.settings.loggedIn) show('login');
  else render();
  poll();
})();
