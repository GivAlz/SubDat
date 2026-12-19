/**
 * In-browser ASR engine: a WebSocket-shaped stand-in for the native server, speaking the
 * same JSON protocol (README "WebSocket / HTTP protocol"), so offscreen.js only swaps
 * `new WebSocket(url)` for `new BrowserEngine()`.
 *
 * Model: onnx-community/cohere-transcribe-2.0-nano-ONNX (Cohere Transcribe 2.0 Nano, Apache-2.0),
 * run by transformers.js 4.3.2 (vendor/transformers) on WebGPU (q4f16, ~375 MB download;
 * q4 if the GPU lacks shader-f16) or WASM (q4, ~545 MB). Auto-detects the language unless one
 * is set; word timestamps come from the model's alignment heads (spread by character length
 * only if alignment fails).
 * ponytail: `cohere_asr_v2` is not in any transformers.js release yet; vendor/transformers.js
 * carries a port of PR huggingface/transformers.js#1995 (RTSUBS PATCH markers, see
 * vendor/README.md). Drop the patch by re-vendoring once a release ships it.
 *
 * Pipeline (simpler than native, no fast tail tier): adaptive energy VAD -> one utterance
 * buffer -> commit on a pause or at the max window, cut at the quietest point -> one
 * transcription per commit, serialized -> one isFinal subtitle.
 */

export const SAMPLE_RATE = 16000;
export const MODEL_ID = 'onnx-community/cohere-transcribe-2.0-nano-ONNX';
export const MAX_CHUNK_SEC = 28; // the model takes ~35 s per pass
const FRAME_SAMPLES = 1600; // 100 ms VAD frame
const RMS_HISTORY = 50; // ~5 s of frames
const STUDIO_PAUSE_MS = 2000;
const MODEL_BYTES = { q4f16: 376_000_000, q4: 547_000_000 }; // onnx + tokenizers
const LANGUAGES = new Set(['en', 'fr', 'de', 'es', 'it', 'pt', 'nl', 'pl', 'el', 'ar', 'ja', 'zh', 'vi', 'ko']);
const MODES = new Set(['verbatim', 'clean']); // config `mode` -> transcript_mode

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const round = (v, digits) => Math.round(v * 10 ** digits) / 10 ** digits;

/** Index in samples[0..len) of the quietest 100 ms within the last 2.5 s (never in the first second). */
export function findQuietestSplit(samples, len) {
  const win = SAMPLE_RATE / 10;
  const start = Math.max(SAMPLE_RATE, len - Math.min(len / 2, 2.5 * SAMPLE_RATE)) | 0;
  const end = Math.max(start, len - win);
  let best = end;
  let bestEnergy = Infinity;
  for (let pos = start; pos <= end; pos += win / 2) {
    let energy = 0;
    for (let i = pos; i < pos + win; i += 1) energy += samples[i] * samples[i];
    if (energy < bestEnergy) {
      bestEnergy = energy;
      best = pos + win / 2;
    }
  }
  return best;
}

/**
 * Pure VAD/chunking state machine. Every method returns the commits it produced:
 * `{ id, samples, startSec, rate, audioSec }`, startSec in media time.
 */
export class Segmenter {
  constructor(config = {}) {
    this.config = { silenceCommitMs: 650, silenceThreshold: 0.008, maxWindowSec: 22, studioMode: false, studioChunkSec: 10 };
    this.nextId = 1;
    this.buf = new Float32Array(SAMPLE_RATE * 32);
    this.reset();
    this.configure(config);
  }

  configure(c = {}) {
    const cfg = this.config;
    const num = (v) => (v === null || v === undefined || v === '' ? NaN : Number(v));
    if (Number.isFinite(num(c.silenceCommitMs))) cfg.silenceCommitMs = clamp(num(c.silenceCommitMs), 250, 4000);
    if (Number.isFinite(num(c.silenceThreshold))) cfg.silenceThreshold = clamp(num(c.silenceThreshold), 0.001, 0.1);
    if (Number.isFinite(num(c.maxWindowSec))) cfg.maxWindowSec = clamp(num(c.maxWindowSec), 8, MAX_CHUNK_SEC);
    if (Number.isFinite(num(c.studioChunkSec))) cfg.studioChunkSec = clamp(num(c.studioChunkSec), 5, MAX_CHUNK_SEC);
    if (c.studioMode !== undefined) cfg.studioMode = Boolean(c.studioMode);
  }

  reset() {
    this.total = 0; // samples received, the session timeline
    this.windowStart = 0; // timeline sample of buf[0]
    this.len = 0;
    this.pending = new Float32Array(0); // partial VAD frame
    this.baseTime = null; // media time anchor
    this.baseSample = 0;
    this.rate = 1;
    this.paused = false;
    this.muted = false;
    this.playheadSec = null;
    this.resetVad();
    this.clearWindow();
  }

  resetVad() {
    this.rmsHistory = [];
    this.noiseFloor = null;
    this.speechFrames = 0;
  }

  clearWindow() {
    this.len = 0;
    this.trailingSilent = 0;
    this.speechFrames = 0;
  }

  timeAt(sample) {
    if (this.baseTime === null) return sample / SAMPLE_RATE;
    return Math.max(0, this.baseTime + ((sample - this.baseSample) / SAMPLE_RATE) * this.rate);
  }

  anchor(t) {
    this.baseTime = Math.max(0, t);
    this.baseSample = this.total;
  }

  /** @param {Int16Array|Float32Array} pcm 16 kHz mono */
  push(pcm) {
    const floats = pcm instanceof Float32Array ? pcm : Float32Array.from(pcm, (s) => s / 32768);
    let data = floats;
    if (this.pending.length) {
      data = new Float32Array(this.pending.length + floats.length);
      data.set(this.pending);
      data.set(floats, this.pending.length);
    }
    const jobs = [];
    let off = 0;
    for (; off + FRAME_SAMPLES <= data.length; off += FRAME_SAMPLES) {
      jobs.push(...this.ingestFrame(data.subarray(off, off + FRAME_SAMPLES)));
    }
    this.pending = data.slice(off);
    return jobs;
  }

  threshold(rms) {
    const h = this.rmsHistory;
    h.push(rms);
    if (h.length > RMS_HISTORY) h.shift();
    if (h.length < 8) return this.config.silenceThreshold;
    const p20 = [...h].sort((a, b) => a - b)[Math.floor((h.length - 1) * 0.2)];
    // Fall fast when music fades (catch quiet dialogue), rise slowly when it swells.
    if (this.noiseFloor === null) this.noiseFloor = p20;
    else this.noiseFloor += (p20 < this.noiseFloor ? 0.35 : 0.15) * (p20 - this.noiseFloor);
    return Math.max(this.config.silenceThreshold, Math.min(0.06, this.noiseFloor * 2.2 + 0.003));
  }

  ingestFrame(frame) {
    const frameStart = this.total;
    this.total += frame.length;
    if (this.muted || this.paused) {
      this.clearWindow();
      return [];
    }
    let sumSq = 0;
    for (let i = 0; i < frame.length; i += 1) sumSq += frame[i] * frame[i];
    const rms = Math.sqrt(sumSq / frame.length);
    const thr = this.threshold(rms);
    const silent = rms < thr;

    if (this.len === 0 && silent) {
      this.speechFrames = 0;
      return []; // drop leading silence
    }
    if (this.len === 0) this.windowStart = frameStart;
    this.append(frame);

    if (silent) {
      this.speechFrames = 0;
      this.trailingSilent += frame.length;
    } else {
      this.speechFrames += 1;
      // A lone music transient must not block a pause commit.
      if (this.trailingSilent === 0 || rms >= thr * 1.25 || this.speechFrames >= 2) this.trailingSilent = 0;
    }

    const studio = this.config.studioMode;
    const pauseMs = studio ? STUDIO_PAUSE_MS : this.config.silenceCommitMs;
    const minSamples = SAMPLE_RATE * (studio ? 0.4 : 0.3);
    if (this.trailingSilent >= (pauseMs * SAMPLE_RATE) / 1000 && this.len >= minSamples) {
      return this.commit(true);
    }
    if (this.len >= this.targetSec() * SAMPLE_RATE) return this.cut();
    return [];
  }

  /**
   * Live: maxWindowSec. Studio: studioChunkSec, or in buffer mode (playhead known) as far as
   * the streamed audio runs ahead of playback minus 3 s, clamped 8-28 s, like native.
   */
  targetSec() {
    if (!this.config.studioMode) return this.config.maxWindowSec;
    if (this.playheadSec === null) return this.config.studioChunkSec;
    return clamp(this.timeAt(this.total) - this.playheadSec - 3, 8, MAX_CHUNK_SEC);
  }

  append(frame) {
    if (this.len + frame.length > this.buf.length) {
      const grown = new Float32Array(this.buf.length * 2);
      grown.set(this.buf.subarray(0, this.len));
      this.buf = grown;
    }
    this.buf.set(frame, this.len);
    this.len += frame.length;
  }

  job(samples) {
    return {
      id: this.nextId++,
      samples,
      startSec: this.timeAt(this.windowStart),
      rate: this.baseTime === null ? 1 : this.rate,
      audioSec: samples.length / SAMPLE_RATE
    };
  }

  /** Commit the whole window, keeping ~170 ms of trailing silence when trimming. */
  commit(trimTrailingSilence) {
    let end = this.len;
    if (trimTrailingSilence) {
      end = Math.min(this.len, Math.max(SAMPLE_RATE * 0.3, this.len - Math.max(0, this.trailingSilent - SAMPLE_RATE / 6)));
    }
    const job = this.job(this.buf.slice(0, end));
    this.clearWindow();
    return [job];
  }

  /** Continuous speech hit the window limit: commit up to the quietest point, keep the rest. */
  cut() {
    const split = findQuietestSplit(this.buf, this.len);
    const job = this.job(this.buf.slice(0, split));
    this.buf.copyWithin(0, split, this.len);
    this.len -= split;
    this.windowStart += split;
    this.trailingSilent = Math.min(this.trailingSilent, this.len);
    return [job];
  }

  /** keepTail (buffer mode, the player paused appending): commit up to the quietest point of
   * the last 2.5 s and keep the rest, so the next contiguous top-up continues it. */
  flush(keepTail = false) {
    if (keepTail) return !this.muted && this.len >= SAMPLE_RATE * 4 ? this.cut() : [];
    if (!this.muted && this.len >= SAMPLE_RATE / 4) return this.commit(false);
    this.clearWindow();
    return [];
  }

  seek(t) {
    this.clearWindow();
    this.resetVad();
    if (Number.isFinite(t)) this.anchor(t);
  }

  setMuted(muted) {
    if (muted && !this.muted) this.clearWindow();
    this.muted = muted;
  }

  /** Same anchoring rules as the native server's mediaSync handler. */
  mediaSync(msg) {
    const playhead = Number(msg.playheadSec);
    if (msg.playheadSec !== undefined && Number.isFinite(playhead)) {
      this.playheadSec = playhead; // buffer mode: playback position only, no timeline change
      // The chunk target shrinks as playback nears the received audio, but between the
      // player's top-ups no audio arrives to re-check it: check on each playhead (~1 Hz).
      return this.config.studioMode && !this.muted && this.len >= this.targetSec() * SAMPLE_RATE ? this.cut() : [];
    }
    const t = msg.currentTime === undefined ? NaN : Number(msg.currentTime);
    const paused = typeof msg.paused === 'boolean' ? msg.paused : this.paused;
    const rawRate = Number(msg.playbackRate);
    const rate = Number.isFinite(rawRate) && rawRate > 0 ? clamp(rawRate, 0.25, 4) : this.rate;
    let jobs = [];
    if (paused) {
      if (this.baseTime === null && Number.isFinite(t)) this.anchor(t);
      if (!this.paused) {
        if (!this.muted && this.len >= SAMPLE_RATE * 0.3) jobs = this.commit(true);
        else this.clearWindow();
        this.paused = true;
      }
      this.rate = rate;
      if (Number.isFinite(t)) this.anchor(t);
    } else {
      const wasPaused = this.paused;
      this.paused = false;
      const reanchor = Number.isFinite(t) && (
        this.baseTime === null || wasPaused || Math.abs(rate - this.rate) > 0.01 ||
        Math.abs(this.timeAt(this.total) - t) > 0.6
      );
      this.rate = rate;
      if (reanchor) this.anchor(t);
    }
    return jobs;
  }
}

/** Words with chunk-relative times, spread over [0, durationSec] by character length. */
export function spreadWords(text, durationSec) {
  const tokens = text.split(/\s+/).filter(Boolean);
  const chars = tokens.reduce((n, w) => n + w.length, 0) || 1;
  let t = 0;
  return tokens.map((w) => {
    const start = t;
    t += (w.length / chars) * durationSec;
    return { text: w, start, end: t };
  });
}

// ---- model (loaded once per offscreen document) ----

let devicePromise = null;
let modelPromise = null;
let downloadGen = 0;
let activeDownloadAbort = null;
const nativeFetch = globalThis.fetch ? globalThis.fetch.bind(globalThis) : null;

export async function clearModelCaches() {
  if (typeof caches === 'undefined') return;
  try {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((k) => k.includes('transformers'))
        .map((k) => caches.delete(k).catch(() => false))
    );
  } catch {
    // Ignore Cache API errors
  }
}

function abortableFetch(input, init) {
  const signal = activeDownloadAbort?.signal;
  if (!signal) return nativeFetch(input, init);
  if (signal.aborted) {
    return Promise.reject(signal.reason || new DOMException('Download cancelled', 'AbortError'));
  }
  const merged = init?.signal && typeof AbortSignal.any === 'function'
    ? AbortSignal.any([init.signal, signal])
    : signal;
  return nativeFetch(input, { ...init, signal: merged });
}

function pickDevice() {
  devicePromise ??= (async () => {
    const adapter = await globalThis.navigator?.gpu?.requestAdapter?.().catch(() => null);
    if (!adapter) return { device: 'wasm', dtype: 'q4' };
    return { device: 'webgpu', dtype: adapter.features?.has('shader-f16') ? 'q4f16' : 'q4' };
  })();
  return devicePromise;
}

/** Loads (downloading on first use) the pipeline. onProgress gets transformers.js progress events. */
export function loadModel(onProgress = null) {
  modelPromise ??= (async () => {
    const { device, dtype } = await pickDevice();
    const tf = await import('../vendor/transformers/transformers.js');
    tf.env.allowLocalModels = false;
    // CSP forbids importing the blob: URL the wasm cache would create; load from the extension.
    tf.env.useWasmCache = false;
    if (nativeFetch) tf.env.fetch = abortableFetch;
    tf.env.backends.onnx.wasm.wasmPaths = {
      mjs: new URL('../vendor/ort/ort-wasm-simd-threaded.asyncify.mjs', import.meta.url).href,
      wasm: new URL('../vendor/ort/ort-wasm-simd-threaded.asyncify.wasm', import.meta.url).href
    };
    const asr = await tf.pipeline('automatic-speech-recognition', MODEL_ID, {
      device,
      dtype,
      progress_callback: (p) => onProgress?.(p)
    });
    console.info(`[subdat] browser ASR ready: ${MODEL_ID} (${dtype}) on ${device}`);
    return { asr, device, dtype };
  })().catch((err) => {
    modelPromise = null;
    throw err;
  });
  return modelPromise;
}

/** Downloads and loads the model, reporting `browserModel` storage objects to `report`. */
export async function downloadModel(report) {
  const gen = ++downloadGen;
  if (activeDownloadAbort) {
    try {
      activeDownloadAbort.abort(new DOMException('Superseded download', 'AbortError'));
    } catch {
      // Ignore abort errors
    }
  }
  const abort = new AbortController();
  activeDownloadAbort = abort;
  const emit = (payload) => {
    if (gen !== downloadGen || abort.signal.aborted) return;
    report(payload);
  };

  const { dtype } = await pickDevice();
  if (gen !== downloadGen || abort.signal.aborted) return;

  const base = {
    modelId: MODEL_ID,
    sizeLabel: `${Math.round(MODEL_BYTES[dtype] / 1e6)} MB`,
    totalBytes: MODEL_BYTES[dtype],
    error: ''
  };
  let lastAt = 0;
  emit({ ...base, state: 'downloading', progress: 0, loadedBytes: 0 });
  try {
    await loadModel((p) => {
      if (gen !== downloadGen || abort.signal.aborted) return;
      if (p.status !== 'progress_total' || Date.now() - lastAt < 500) return;
      lastAt = Date.now();
      // The library's total only counts files that already started; never let it shrink below the known size.
      const totalBytes = Math.max(base.totalBytes, p.total || 0);
      emit({ ...base, state: 'downloading', totalBytes, loadedBytes: p.loaded, progress: Math.min(1, p.loaded / totalBytes) });
    });
    emit({ ...base, state: 'ready', progress: 1, loadedBytes: base.totalBytes });
  } catch (err) {
    if (gen !== downloadGen || abort.signal.aborted) return;
    emit({ ...base, state: 'error', progress: 0, loadedBytes: 0, error: err?.message || String(err) });
  } finally {
    if (activeDownloadAbort === abort) {
      activeDownloadAbort = null;
    }
  }
}

/** Cancels any in-progress download, disposes any loaded pipeline, and deletes all cached model files. */
export async function deleteModel() {
  downloadGen += 1;
  if (activeDownloadAbort) {
    try {
      activeDownloadAbort.abort(new DOMException('Download cancelled', 'AbortError'));
    } catch {
      // Ignore abort errors
    }
    activeDownloadAbort = null;
  }
  const pending = modelPromise;
  modelPromise = null;
  if (pending) {
    // Dispose asynchronously if it still resolves; never block cache cleanup on an in-flight pipeline.
    pending.then((loaded) => loaded?.asr?.dispose?.()).catch(() => {});
  }
  await clearModelCaches();
}

async function transcribeWithModel(samples, { language, mode }) {
  const { asr } = await loadModel();
  const out = await asr(samples, {
    max_new_tokens: 1024,
    return_timestamps: 'word',
    ...(language ? { language } : {}),
    ...(mode ? { transcript_mode: mode } : {})
  });
  // Partial alignment would leave words out of the subtitle: fall back to spreading.
  const words = out?.unaligned_words?.length
    ? undefined
    : (out?.chunks || []).map((c) => ({ text: c.text, start: c.timestamp[0], end: c.timestamp[1] }));
  return { text: out?.text || '', words };
}

// ---- WebSocket-shaped engine ----

export class BrowserEngine {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  /**
   * @param {{ transcribe?: (samples: Float32Array, opts: {language: string|null, mode: string|null}) =>
   *   Promise<{text: string, words?: {text: string, start: number, end: number}[]}>, device?: string }} [opts]
   *   transcribe: injected for tests; words times are chunk-relative seconds.
   */
  constructor({ transcribe = null, device = null } = {}) {
    this.readyState = BrowserEngine.CONNECTING;
    this.binaryType = 'arraybuffer';
    this.onopen = this.onmessage = this.onerror = this.onclose = null;
    this.lastError = '';
    this.segmenter = new Segmenter();
    this.language = null;
    this.mode = null;
    this.queue = [];
    this.pumping = null;
    this.transcribe = transcribe || transcribeWithModel;
    this.open(transcribe ? Promise.resolve({ device: device || 'wasm' }) : loadModel());
  }

  /** Bytes of committed audio waiting for inference: offscreen.js throttles/drops on it. */
  get bufferedAmount() {
    return this.queue.reduce((n, job) => n + job.samples.length * 2, 0);
  }

  async open(loading) {
    try {
      const { device } = await loading;
      if (this.readyState !== BrowserEngine.CONNECTING) return;
      console.info(`[subdat] browser engine using ${device}`);
      this.readyState = BrowserEngine.OPEN;
      this.onopen?.({});
      this.emit({
        type: 'ready',
        backend: 'browser',
        platform: 'browser',
        engine: device,
        model: MODEL_ID,
        wordTimestamps: true,
        diarization: 'none',
        qualityMode: 'nano',
        models: { nano: true, '2bAvailable': false, '2bLoaded': false }
      });
    } catch (err) {
      if (this.readyState === BrowserEngine.CLOSED) return;
      this.lastError = { key: 'err_browser_model_load', subs: [String(err?.message || err)] }; // worded by the service worker
      console.error('[subdat]', this.lastError);
      this.onerror?.({});
      this.close();
    }
  }

  emit(payload) {
    const data = JSON.stringify(payload);
    setTimeout(() => this.onmessage?.({ data }), 0);
  }

  send(data) {
    if (this.readyState === BrowserEngine.CONNECTING) {
      throw new DOMException('Still in CONNECTING state.', 'InvalidStateError');
    }
    if (this.readyState !== BrowserEngine.OPEN) return;
    if (typeof data === 'string') {
      let msg;
      try {
        msg = JSON.parse(data);
      } catch {
        return;
      }
      this.control(msg || {});
      return;
    }
    const bytes = ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data);
    const pcm = new Int16Array(bytes.slice(0, bytes.byteLength & ~1).buffer);
    this.enqueue(this.segmenter.push(pcm));
  }

  control(msg) {
    const seg = this.segmenter;
    switch (msg.type) {
      case 'config':
        seg.configure(msg);
        this.language = LANGUAGES.has(msg.language) ? msg.language : null;
        if (msg.mode !== undefined) this.mode = MODES.has(msg.mode) ? msg.mode : null;
        break;
      case 'mediaSync':
        this.enqueue(seg.mediaSync(msg));
        break;
      case 'seek':
        seg.seek(Number(msg.currentTime));
        break;
      case 'muteAsr':
        seg.setMuted(Boolean(msg.muted));
        break;
      case 'reset':
        seg.reset();
        break;
      case 'flush':
        this.enqueue(seg.flush(msg.keepTail === true));
        this.whenIdle().then(() => this.emit({ type: 'flushed' }));
        break;
      default:
        break;
    }
  }

  enqueue(jobs) {
    if (!jobs.length) return;
    this.queue.push(...jobs);
    this.pump();
  }

  whenIdle() {
    return this.pumping || Promise.resolve();
  }

  /** One inference at a time; commits wait in `queue`. */
  pump() {
    this.pumping ??= (async () => {
      while (this.queue.length && this.readyState === BrowserEngine.OPEN) {
        const job = this.queue.shift();
        const t0 = performance.now();
        try {
          const result = await this.transcribe(job.samples, { language: this.language, mode: this.mode });
          this.emitSubtitle(job, result, performance.now() - t0);
        } catch (err) {
          this.emit({ type: 'error', message: { key: 'err_browser_asr_failed', subs: [String(err?.message || err)] } });
        }
      }
    })().finally(() => {
      this.pumping = null;
      if (this.queue.length && this.readyState === BrowserEngine.OPEN) this.pump();
    });
    return this.pumping;
  }

  emitSubtitle(job, result, latencyMs) {
    const text = (result?.text || '').trim();
    if (!text) return;
    const rel = result.words?.length ? result.words : spreadWords(text, job.audioSec);
    const words = rel.map((w) => ({
      text: w.text,
      start: round(job.startSec + w.start * job.rate, 3),
      end: round(job.startSec + w.end * job.rate, 3),
      speakerId: 0
    }));
    const startSec = words[0]?.start ?? round(job.startSec, 3);
    this.emit({
      type: 'subtitle',
      id: job.id,
      confirmedText: text,
      liveText: '',
      text,
      tier: this.segmenter.config.studioMode ? 'studio' : 'long',
      modelTier: 'nano',
      isFinal: true,
      startSec,
      endSec: Math.max(startSec, words.at(-1)?.end ?? round(job.startSec + job.audioSec * job.rate, 3)),
      speakerId: 0,
      latencyMs: round(latencyMs, 1),
      audioSec: round(job.audioSec, 2),
      words,
      engine: 'browser'
    });
  }

  close() {
    if (this.readyState === BrowserEngine.CLOSED) return;
    this.readyState = BrowserEngine.CLOSED;
    this.queue = [];
    setTimeout(() => this.onclose?.({}), 0);
  }
}
