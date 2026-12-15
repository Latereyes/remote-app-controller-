'use strict';
/*
 * PC Remoto per desktop: la stessa app del telefono, da usare su un altro PC (Windows, ma va anche su Linux e Mac).
 *
 * Un piccolo server su 127.0.0.1 serve l'interfaccia (cartella public/) e fa da tramite verso l'agent del PC
 * (Tailscale, porta 7070) e verso il relay Wake-on-LAN del telefono di casa. Così l'agent e il relay restano
 * come sono (niente CORS da aggiungere) e token e accesso stanno in un file dell'utente, non nel browser.
 *
 * Un solo file CommonJS con i soli moduli di Node: è quello che serve per farne un .exe
 * (Single Executable Application di Node, vedi .github/workflows/desktop.yml).
 */
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');

const VERSION = '0.1.0';
const DEFAULT_PORT = 7171;
/** Intestazione che solo la nostra pagina manda: un sito qualsiasi aperto nel browser non può usare il server. */
const GUARD_HEADER = 'x-pc-remoto';

let sea = null;
try { sea = require('node:sea'); } catch { /* Node senza SEA */ }
const inSea = () => !!(sea && sea.isSea && sea.isSea());

// ---------- impostazioni ----------

/** Cartella dei dati: %APPDATA%\PC Remoto su Windows, ~/.config/pc-remoto altrove. */
function dataDir() {
  if (process.env.PC_REMOTO_DIR) return process.env.PC_REMOTO_DIR;
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'PC Remoto');
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'pc-remoto');
}

/** "pc-casa:7070" → "http://pc-casa:7070", senza barra finale (come l'app Android). */
function normalizeUrl(raw) {
  const s = String(raw || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  return /^https?:\/\//i.test(s) ? s : `http://${s}`;
}

const EMPTY = { agentUrl: '', relayUrl: '', relayToken: '', agentToken: '', sessionToken: '', role: '', name: '' };

function createStore(dir = dataDir()) {
  const file = path.join(dir, 'impostazioni.json');
  let data = { ...EMPTY };
  try { data = { ...EMPTY, ...JSON.parse(fs.readFileSync(file, 'utf8')) }; } catch { /* primo avvio */ }
  return {
    file,
    get: () => ({ ...data }),
    save(patch) {
      data = { ...data, ...patch };
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, file);
      return { ...data };
    },
  };
}

/** Quello che la pagina può vedere delle impostazioni: i token mai, solo se ci sono. */
function publicSettings(s) {
  return {
    agentUrl: s.agentUrl,
    relayUrl: s.relayUrl,
    hasRelayToken: !!s.relayToken,
    hasAgentToken: !!s.agentToken,
    loggedIn: !!s.sessionToken,
    role: s.sessionToken ? s.role : '',
    // L'ultimo nome usato resta, così il modulo di accesso è già compilato
    name: s.name,
    version: VERSION,
  };
}

// ---------- file dell'interfaccia ----------

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const PUBLIC_FILES = ['index.html', 'app.js', 'style.css', 'icona.svg'];

/** Nel .exe i file sono dentro l'eseguibile (asset della SEA); altrimenti si leggono da public/. */
function readPublic(name) {
  if (!PUBLIC_FILES.includes(name)) return null;
  if (inSea()) {
    try { return Buffer.from(sea.getAsset(name)); } catch { return null; }
  }
  try { return fs.readFileSync(path.join(__dirname, 'public', name)); } catch { return null; }
}

// ---------- richieste verso agent e relay ----------

/** Richiesta all'agent o al relay; risponde { status, body } con il corpo così com'è. */
async function upstream(url, { method = 'GET', token, body, timeoutMs = 15000, signal } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json; charset=utf-8';
  const signals = [AbortSignal.timeout(timeoutMs)];
  if (signal) signals.push(signal);
  const res = await fetch(url, { method, headers, body: body === undefined ? undefined : body, signal: AbortSignal.any(signals) });
  return { status: res.status, body: Buffer.from(await res.arrayBuffer()), type: res.headers.get('content-type') || 'application/json' };
}

function networkError(e, what) {
  if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) return `${what} non risponde (tempo scaduto)`;
  const code = e && e.cause && e.cause.code;
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return `${what}: indirizzo sconosciuto (Tailscale è acceso su questo PC?)`;
  if (code === 'ECONNREFUSED') return `${what}: connessione rifiutata`;
  return `${what} non raggiungibile${code ? ` (${code})` : ''}`;
}

async function readBody(req, limit = 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw Object.assign(new Error('richiesta troppo grande'), { status: 413 });
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

async function readJson(req) {
  const buf = await readBody(req, 65536);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); } catch { throw Object.assign(new Error('JSON non valido'), { status: 400 }); }
}

// ---------- server locale ----------

/**
 * Rotte della pagina (tutte con l'intestazione x-pc-remoto e solo da questo PC):
 *   GET  /local/settings          impostazioni senza i token
 *   POST /local/settings          { agentUrl, relayUrl, relayToken?, agentToken? }
 *   POST /local/login             { name, password } → login sull'agent, il token resta qui
 *   POST /local/setup             { agentToken, password } → primo accesso di Andrea
 *   POST /local/logout
 *   POST /local/wake              Wake-on-LAN dal relay del telefono di casa
 *   GET  /local/ping              per riconoscere un'altra copia già aperta
 *   /api/...                      girate all'agent con il token di sessione
 */
function createServer({ store, port = DEFAULT_PORT, log = console.log, onActivity = () => {} } = {}) {
  const hostOk = (h) => h === `127.0.0.1:${port}` || h === `localhost:${port}`;

  const send = (res, status, obj) => {
    const data = Buffer.from(JSON.stringify(obj));
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': data.length, 'cache-control': 'no-store' });
    res.end(data);
  };

  /** Dopo l'accesso: salva token, ruolo e (se mancano) relay ricevuto dall'agent. */
  function signedIn(login) {
    const s = store.get();
    const u = login.user || {};
    const relay = u.relay || {};
    return store.save({
      sessionToken: login.token,
      role: u.role || 'user',
      name: u.name || '',
      relayUrl: s.relayUrl || normalizeUrl(relay.url || ''),
      relayToken: s.relayToken || relay.token || '',
    });
  }

  async function authCall(res, apiPath, body, token) {
    const s = store.get();
    if (!s.agentUrl) return send(res, 400, { error: "Imposta prima l'indirizzo del PC" });
    let r;
    try {
      r = await upstream(s.agentUrl + apiPath, { method: 'POST', token, body: JSON.stringify(body), timeoutMs: 10000 });
    } catch (e) {
      return send(res, 502, { error: networkError(e, "L'agent del PC") });
    }
    let parsed = null;
    try { parsed = JSON.parse(r.body.toString('utf8')); } catch { /* risposta non JSON */ }
    if (r.status < 200 || r.status > 299 || !parsed || !parsed.token) {
      return send(res, r.status >= 400 ? r.status : 502, { error: (parsed && parsed.error) || `Errore HTTP ${r.status}` });
    }
    signedIn(parsed);
    send(res, 200, { user: parsed.user, settings: publicSettings(store.get()) });
  }

  async function local(req, res, route) {
    if (route === '/local/ping') return send(res, 200, { app: 'pc-remoto', version: VERSION });
    if (route === '/local/settings' && req.method === 'GET') return send(res, 200, publicSettings(store.get()));
    if (req.method !== 'POST') return send(res, 405, { error: 'metodo non ammesso' });
    const body = await readJson(req);

    if (route === '/local/settings') {
      const s = store.get();
      const patch = {};
      if (body.agentUrl !== undefined) patch.agentUrl = normalizeUrl(body.agentUrl);
      if (body.relayUrl !== undefined) patch.relayUrl = normalizeUrl(body.relayUrl);
      // Token vuoto = lascia quello salvato; "-" lo cancella
      for (const k of ['relayToken', 'agentToken']) {
        if (typeof body[k] === 'string' && body[k].trim()) patch[k] = body[k].trim() === '-' ? '' : body[k].trim();
      }
      // Con un PC diverso l'accesso fatto sul vecchio non vale
      if (patch.agentUrl !== undefined && patch.agentUrl !== s.agentUrl) Object.assign(patch, { sessionToken: '', role: '', name: '' });
      return send(res, 200, publicSettings(store.save(patch)));
    }
    if (route === '/local/login') {
      return authCall(res, '/api/auth/login', { name: String(body.name || '').trim(), password: String(body.password || '') });
    }
    if (route === '/local/setup') {
      const token = String(body.agentToken || '').trim() || store.get().agentToken;
      if (!token) return send(res, 400, { error: "Serve il token dell'agent (config.json sul PC)" });
      store.save({ agentToken: token });
      return authCall(res, '/api/auth/setup', { password: String(body.password || '') }, token);
    }
    if (route === '/local/logout') {
      const s = store.get();
      if (s.sessionToken && s.agentUrl) {
        upstream(`${s.agentUrl}/api/auth/logout`, { method: 'POST', token: s.sessionToken, timeoutMs: 4000 }).catch(() => {});
      }
      return send(res, 200, publicSettings(store.save({ sessionToken: '', role: '' })));
    }
    if (route === '/local/wake') {
      const s = store.get();
      if (!s.relayUrl) return send(res, 400, { error: 'Imposta il relay del telefono di casa nelle impostazioni' });
      try {
        const r = await upstream(`${s.relayUrl}/wake`, { method: 'POST', token: s.relayToken, body: '{}', timeoutMs: 8000 });
        res.writeHead(r.status, { 'content-type': r.type, 'cache-control': 'no-store' });
        return res.end(r.body);
      } catch (e) {
        return send(res, 502, { error: networkError(e, 'Il relay del telefono di casa') });
      }
    }
    return send(res, 404, { error: 'rotta sconosciuta' });
  }

  async function proxy(req, res, url) {
    const s = store.get();
    if (!s.agentUrl) return send(res, 400, { error: "Imposta prima l'indirizzo del PC" });
    const ctrl = new AbortController();
    res.on('close', () => { if (!res.writableFinished) ctrl.abort(); });
    const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await readBody(req);
    let r;
    try {
      r = await upstream(s.agentUrl + url.pathname + url.search, {
        method: req.method,
        token: s.sessionToken || undefined,
        body: body && body.length ? body : (req.method === 'POST' ? '{}' : undefined),
        // Il terminale aspetta fino a 15 s, lo stop di un'app e il cambio di modalità anche di più
        timeoutMs: 90000,
        signal: ctrl.signal,
      });
    } catch (e) {
      if (ctrl.signal.aborted) return;
      return send(res, 502, { error: networkError(e, "L'agent del PC"), offline: true });
    }
    // Sessione scaduta o password cambiata: l'accesso salvato non vale più
    if (r.status === 401 && s.sessionToken && !url.pathname.startsWith('/api/auth/')) {
      store.save({ sessionToken: '', role: '' });
    }
    res.writeHead(r.status, { 'content-type': r.type, 'cache-control': 'no-store' });
    res.end(r.body);
  }

  const server = http.createServer(async (req, res) => {
    try {
      // Contro il DNS rebinding: si risponde solo a chi chiama 127.0.0.1 o localhost con la nostra porta
      if (!hostOk(req.headers.host)) return send(res, 403, { error: 'host non ammesso' });
      const url = new URL(req.url, `http://127.0.0.1:${port}`);
      const route = url.pathname;
      if (route.startsWith('/local/') || route.startsWith('/api/')) {
        if (req.headers[GUARD_HEADER] !== '1') return send(res, 403, { error: 'solo dalla pagina di PC Remoto' });
        const origin = req.headers.origin;
        if (origin && !hostOk(origin.replace(/^http:\/\//, ''))) return send(res, 403, { error: 'origine non ammessa' });
        onActivity();
        return route.startsWith('/local/') ? await local(req, res, route) : await proxy(req, res, url);
      }
      if (req.method !== 'GET') return send(res, 405, { error: 'metodo non ammesso' });
      const name = route === '/' ? 'index.html' : route.slice(1);
      const file = readPublic(name);
      if (!file) return send(res, 404, { error: 'non trovato' });
      res.writeHead(200, {
        'content-type': TYPES[path.extname(name)] || 'application/octet-stream',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-ancestors 'none'",
      });
      res.end(file);
    } catch (e) {
      log(`Errore: ${e.message}`);
      if (!res.headersSent) send(res, e.status || 500, { error: e.message });
      else res.destroy();
    }
  });
  return server;
}

// ---------- finestra ----------

/** Edge o Chrome in modalità «app» (finestra senza barre, come un programma); se mancano, il browser predefinito. */
function openWindow(url, log = console.log) {
  const size = '--window-size=1180,880';
  const tryRun = (cmd, args) => {
    try {
      const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: false });
      child.on('error', () => {});
      child.unref();
      return true;
    } catch { return false; }
  };
  if (process.platform === 'win32') {
    const roots = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean);
    const browsers = [['Microsoft', 'Edge', 'Application', 'msedge.exe'], ['Google', 'Chrome', 'Application', 'chrome.exe']];
    for (const b of browsers) {
      for (const r of roots) {
        const exe = path.join(r, ...b);
        if (fs.existsSync(exe) && tryRun(exe, [`--app=${url}`, size])) return;
      }
    }
    if (tryRun('cmd', ['/c', 'start', '""', url])) return;
  } else if (process.platform === 'darwin') {
    if (tryRun('open', [url])) return;
  } else {
    for (const b of ['microsoft-edge', 'google-chrome', 'chromium', 'chromium-browser']) {
      const found = (process.env.PATH || '').split(':').some((d) => d && fs.existsSync(path.join(d, b)));
      if (found && tryRun(b, [`--app=${url}`, size])) return;
    }
    if (tryRun('xdg-open', [url])) return;
  }
  log(`Apri nel browser: ${url}`);
}

/** Se c'è già PC Remoto aperto su questa porta basta aprire un'altra finestra. */
async function alreadyRunning(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/local/ping`, { headers: { [GUARD_HEADER]: '1' }, signal: AbortSignal.timeout(1500) });
    const j = await r.json();
    return j.app === 'pc-remoto';
  } catch { return false; }
}

function main() {
  const args = process.argv.slice(2);
  const portArg = args.find((a) => a.startsWith('--porta='));
  const port = Number(portArg ? portArg.split('=')[1] : process.env.PC_REMOTO_PORT) || DEFAULT_PORT;
  const noWindow = args.includes('--senza-finestra');
  const url = `http://127.0.0.1:${port}/`;
  const store = createStore();

  // Si chiude da solo quando la finestra resta chiusa: la pagina si fa sentire ogni pochi secondi
  // (anche ridotta a icona il browser la sveglia almeno una volta al minuto)
  let last = Date.now();
  const IDLE_MS = 3 * 60 * 1000;
  const server = createServer({ store, port, onActivity: () => { last = Date.now(); } });

  server.on('error', async (e) => {
    if (e.code === 'EADDRINUSE' && await alreadyRunning(port)) {
      console.log('PC Remoto è già aperto: apro un\'altra finestra.');
      if (!noWindow) openWindow(url);
      setTimeout(() => process.exit(0), 500);
      return;
    }
    console.error(`Non riesco ad aprire la porta ${port}: ${e.message}`);
    console.error('Prova con un\'altra porta: PC-Remoto.exe --porta=7272');
    setTimeout(() => process.exit(1), 8000);
  });

  server.listen(port, '127.0.0.1', () => {
    console.log(`PC Remoto ${VERSION} su ${url}`);
    console.log(`Impostazioni: ${store.file}`);
    console.log('Questa finestra si chiude da sola qualche minuto dopo la finestra di PC Remoto.');
    if (!noWindow) openWindow(url);
    if (!noWindow) {
      setInterval(() => {
        if (Date.now() - last > IDLE_MS) {
          console.log('Finestra chiusa: esco.');
          process.exit(0);
        }
      }, 15000).unref();
    }
  });
}

module.exports = { createServer, createStore, normalizeUrl, publicSettings, readPublic, VERSION, DEFAULT_PORT, GUARD_HEADER };

if (require.main === module || inSea()) main();
