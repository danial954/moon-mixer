// Runs offline DSP jobs (dsp-worker.js) and caches processed buffers in
// store.sources under procKey(track). Preview + export both use them.
import { Emitter, debounce, AppError } from '../core/util.js';
import { procKey, variants } from './timing.js';
import { analyse } from './decode.js';

export class Processor extends Emitter {
  constructor(store) {
    super();
    this.store = store;
    this.jobs = new Map();      // key -> Promise
    this.progress = new Map();  // key -> 0..1
    this.errors = new Map();    // key -> message
    const sync = debounce(() => this.sync(), 250);
    for (const ev of ['progress', 'done', 'error']) this.on(ev, () => store.emit('processing'));
    store.on('change', sync);
    store.on('project', sync);
  }

  // A track has one processed copy, plus one per segment with its own
  // processing (see segView); `t` below may be a track or such a view.
  needs(t) {
    const k = procKey(t);
    return !!(k && k !== t.sourceId && this.store.sources.has(t.sourceId) && !this.store.sources.has(k));
  }
  /** Progress 0..1 of the track's unfinished copies, or null if none is running. */
  pending(t) {
    const ps = variants(t).map(procKey).filter((k) => k && this.progress.has(k)).map((k) => this.progress.get(k));
    return ps.length ? ps.reduce((a, b) => a + b, 0) / ps.length : null;
  }
  failed(t) { return variants(t).some((v) => { const k = procKey(v); return !!k && this.errors.has(k) && !this.store.sources.has(k); }); }
  /** Retry failed jobs (user pressed "try again"). */
  retry(t) { return Promise.all(variants(t).map((v) => { const k = procKey(v); if (k) this.errors.delete(k); return this.ensure(v); })); }

  sync() {
    for (const t of this.store.tracks) for (const v of variants(t)) if (this.needs(v) && !this.errors.has(procKey(v))) this.ensure(v).catch(() => {});
  }

  /** Make sure the processed buffer for track `t` exists. */
  ensure(t) {
    const key = procKey(t);
    if (!key || key === t.sourceId || this.store.sources.has(key)) return Promise.resolve();
    if (this.jobs.has(key)) return this.jobs.get(key);
    const raw = this.store.sources.get(t.sourceId);
    if (!raw) return Promise.reject(new AppError('فایل منبع در دسترس نیست.', 'missing'));
    const params = JSON.parse(JSON.stringify(t.process));
    this.errors.delete(key);
    this.progress.set(key, 0);
    this.emit('progress', key, 0);
    const job = new Promise((resolve, reject) => {
      const w = new Worker(new URL('./dsp-worker.js', import.meta.url));
      const buf = raw.buffer;
      const channels = [];
      for (let c = 0; c < buf.numberOfChannels; c++) channels.push(buf.getChannelData(c).slice());
      w.onmessage = async (e) => {
        const m = e.data;
        if (m.type === 'progress') { this.progress.set(key, m.p); this.emit('progress', key, m.p); return; }
        w.terminate();
        if (m.type === 'error') { reject(new AppError('پردازش صدا ناموفق بود: ' + m.message, 'dsp')); return; }
        try {
          const len = Math.max(1, m.channels[0].length);
          const out = new AudioBuffer({ length: len, numberOfChannels: m.channels.length, sampleRate: buf.sampleRate });
          m.channels.forEach((d, c) => out.copyToChannel(d, c));
          const { peaks, rms } = await analyse(out);
          resolve({ buffer: out, peaks, peakRate: raw.peakRate, rms, rmsRate: raw.rmsRate, meta: { ...raw.meta, duration: out.duration, processed: params, info: m.info || {} } });
        } catch (err) { reject(err); }
      };
      w.onerror = (e) => { w.terminate(); reject(new AppError('پردازش صدا ناموفق بود: ' + e.message, 'dsp')); };
      w.postMessage({ channels, sr: buf.sampleRate, ...params }, channels.map((c) => c.buffer));
    }).then((src) => {
      src.lastUsed = Date.now();
      this.store.sources.set(key, src);
      this.store._gcSources(); // a new full-size copy: re-apply the memory budget
      this.progress.delete(key); this.jobs.delete(key);
      this.emit('done', key);
      this.store.emit('change', 'structure');
    }, (err) => {
      this.progress.delete(key); this.jobs.delete(key);
      this.errors.set(key, err.message);
      this.emit('error', key, err.message);
      throw err;
    });
    this.jobs.set(key, job);
    return job;
  }

  /** Wait for all tracks' processing (export calls this). */
  async ensureAll(onProgress) {
    const seen = new Set(), tracks = [];
    for (const v of this.store.tracks.flatMap(variants)) {
      const k = procKey(v);
      if (k && k !== v.sourceId && !seen.has(k) && this.store.sources.has(v.sourceId)) { seen.add(k); tracks.push(v); }
    }
    if (!tracks.length) return;
    const off = this.on('progress', () => {
      let s = 0; for (const t of tracks) s += this.store.sources.has(procKey(t)) ? 1 : (this.progress.get(procKey(t)) || 0);
      onProgress && onProgress(s / tracks.length);
    });
    try { await Promise.all(tracks.map((t) => { this.errors.delete(procKey(t)); return this.ensure(t); })); }
    finally { off(); }
  }
}
