import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

/** Espande le variabili in stile Windows (%USERPROFILE%), senza distinguere maiuscole e minuscole. */
export function expandEnv(value, env = process.env) {
  if (typeof value !== 'string') return value;
  return value.replace(/%([^%]+)%/g, (match, key) => {
    const found = Object.keys(env).find((k) => k.toLowerCase() === key.toLowerCase());
    return found ? env[found] : match;
  });
}

const DEFAULT_POWER = {
  shutdown: ['shutdown', '/s', '/t', '5'],
  restart: ['shutdown', '/r', '/t', '5'],
  sleep: ['rundll32.exe', 'powrprof.dll,SetSuspendState', '0,1,0'],
};

// App che di base vanno fra i «motori» (si può cambiare con "kind" in config.json)
const ENGINES = new Set(['ollama', 'comfy']);

/** Valida la configurazione e la porta in forma pronta per l'uso (percorsi espansi e risolti). */
export function normalize(raw, env = process.env) {
  if (typeof raw.token !== 'string' || raw.token.length < 16) {
    throw new Error('token mancante o troppo corto in config.json (servono almeno 16 caratteri)');
  }
  const ids = new Set();
  const apps = (raw.apps || []).map((a) => {
    if (!a.id || !/^[a-z0-9-]+$/.test(a.id)) throw new Error(`app con id non valido: ${JSON.stringify(a.id)} (solo a-z, 0-9, -)`);
    if (ids.has(a.id)) throw new Error(`app duplicata: ${a.id}`);
    ids.add(a.id);
    if (!a.command) throw new Error(`app ${a.id}: manca "command"`);
    if (!a.health) throw new Error(`app ${a.id}: manca "health" (URL che risponde quando l'app è pronta)`);
    const cwd = expandEnv(a.cwd || '', env) || process.cwd();
    let command = expandEnv(a.command, env);
    // Un percorso relativo ("venv\Scripts\python.exe", "start.bat") è relativo alla cartella dell'app
    if (/[\\/]/.test(command) || /\.(bat|cmd)$/i.test(command)) {
      if (!path.isAbsolute(command)) command = path.resolve(cwd, command);
    }
    return {
      id: a.id,
      name: a.name || a.id,
      command,
      args: (a.args || []).map((x) => expandEnv(String(x), env)),
      cwd,
      env: Object.fromEntries(Object.entries(a.env || {}).map(([k, v]) => [k, expandEnv(String(v), env)])),
      health: a.health,
      port: a.port ?? null,
      openUrl: a.openUrl ?? null,
      requires: a.requires || [],
      processNames: a.processNames || [],
      stop: a.stop || null,
      autostart: !!a.autostart,
      startTimeoutSec: Number(a.startTimeoutSec || 120),
      // Gruppo nell'app: «engine» (Ollama, ComfyUI: i motori che usano la GPU) o «app» (ChatBz, LocalAI, Japonika…)
      kind: a.kind === 'engine' || a.kind === 'app' ? a.kind : (ENGINES.has(a.id) ? 'engine' : 'app'),
    };
  });
  for (const a of apps) {
    for (const dep of a.requires) if (!ids.has(dep)) throw new Error(`app ${a.id}: dipende da "${dep}" che non esiste`);
  }
  return {
    host: raw.host || '0.0.0.0',
    port: Number(raw.port || 7070),
    token: raw.token,
    ollamaUrl: raw.ollamaUrl || 'http://127.0.0.1:11434',
    comfyUrl: raw.comfyUrl || 'http://127.0.0.1:8188',
    apps,
    // Facoltativo: { url, token } del relay Wake-on-LAN, dato all'app dopo l'accesso (così gli altri utenti non lo devono inserire)
    relay: raw.relay?.url ? { url: String(raw.relay.url), token: String(raw.relay.token || '') } : null,
    power: { ...DEFAULT_POWER, ...(raw.power || {}) },
    // Comando che riporta l'immagine sul monitor del PC (di base boot/schermo-pc.ps1, lo imposta server.js)
    display: Array.isArray(raw.display) && raw.display.length ? raw.display.map(String) : null,
    // Terminale e Claude: solo per l'amministratore e solo da Tailscale o dal PC stesso (vedi http.js)
    terminal: { enabled: raw.terminal?.enabled !== false, cwd: expandEnv(raw.terminal?.cwd || '%USERPROFILE%', env), shell: Array.isArray(raw.terminal?.shell) ? raw.terminal.shell.map(String) : null },
    claude: {
      enabled: raw.claude?.enabled !== false,
      // app = l'app desktop Claude (attività pianificata appTask); code = Claude Code in un terminale
      mode: raw.claude?.mode === 'code' ? 'code' : 'app',
      appTask: String(raw.claude?.appTask || 'ApriClaude'),
      command: expandEnv(raw.claude?.command || 'claude', env),
      cwd: expandEnv(raw.claude?.cwd || 'C:\\AI', env),
      name: String(raw.claude?.name || 'PC di casa'),
      args: (raw.claude?.args || []).map(String),
      approvals: raw.claude?.approvals !== false,
      approvalTimeoutSec: Number(raw.claude?.approvalTimeoutSec || 600),
    },
    // Reti da cui si possono usare terminale, Claude e permessi: di base Tailscale (100.64.0.0/10) e il PC stesso
    // FPS dei giochi con PresentMon (vedi fps.js e boot/installa-presentmon.ps1); path vuoto = tools\PresentMon.exe
    fps: { enabled: raw.fps?.enabled !== false, presentmon: expandEnv(raw.fps?.presentmon || '', env) },
    trustedNets: Array.isArray(raw.trustedNets) ? raw.trustedNets.map(String) : ['100.64.0.0/10', 'fd7a:115c:a1e0::/48'],
  };
}

/**
 * Legge config.json; al primo avvio lo crea dall'esempio con un token casuale.
 * Restituisce { config, created }.
 */
export function loadConfig(file, examplePath) {
  let created = false;
  if (!fs.existsSync(file)) {
    const example = JSON.parse(fs.readFileSync(examplePath, 'utf8'));
    example.token = randomBytes(24).toString('base64url');
    fs.writeFileSync(file, JSON.stringify(example, null, 2) + '\n');
    created = true;
  }
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  return { config: normalize(raw), created };
}
