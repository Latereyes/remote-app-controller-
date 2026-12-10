import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';

/** Priorità delle richieste: più basso = prima. Si accettano anche i nomi. */
export const PRIORITY = { high: 0, normal: 1, low: 2 };
const parsePriority = (p) => (typeof p === 'number' ? Math.max(0, Math.min(2, Math.round(p))) : PRIORITY[p] ?? PRIORITY.normal);
// 'tts': sintesi vocale (Japonika e Dreamz, es. Qwen3-TTS ~4 GB). Convive con Gemma se la VRAM basta: vedi #prepare.
const WHO = new Set(['ollama', 'comfy', 'tts', 'none']);
/** Solo indirizzi del PC stesso: l'agent ci manda un POST per far scaricare la voce. */
const LOCAL_URL = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\//;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/**
 * Arbitro della GPU condivisa da tutte le app del PC (ChatBz, LocalAI, ...).
 * Ollama e ComfyUI non stanno insieme nei 16 GB: un solo lavoro alla volta ha la GPU (il "permesso"),
 * e quando cambia chi la usa l'altro viene scaricato. Il passaggio è pigro, come negli arbitri delle app:
 * ComfyUI resta carico finché non serve di nuovo Ollama, e viceversa.
 *
 * Le app chiedono un biglietto, aspettano il proprio turno (prima la priorità, poi l'ordine di arrivo),
 * rinnovano il permesso mentre lavorano e lo restituiscono alla fine. Un'app che si blocca o si chiude
 * perde il permesso dopo `leaseMs` senza rinnovi; un biglietto che nessuno ricontrolla scade dopo `ticketMs`.
 */
export class GpuArbiter extends EventEmitter {
  owner = null;       // 'ollama' | 'comfy' | 'tts' | null (sconosciuto)
  active = null;      // biglietto che ha la GPU
  voice = null;       // { app, unloadUrl }: app che tiene il modello della voce in memoria fra un permesso e l'altro
  #queue = [];
  #seq = 0;
  #pumping = false;
  #unload;
  #opts;

  /**
   * `freeVramMiB`: VRAM libera adesso (nvidia-smi), null se non si sa. `ttsNeedMiB`: quanta ne serve alla voce
   * (Qwen3-TTS 1.7B: ~3,5 GB di pesi, ~4,5 mentre genera). `voiceExclusive`: app che usano Ollama con un contesto
   * enorme (LocalAI a 131k = 10,4 GB, misurato): quando arrivano, la voce si scarica.
   * `ollamaVramMiB`: VRAM occupata dai modelli di Ollama (somma di size_vram di /api/ps), null se non si sa.
   * Se si sa, decide lei: Ollama resta solo se i suoi modelli + `ttsReserveMiB` stanno in `vramUsableMiB`
   * (Gemma 12B a 24k, 7,5 GB, resta; Gemma 26B o Qwen 27B, ~14 GB, si scaricano). Altrimenti si guarda `freeVramMiB`.
   */
  constructor({ unload, leaseMs = 60000, ticketMs = 45000, now = Date.now, log = console.log,
    freeVramMiB = async () => null, ttsNeedMiB = 4608, voiceExclusive = ['localai'],
    ollamaVramMiB = async () => null, ttsReserveMiB = 5120, vramUsableMiB = 15974,
    unloadVoice = async (url) => { const r = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(30000) }); if (!r.ok) throw new Error(`HTTP ${r.status}`); } } = {}) {
    super();
    this.#unload = unload;
    this.#opts = { leaseMs, ticketMs, now, log, freeVramMiB, ttsNeedMiB, voiceExclusive, unloadVoice, ollamaVramMiB, ttsReserveMiB, vramUsableMiB };
  }

  #view(t) {
    if (!t) return null;
    return { id: t.id, app: t.app, who: t.who, label: t.label, priority: t.priority, phase: t.phase, since: t.grantedAt || t.createdAt };
  }

  state() {
    return { owner: this.owner, voice: this.voice ? { app: this.voice.app } : null, active: this.#view(this.active), queue: this.#queue.map((t) => this.#view(t)) };
  }

  /**
   * Il motore della voce come scheda fra i motori AI dell'app Android. Non è un programma da avviare:
   * il modello TTS lo caricano Japonika o Dreamz quando hanno il permesso "tts" e, se hanno dato un unloadUrl,
   * lo tengono in memoria finché l'agent non chiede di scaricarlo.
   */
  voiceEngine() {
    const a = this.active?.who === 'tts' ? this.active : null;
    const waiting = this.#queue.filter((t) => t.who === 'tts');
    let state = 'stopped';
    let detail = 'non in memoria: la caricano Japonika o Dreamz quando serve';
    if (a?.phase === 'granted') { state = 'running'; detail = `in uso da ${a.app}${a.label ? ` · ${a.label}` : ''}`; }
    else if (a) { state = 'starting'; detail = `si libera la GPU per ${a.app}`; }
    else if (this.voice) { state = 'running'; detail = `in memoria (${this.voice.app}), pronta`; }
    else if (waiting.length) detail = `${waiting[0].app} aspetta la GPU`;
    return {
      id: 'voce', name: 'Voce (TTS)', kind: 'engine', virtual: true, state, detail,
      managed: false, pid: null, port: null, openUrl: null, requires: [], startedAt: null, exitCode: null, lastError: null,
    };
  }

  /** La GPU è libera e nessuno aspetta (le app la usano per i lavori in sottofondo). */
  idle() { return !this.active && !this.#queue.length; }

  #emit() { this.emit('state', this.state()); }

  /** Nuovo biglietto in coda. */
  request({ who = 'none', app = 'sconosciuta', label = '', priority, unloadUrl } = {}) {
    if (!WHO.has(who)) throw new HttpError(400, `"who" deve essere ollama, comfy, tts o none (non ${JSON.stringify(who)})`);
    if (unloadUrl != null && (who !== 'tts' || !LOCAL_URL.test(String(unloadUrl)))) {
      throw new HttpError(400, '"unloadUrl" vale solo con who "tts" e deve essere un indirizzo http del PC stesso (127.0.0.1 o localhost)');
    }
    const now = this.#opts.now();
    const t = {
      id: randomBytes(9).toString('base64url'),
      who, app: String(app).slice(0, 40), label: String(label).slice(0, 120), unloadUrl: unloadUrl ? String(unloadUrl) : null,
      priority: parsePriority(priority), seq: ++this.#seq,
      createdAt: now, seenAt: now, grantedAt: null, expiresAt: null, phase: 'waiting', waiters: new Set(),
    };
    this.#queue.push(t);
    this.#queue.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
    this.#emit();
    this.#pump();
    return t.id;
  }

  #find(id) {
    if (this.active?.id === id) return this.active;
    const t = this.#queue.find((x) => x.id === id);
    if (!t) throw new HttpError(404, 'biglietto sconosciuto o scaduto');
    return t;
  }

  /**
   * Risposta per l'app: permesso concesso oppure posizione in coda.
   * Chi aspetta non sa chi sta usando la GPU né per cosa: le app mostrano solo "GPU occupata, attendere...".
   */
  #status(t) {
    if (t.phase === 'granted') return { status: 'granted', lease: t.id, owner: this.owner, expiresInMs: t.expiresAt - this.#opts.now() };
    return { status: 'waiting', ticket: t.id, position: t === this.active ? 0 : this.#queue.indexOf(t) + 1 };
  }

  /** Attende fino a `ms` che il biglietto ottenga la GPU (attesa lunga: l'app richiama finché non tocca a lei). */
  async wait(id, ms = 20000) {
    const t = this.#find(id);
    t.seenAt = this.#opts.now();
    if (t.phase !== 'granted') {
      await new Promise((resolve) => {
        const timer = setTimeout(done, Math.max(0, ms));
        function done() { clearTimeout(timer); t.waiters.delete(done); resolve(); }
        t.waiters.add(done);
      });
      t.seenAt = this.#opts.now();
    }
    return this.#status(t);
  }

  renew(id) {
    const t = this.#find(id);
    if (t.phase !== 'granted') throw new HttpError(409, 'il biglietto non ha ancora la GPU');
    t.expiresAt = this.#opts.now() + this.#opts.leaseMs;
    return { ok: true, expiresInMs: this.#opts.leaseMs };
  }

  /** Restituisce la GPU (o rinuncia al biglietto in coda). */
  release(id) {
    if (this.active?.id === id) {
      this.#finish(this.active);
    } else {
      const i = this.#queue.findIndex((x) => x.id === id);
      if (i < 0) return { ok: false };
      const [t] = this.#queue.splice(i, 1);
      for (const w of t.waiters) w();
      this.#emit();
    }
    return { ok: true };
  }

  #finish(t) {
    if (this.active !== t) return;
    this.active = null;
    // Chi ha dato un unloadUrl tiene il modello in memoria: l'agent glielo farà scaricare quando serve la VRAM
    if (t.who === 'tts' && t.phase === 'granted') this.voice = t.unloadUrl ? { app: t.app, unloadUrl: t.unloadUrl } : null;
    for (const w of t.waiters) w();
    this.#emit();
    this.#pump();
  }

  /** Scade i permessi non rinnovati e i biglietti abbandonati (da chiamare periodicamente). */
  sweep() {
    const now = this.#opts.now();
    const a = this.active;
    if (a?.phase === 'granted' && a.expiresAt < now) {
      this.#opts.log(`[gpu] ${a.app} non ha rinnovato il permesso ("${a.label}"): GPU ripresa`);
      this.#finish(a);
    }
    const stale = this.#queue.filter((t) => now - t.seenAt > this.#opts.ticketMs);
    if (stale.length) {
      this.#queue = this.#queue.filter((t) => !stale.includes(t));
      this.#emit();
      this.#pump();
    }
  }

  async #pump() {
    if (this.#pumping || this.active || !this.#queue.length) return;
    this.#pumping = true;
    try {
      const t = this.#queue.shift();
      this.active = t;
      await this.#prepare(t);
      if (this.active === t) {   // nel frattempo l'app potrebbe aver rinunciato
        t.phase = 'granted';
        t.grantedAt = this.#opts.now();
        t.expiresAt = t.grantedAt + this.#opts.leaseMs;
        this.#emit();
        for (const w of t.waiters) w();
      }
    } finally {
      this.#pumping = false;
    }
    if (!this.active) this.#pump();
  }

  /**
   * Libera la VRAM per il biglietto `t`. ComfyUI e Ollama non stanno insieme; la voce invece convive con Gemma
   * (16-24k di contesto: ~8 GB + ~4,5) e si scarica solo per ComfyUI, per le app in `voiceExclusive`
   * o se a parlare è un'altra app. Se manca VRAM per la voce, si scarica Ollama come prima.
   */
  async #prepare(t) {
    const steps = [];
    const voice = this.voice;
    const evict = voice && (t.who === 'comfy' || (t.who === 'ollama' && this.#opts.voiceExclusive.includes(t.app))
      || (t.who === 'tts' && voice.app !== t.app));
    if (evict) steps.push(['voce', () => this.#evictVoice()]);
    if (t.who !== 'none' && t.who !== this.owner) {
      if (t.who === 'comfy') steps.push(['ollama', () => this.#unload.ollama()]);
      // Dopo Ollama o la voce ComfyUI è già vuoto: lo si svuota solo se c'era lui (o non si sa)
      if ((t.who === 'ollama' || t.who === 'tts') && !['ollama', 'tts'].includes(this.owner)) steps.push(['comfy', () => this.#unload.comfy()]);
    }
    if (t.who === 'tts' && !(voice && voice.app === t.app) && this.owner !== 'comfy') {
      steps.push(['spazio per la voce', async () => {
        const o = await this.#opts.ollamaVramMiB().catch(() => null);
        if (o != null) {
          // Conta solo Ollama: la voce di un'altra app e ComfyUI si liberano comunque (passi qui sopra)
          if (o + this.#opts.ttsReserveMiB > this.#opts.vramUsableMiB) {
            this.#opts.log(`[gpu] Ollama occupa ${o} MiB, con la voce non ci sta: lo scarico`);
            await this.#unload.ollama();
          }
          return;
        }
        const free = await this.#opts.freeVramMiB().catch(() => null);
        if (free == null || free < this.#opts.ttsNeedMiB) {
          this.#opts.log(`[gpu] VRAM libera ${free ?? '?'} MiB: per la voce scarico Ollama`);
          await this.#unload.ollama();
        }
      }]);
    }
    if (steps.length) {
      t.phase = 'switching';
      this.#emit();
      for (const [what, fn] of steps) {
        try { await fn(); } catch (e) { this.#opts.log(`[gpu] passaggio a ${t.who} (${what}): ${e.message}`); }
      }
    }
    if (t.who !== 'none') this.owner = t.who;
  }

  /** Chiede all'app che tiene la voce in memoria di scaricarla. */
  async #evictVoice() {
    const v = this.voice;
    if (!v) return;
    this.voice = null;
    this.#opts.log(`[gpu] chiedo a ${v.app} di scaricare la voce`);
    await this.#opts.unloadVoice(v.unloadUrl);
  }

  /** L'app ha scaricato la voce da sola (dopo un po' che non la usava). */
  voiceUnloaded(app) {
    if (this.voice && (!app || this.voice.app === app)) { this.voice = null; this.#emit(); }
    return { ok: true };
  }

  /** Libera tutta la VRAM al proprio turno (pulsante dell'app Android). */
  async free({ priority = 'high' } = {}) {
    const id = this.request({ who: 'none', app: 'agent', label: 'Libera VRAM', priority });
    try {
      while ((await this.wait(id, 20000)).status !== 'granted');
      const result = {};
      result.ollama = await this.#unload.ollama().catch((e) => ({ error: e.message }));
      result.comfy = await this.#unload.comfy().catch((e) => ({ error: e.message }));
      if (this.voice) result.voice = await this.#evictVoice().then(() => true, (e) => ({ error: e.message }));
      this.owner = null;
      return result;
    } finally {
      this.release(id);
    }
  }
}
