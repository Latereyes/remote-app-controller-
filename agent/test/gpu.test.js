import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GpuArbiter } from '../src/gpu.js';

function arbiter(opts = {}) {
  const unloads = [];
  const gpu = new GpuArbiter({
    unload: { ollama: async () => unloads.push('ollama'), comfy: async () => unloads.push('comfy') },
    log: () => {}, ...opts,
  });
  return { gpu, unloads };
}

const grant = async (gpu, id) => (await gpu.wait(id, 1000)).status;

test('un lavoro alla volta; chi cambia motore scarica l\'altro', async () => {
  const { gpu, unloads } = arbiter();
  const a = gpu.request({ who: 'ollama', app: 'localai', label: 'Risposta' });
  assert.equal(await grant(gpu, a), 'granted');
  assert.deepEqual(unloads, ['comfy']);   // all'avvio non si sa chi c'è: si libera ComfyUI

  const b = gpu.request({ who: 'comfy', app: 'localai', label: 'Immagine' });
  const waiting = await gpu.wait(b, 10);
  assert.equal(waiting.status, 'waiting');
  assert.equal(waiting.position, 1);
  assert.equal(waiting.active, undefined);   // chi aspetta non sa quale app usa la GPU né per cosa

  gpu.release(a);
  assert.equal(await grant(gpu, b), 'granted');
  assert.deepEqual(unloads, ['comfy', 'ollama']);
  assert.equal(gpu.owner, 'comfy');

  gpu.release(b);
  const c = gpu.request({ who: 'comfy', app: 'localai' });
  assert.equal(await grant(gpu, c), 'granted');
  assert.deepEqual(unloads, ['comfy', 'ollama']);   // ComfyUI è già caricato: niente scambio
  gpu.release(c);
  assert.equal(gpu.idle(), true);
});

test('la priorità alta passa davanti ai lavori in sottofondo', async () => {
  const { gpu } = arbiter();
  const first = gpu.request({ who: 'ollama', app: 'localai', label: 'in corso' });
  await grant(gpu, first);
  const low = gpu.request({ who: 'comfy', app: 'localai', label: 'post social', priority: 'low' });
  const high = gpu.request({ who: 'ollama', app: 'localai', label: 'chat', priority: 'high' });
  assert.deepEqual(gpu.state().queue.map((t) => t.label), ['chat', 'post social']);
  gpu.release(first);
  assert.equal(await grant(gpu, high), 'granted');
  assert.equal((await gpu.wait(low, 10)).status, 'waiting');
});

test('permesso non rinnovato e biglietti abbandonati scadono', async () => {
  let now = 1000;
  const { gpu } = arbiter({ now: () => now, leaseMs: 100, ticketMs: 50 });
  const a = gpu.request({ who: 'none', app: 'bloccata' });
  await grant(gpu, a);
  const gone = gpu.request({ who: 'none', app: 'chiusa' });
  const b = gpu.request({ who: 'none', app: 'viva' });
  now += 60;
  gpu.renew(a);
  await gpu.wait(b, 0);   // "viva" ricontrolla, "chiusa" no
  gpu.sweep();
  assert.equal(gpu.state().active.app, 'bloccata');
  assert.deepEqual(gpu.state().queue.map((t) => t.app), ['viva']);
  await assert.rejects(gpu.wait(gone, 0), /scaduto/);
  now += 101;
  gpu.sweep();
  assert.equal(await grant(gpu, b), 'granted');
  assert.throws(() => gpu.renew(a), /scaduto/);
});

test('rinuncia durante il passaggio: la GPU passa al successivo', async () => {
  let unblock;
  const gpu = new GpuArbiter({ unload: { ollama: () => new Promise((r) => { unblock = r; }), comfy: async () => {} }, log: () => {} });
  const a = gpu.request({ who: 'comfy', app: 'a' });
  const b = gpu.request({ who: 'none', app: 'b' });
  assert.equal(gpu.state().active.phase, 'switching');
  gpu.release(a);
  unblock();
  assert.equal(await grant(gpu, b), 'granted');
});

test('free aspetta il proprio turno e scarica tutto', async () => {
  const { gpu, unloads } = arbiter();
  const a = gpu.request({ who: 'ollama', app: 'localai' });
  await grant(gpu, a);
  const freeing = gpu.free();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(unloads, ['comfy']);
  gpu.release(a);
  await freeing;
  assert.deepEqual(unloads, ['comfy', 'ollama', 'comfy']);
  assert.equal(gpu.owner, null);
  assert.equal(gpu.idle(), true);
});

test('who non valido', () => {
  const { gpu } = arbiter();
  assert.throws(() => gpu.request({ who: 'stable-diffusion' }), /who/);
});

test('tts senza VRAM nota: si libera ComfyUI e anche Ollama; poi il tutor riprende Ollama', async () => {
  const { gpu, unloads } = arbiter();
  const a = gpu.request({ who: 'ollama', app: 'japonika', label: 'Tutor', priority: 'high' });
  assert.equal(await grant(gpu, a), 'granted');
  gpu.release(a);
  unloads.length = 0;

  const t = gpu.request({ who: 'tts', app: 'japonika', label: 'Audio storia', priority: 'low' });
  assert.equal(await grant(gpu, t), 'granted');
  assert.deepEqual(unloads, ['ollama']);   // ComfyUI era già vuoto (prima c'era Ollama)
  assert.equal(gpu.owner, 'tts');

  // il tutor chiede Ollama mentre il TTS lavora: aspetta che il pezzo di audio finisca (niente interruzioni)
  const b = gpu.request({ who: 'ollama', app: 'japonika', label: 'Tutor', priority: 'high' });
  assert.equal((await gpu.wait(b, 10)).status, 'waiting');
  gpu.release(t);
  assert.equal(await grant(gpu, b), 'granted');
  assert.equal(gpu.owner, 'ollama');
  gpu.release(b);
});

test('"who" sconosciuto: errore che elenca anche tts', () => {
  const { gpu } = arbiter();
  assert.throws(() => gpu.request({ who: 'whisper' }), /ollama, comfy, tts o none/);
});

test('motore della voce: spento, in uso da chi ha il permesso "tts", poi di nuovo spento', async () => {
  const { gpu } = arbiter();
  assert.equal(gpu.voiceEngine().state, 'stopped');
  assert.equal(gpu.voiceEngine().kind, 'engine');
  const o = gpu.request({ who: 'ollama', app: 'japonika', label: 'Tutor' });
  await grant(gpu, o);
  const t = gpu.request({ who: 'tts', app: 'japonika', label: 'Voce di Sara', priority: 'low' });
  assert.match(gpu.voiceEngine().detail, /japonika aspetta/);
  gpu.release(o);
  assert.equal(await grant(gpu, t), 'granted');
  assert.equal(gpu.voiceEngine().state, 'running');
  assert.equal(gpu.voiceEngine().detail, 'in uso da japonika · Voce di Sara');
  gpu.release(t);
  assert.equal(gpu.voiceEngine().state, 'stopped');
});

function withVoice(freeMiB) {
  const unloads = [];
  let free = freeMiB;
  const gpu = new GpuArbiter({
    unload: { ollama: async () => unloads.push('ollama'), comfy: async () => unloads.push('comfy') },
    unloadVoice: async (url) => unloads.push(`voce ${url}`),
    freeVramMiB: async () => free, log: () => {},
  });
  return { gpu, unloads, setFree: (n) => { free = n; } };
}
const turn = async (gpu, req) => { const id = gpu.request(req); assert.equal(await grant(gpu, id), 'granted'); gpu.release(id); };
const J = 'http://127.0.0.1:8765/api/voce/scarica';

test('voce e Gemma convivono se la VRAM basta: nessuno si ricarica fra tutor e audio', async () => {
  const { gpu, unloads } = withVoice(7000);
  await turn(gpu, { who: 'ollama', app: 'japonika', label: 'Tutor', priority: 'high' });
  unloads.length = 0;
  await turn(gpu, { who: 'tts', app: 'japonika', label: 'Audio', priority: 'low', unloadUrl: J });
  assert.deepEqual(unloads, []);          // Gemma resta: 7 GB liberi bastano, ComfyUI era già vuoto
  assert.equal(gpu.voice.app, 'japonika');
  assert.equal(gpu.voiceEngine().state, 'running');
  await turn(gpu, { who: 'ollama', app: 'japonika', label: 'Tutor', priority: 'high' });
  await turn(gpu, { who: 'tts', app: 'japonika', label: 'Audio', unloadUrl: J });
  assert.deepEqual(unloads, []);   // voce e Gemma restano tutte e due in memoria
  assert.equal(gpu.voice.app, 'japonika');
});

test('poca VRAM per la voce: si scarica Ollama come prima', async () => {
  const { gpu, unloads } = withVoice(3000);
  await turn(gpu, { who: 'ollama', app: 'localai' });
  unloads.length = 0;
  await turn(gpu, { who: 'tts', app: 'japonika', unloadUrl: J });
  assert.deepEqual(unloads, ['ollama']);
});

test('la voce in memoria si scarica per ComfyUI, per LocalAI e se parla un\'altra app', async () => {
  const { gpu, unloads } = withVoice(8000);
  await turn(gpu, { who: 'tts', app: 'japonika', unloadUrl: J });
  unloads.length = 0;
  await turn(gpu, { who: 'ollama', app: 'japonika' });
  assert.deepEqual(unloads, []);            // Gemma a 16k sta accanto alla voce
  await turn(gpu, { who: 'ollama', app: 'localai' });
  assert.deepEqual(unloads, [`voce ${J}`]);   // LocalAI (131k) vuole tutta la VRAM
  assert.equal(gpu.voice, null);

  await turn(gpu, { who: 'tts', app: 'japonika', unloadUrl: J });
  unloads.length = 0;
  await turn(gpu, { who: 'tts', app: 'altra', unloadUrl: 'http://localhost:8765/voce/scarica' });
  assert.deepEqual(unloads, [`voce ${J}`]);         // due modelli della voce no
  assert.equal(gpu.voice.app, 'altra');
  unloads.length = 0;
  await turn(gpu, { who: 'comfy', app: 'localai' });
  assert.deepEqual(unloads, ['voce http://localhost:8765/voce/scarica', 'ollama']);
  assert.equal(gpu.voiceEngine().state, 'stopped');
});

test('voce senza unloadUrl: l\'app la scarica da sola, niente da ricordare; unloadUrl solo locale', async () => {
  const { gpu } = withVoice(8000);
  await turn(gpu, { who: 'tts', app: 'japonika' });
  assert.equal(gpu.voice, null);
  assert.throws(() => gpu.request({ who: 'tts', unloadUrl: 'http://192.168.1.5/x' }), /indirizzo http del PC/);
  assert.throws(() => gpu.request({ who: 'ollama', unloadUrl: J }), /solo con who "tts"/);
  await turn(gpu, { who: 'tts', app: 'japonika', unloadUrl: J });
  gpu.voiceUnloaded('japonika');
  assert.equal(gpu.voice, null);
});

test('voce: Ollama resta se i suoi modelli + 5 GB stanno in 15,6 GB (Gemma 12B sì, Gemma 26B no)', async () => {
  const unloads = [];
  let ollama = 7680;   // Gemma 12B a 24k: 7,5 GB
  const gpu = new GpuArbiter({
    unload: { ollama: async () => unloads.push('ollama'), comfy: async () => unloads.push('comfy') },
    unloadVoice: async (url) => unloads.push(`voce ${url}`),
    freeVramMiB: async () => 500,          // con la regola di Ollama la VRAM libera non conta più
    ollamaVramMiB: async () => ollama, log: () => {},
  });
  await turn(gpu, { who: 'tts', app: 'japonika', unloadUrl: J });   // la voce di Japonika è in memoria
  await turn(gpu, { who: 'ollama', app: 'chatbz' });
  unloads.length = 0;
  await turn(gpu, { who: 'tts', app: 'chatbz', unloadUrl: 'http://127.0.0.1:3100/voce/scarica' });
  assert.deepEqual(unloads, [`voce ${J}`]);   // si libera la voce di Japonika, Gemma 12B resta

  await turn(gpu, { who: 'ollama', app: 'dreamz' });
  ollama = 14336;   // Gemma 26B / Qwen 27B: ~14 GB
  unloads.length = 0;
  await turn(gpu, { who: 'tts', app: 'dreamz', unloadUrl: 'http://127.0.0.1:3200/voce/scarica' });
  assert.deepEqual(unloads, ['voce http://127.0.0.1:3100/voce/scarica', 'ollama']);

  ollama = 0;   // Ollama spento: niente da scaricare
  await turn(gpu, { who: 'ollama', app: 'chatbz' });
  unloads.length = 0;
  await turn(gpu, { who: 'tts', app: 'dreamz', unloadUrl: 'http://127.0.0.1:3200/voce/scarica' });
  assert.deepEqual(unloads, []);
});
