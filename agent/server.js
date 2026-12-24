import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './src/config.js';
import { AppManager } from './src/apps.js';
import { createSystem } from './src/system.js';
import { createServer } from './src/http.js';
import { GpuArbiter } from './src/gpu.js';
import { UserStore } from './src/users.js';
import { createModeControl } from './src/mode.js';
import { createDisplays } from './src/displays.js';
import { createGaming } from './src/gaming.js';
import { createFps } from './src/fps.js';
import { createSsh } from './src/ssh.js';
import { TerminalManager } from './src/terminal.js';
import { ApprovalQueue } from './src/approvals.js';
import { createClaude, createClaudeApp } from './src/claude.js';
import { createScreenWatch } from './src/screenwatch.js';
import { readBootConfig } from './src/sunshine.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const root = path.dirname(fileURLToPath(import.meta.url));
const configFile = process.env.AGENT_CONFIG ? path.resolve(process.env.AGENT_CONFIG) : path.join(root, 'config.json');

let config, created;
try {
  ({ config, created } = loadConfig(configFile, path.join(root, 'config.example.json')));
} catch (e) {
  console.error(`\n  ⚠ Configurazione non valida (${configFile}): ${e.message}\n`);
  process.exit(1);
}

// Utenti dell'app Android (users.json accanto a config.json)
let users;
try {
  users = new UserStore(path.join(path.dirname(configFile), 'users.json'));
} catch (e) {
  console.error(`\n  ⚠ ${e.message}\n`);
  process.exit(1);
}

// Schermo del PC: lo script sta in boot/ accanto all'agent
config.display ||= ['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, '..', 'boot', 'schermo-pc.ps1')];

const apps = new AppManager(config.apps);
const system = createSystem(config);
// Modalità scelta dal countdown all'accensione (boot/mode.txt): "server", "xbox" o null
const mode = createModeControl({ bootDir: path.join(root, '..', 'boot'), apps });
// Arbitro della GPU per LocalAI, Japonika e l'app Android: un lavoro alla volta, l'altro motore scaricato
const gpu = new GpuArbiter({
  unload: { ollama: () => system.unloadOllama(), comfy: () => system.freeComfy() },
  // VRAM libera per decidere se la voce può stare accanto a Gemma
  freeVramMiB: async () => { const g = (await system.gpu())?.[0]; return g?.memTotalMiB != null && g?.memUsedMiB != null ? g.memTotalMiB - g.memUsedMiB : null; },
  // VRAM dei modelli di Ollama (/api/ps): decide se Gemma resta accanto alla voce. Ollama spento → 0, niente da scaricare
  ollamaVramMiB: async () => { const m = await system.ollamaLoaded(); return m ? m.reduce((n, x) => n + x.sizeVramMiB, 0) : 0; },
  // Facoltativi in config.json: "gpu": { "ttsNeedMiB": 4608, "ttsReserveMiB": 5120, "vramUsableMiB": 15974, "voiceExclusive": ["localai"] }
  ...(config.gpu?.ttsNeedMiB ? { ttsNeedMiB: config.gpu.ttsNeedMiB } : {}),
  ...(config.gpu?.ttsReserveMiB ? { ttsReserveMiB: config.gpu.ttsReserveMiB } : {}),
  ...(config.gpu?.vramUsableMiB ? { vramUsableMiB: config.gpu.vramUsableMiB } : {}),
  ...(Array.isArray(config.gpu?.voiceExclusive) ? { voiceExclusive: config.gpu.voiceExclusive } : {}),
});
setInterval(() => gpu.sweep(), 5000).unref();
let lastGpuLog = null;
gpu.on('state', (s) => {
  const key = s.active && s.active.phase === 'granted' ? `${s.active.app}: ${s.active.label}` : null;
  if (key && key !== lastGpuLog) console.log(`  [gpu] ${key} (${s.owner || '-'}${s.queue.length ? `, ${s.queue.length} in coda` : ''})`);
  lastGpuLog = key;
});
const bootDir = path.join(root, '..', 'boot');
const displays = createDisplays({ bootDir });
// Schermi giusti da soli quando nessuno è su Moonlight: TV accesa → solo la TV, nessuno schermo → schermo virtuale
// ("schermoFisico": false in boot.json per non farlo)
const execFileP = promisify(execFile);
const virtualScreen = ['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(bootDir, 'schermo-virtuale.ps1')];
const screenWatch = createScreenWatch({
  displays,
  run: (kind) => (kind === 'physical'
    ? system.display()
    : execFileP(virtualScreen[0], virtualScreen.slice(1), { timeout: 90000, windowsHide: true })),
  enabled: () => process.platform === 'win32' && readBootConfig(bootDir).schermoFisico !== false,
});
setInterval(() => screenWatch.check(), 20000).unref();
// FPS dei giochi: PresentMon in tools\ (boot\installa-presentmon.ps1), acceso solo mentre si guarda il pannello gioco
const fps = config.fps.enabled ? createFps({ exe: config.fps.presentmon || null, toolsDir: path.join(root, '..', 'tools') }) : null;
const gaming = createGaming({ bootDir, fps, getMode: mode.get });
process.on('exit', () => fps?.close());
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(0));
const ssh = createSsh();
const terminals = config.terminal.enabled
  ? new TerminalManager({ cwd: config.terminal.cwd, ...(config.terminal.shell ? { shell: config.terminal.shell } : {}) })
  : null;
const approvals = new ApprovalQueue({ timeoutMs: config.claude.approvalTimeoutSec * 1000 });
const claude = !config.claude.enabled ? null
  : config.claude.mode === 'app' ? createClaudeApp({ config })
  : createClaude({ config, stateDir: path.dirname(configFile), approvals });
const server = createServer({ config, apps, system, gpu, users, getMode: mode.get, requestGame: mode.requestGame, displays, gaming, ssh, terminals, claude, approvals });

server.listen(config.port, config.host, () => {
  const ips = Object.values(os.networkInterfaces()).flat().filter((i) => i?.family === 'IPv4' && !i.internal).map((i) => i.address);
  console.log('\n  Remote app controller: agent pronto');
  for (const ip of ips) console.log(`  → http://${ip}:${config.port}`);
  console.log(`  App: ${config.apps.map((a) => a.name).join(', ')}`);
  if (users.needsSetup()) console.log('\n  Primo accesso: apri l\'app sul telefono e scegli la password di Andrea.');
  if (created) {
    console.log(`\n  Primo avvio: ho creato ${configFile}`);
    console.log(`  Token per l'app Android: ${config.token}`);
    console.log('  Controlla i percorsi delle app in config.json.\n');
  }
  for (const a of config.apps.filter((x) => x.autostart)) {
    apps.start(a.id).catch((e) => console.error(`  ⚠ avvio automatico di ${a.name}: ${e.message}`));
  }
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') console.error(`\n  ⚠ La porta ${config.port} è già in uso: l'agent è probabilmente già avviato.\n`);
  else console.error(e);
  process.exit(1);
});
