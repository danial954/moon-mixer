// Project model: the single source of truth for Preview AND Export.
// Everything here is plain JSON (serialisable). Decoded audio lives in
// store.sources (Map key -> {buffer, peaks, rms, meta}); a track references
// its file by `sourceId` (processed variants use procKey(track)).
import { Emitter, uid, clamp } from './util.js';
import { procKey, srcOf, segLen, segEnd, liveSegs, variants } from '../audio/timing.js';

export const SCHEMA_VERSION = 3;
export const MIN_SEG = 0.05;   // shortest allowed segment (s)
export const MAX_TRACKS = 8;
const IOS = typeof navigator !== 'undefined' && (/iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));
/** Memory for processed versions kept only for undo (current ones are always kept). */
export const PROC_CACHE_BYTES = (IOS ? 120 : 250) * 1048576;

export const COMP_PRESETS = {
  voice:   { threshold: -20, ratio: 3,  attack: 0.005, release: 0.15, makeup: 3 },
  podcast: { threshold: -24, ratio: 4,  attack: 0.003, release: 0.2,  makeup: 5 },
  soft:    { threshold: -18, ratio: 2,  attack: 0.01,  release: 0.25, makeup: 2 },
  strong:  { threshold: -30, ratio: 8,  attack: 0.002, release: 0.1,  makeup: 8 },
};

export const newSeg = (start, trimStart, trimEnd) => ({ id: uid(), start, trimStart, trimEnd });

/**
 * Effects of one segment (optional `seg.fx`). They run on that segment only,
 * before the track's own effects. Same parameter shapes as the track effects.
 */
export function createSegFx() {
  const t = createTrack('voice');
  const fx = { gain: 1, proc: null }; // proc: the segment's own offline processing (null = as the track)
  for (const k of SEG_FX_KEYS) fx[k] = JSON.parse(JSON.stringify(t[k]));
  return fx;
}
export const SEG_FX_KEYS = ['eq', 'comp', 'hp', 'lp', 'hum', 'gate', 'deess', 'width', 'delay', 'reverb', 'normalize'];

export function createTrack(type, extra = {}) {
  return {
    id: uid(),
    type,                    // 'voice' | 'music'
    name: type === 'voice' ? 'صدا' : 'موسیقی',
    sourceId: null,          // key into store.sources and IndexedDB blobs
    file: null,              // {name, size, mime, format, duration, sampleRate, channels}
    segments: [],            // [{id, start, trimStart, trimEnd}] (seconds)
    gain: type === 'voice' ? 1 : 0.3, // linear, 0..2 (0%..200%)
    muted: false,
    solo: false,
    duck: type === 'music',  // music tracks follow the global ducking
    fadeOn: false,           // fade switch; durations are kept while off
    fadeIn: 1,
    fadeOut: 2,
    fadeCurve: 'equalPower', // 'linear' | 'equalPower' | 'smooth'
    loop: { mode: 'off', count: 2 }, // 'off' | 'voice' | 'count' (single segment only)
    eq: { enabled: false, low: 0, mid: 0, high: 0 },
    comp: { enabled: false, preset: 'voice', ...COMP_PRESETS.voice },
    hp: { enabled: false, freq: 80 },
    lp: { enabled: false, freq: 12000 },
    hum: { enabled: false, freq: 50 },
    gate: { enabled: false, threshold: -45, attack: 0.005, hold: 0.08, release: 0.15, range: -40 },
    deess: { enabled: false, freq: 6500, threshold: -28, range: 10 },
    width: { enabled: false, amount: 1.4 },
    delay: { enabled: false, time: 0.3, feedback: 0.3, mix: 0.25 },
    reverb: { enabled: false, decay: 1.8, predelay: 0.02, mix: 0.25 },
    normalize: { enabled: false, target: -1 },
    process: { denoise: { enabled: false, strength: 0.6 }, breath: { enabled: false, reduce: 15 }, smooth: { enabled: false, strength: 0.5 }, speed: 1, pitch: 0 }, // offline DSP
    ...extra,
  };
}

export function createProject(name = 'پروژه جدید') {
  const now = Date.now();
  return {
    schema: SCHEMA_VERSION,
    id: uid(),
    name,
    created: now,
    updated: now,
    tracks: [createTrack('voice'), createTrack('music')],
    master: { gain: 1, muted: false, limiter: { enabled: true, ceiling: -1, release: 0.1 },
      loudness: { enabled: false, target: -16, gain: 1, measured: null, key: '' } }, // LUFS target
    ducking: { enabled: false, amount: -12, threshold: -40, attack: 0.15, release: 0.6, hold: 0.3 },
    export: { format: 'mp3', bitrate: 192, sampleRate: 48000, channels: 2, fileName: '', telegramVoice: false },
    script: '', // teleprompter text shown while recording
  };
}

/** Fill in fields missing from older saved projects (v2: one region per track). */
export function migrateProject(p) {
  const base = createProject(p.name);
  const out = { ...base, ...p, master: { ...base.master, ...p.master, limiter: { ...base.master.limiter, ...(p.master?.limiter || {}) }, loudness: { ...base.master.loudness, ...(p.master?.loudness || {}) } },
    ducking: { ...base.ducking, ...p.ducking }, export: { ...base.export, ...p.export } };
  out.tracks = (p.tracks || []).map((t) => {
    const d = createTrack(t.type);
    const m = { ...d, ...t };
    for (const k of ['loop', 'eq', 'comp', 'hp', 'lp', 'hum', 'gate', 'deess', 'width', 'delay', 'reverb', 'normalize']) m[k] = { ...d[k], ...(t[k] || {}) };
    for (const s of m.segments || []) if (s.fx && !s.fx.deess) s.fx.deess = { ...d.deess };
    m.process = { ...d.process, ...(t.process || {}) };
    for (const k of ['denoise', 'breath', 'smooth']) m.process[k] = { ...d.process[k], ...(t.process?.[k] || {}) };
    if (t.fadeOn === undefined) { // older projects: fades were "on" when a duration was set
      m.fadeOn = (t.fadeIn || 0) > 0 || (t.fadeOut || 0) > 0;
      if (!m.fadeOn) { m.fadeIn = 1; m.fadeOut = 2; }
    }
    if (!Array.isArray(t.segments)) {
      m.segments = t.sourceId && t.trimEnd > t.trimStart ? [newSeg(t.start || 0, t.trimStart || 0, t.trimEnd)] : [];
      delete m.start; delete m.trimStart; delete m.trimEnd; delete m.playbackRate;
    }
    return m;
  });
  out.schema = SCHEMA_VERSION;
  return out;
}

const clone = (o) => JSON.parse(JSON.stringify(o));

/**
 * Store with undo/redo.
 *  update(fn, kind)  mutate + emit; kind = 'param' (real-time, no restart)
 *                    or 'structure' (timing/automation changed)
 *  begin()/commit()  wrap a gesture (drag, slider) so it becomes ONE undo step
 */
export class ProjectStore extends Emitter {
  constructor() {
    super();
    this.project = createProject();
    this.sources = new Map();
    this.undoStack = [];
    this.redoStack = [];
    this._pending = null;
    this.selectedId = this.project.tracks[0].id;
    this.selectedSegId = null;
  }

  get tracks() { return this.project.tracks; }
  track(id) { return this.project.tracks.find((t) => t.id === id); }
  trackOfType(type) { return this.project.tracks.find((t) => t.type === type); }
  /** Buffer the track plays (processed variant if ready). */
  source(t) { return t ? srcOf(t, this.sources) : null; }
  rawSource(t) { return t && t.sourceId ? this.sources.get(t.sourceId) : null; }
  get selected() { return this.track(this.selectedId) || this.project.tracks[0]; }
  /** Selected segment of the selected track (falls back to the first). */
  get selectedSeg() {
    const t = this.selected;
    if (!t) return null;
    return t.segments.find((s) => s.id === this.selectedSegId) || t.segments[0] || null;
  }

  select(id, segId = null) {
    this.selectedId = id;
    if (segId) this.selectedSegId = segId;
    else if (!this.track(id)?.segments.some((s) => s.id === this.selectedSegId)) this.selectedSegId = this.track(id)?.segments[0]?.id || null;
    this.emit('select', id);
  }

  begin() { if (!this._pending) this._pending = JSON.stringify(this.project); }
  commit() {
    if (!this._pending) return;
    const before = this._pending;
    this._pending = null;
    if (before !== JSON.stringify(this.project)) {
      this.undoStack.push(before);
      if (this.undoStack.length > 100) this.undoStack.shift();
      this.redoStack = [];
      this.project.updated = Date.now();
      this._gcSources();
      this.emit('history');
      this.emit('saved-state-dirty');
    }
  }

  update(fn, kind = 'structure') {
    const own = !this._pending;
    if (own) this.begin();
    fn(this.project);
    this.emit('change', kind);
    if (own) this.commit();
  }

  canUndo() { return this.undoStack.length > 0; }
  canRedo() { return this.redoStack.length > 0; }
  undo() { this._travel(this.undoStack, this.redoStack); }
  redo() { this._travel(this.redoStack, this.undoStack); }
  _travel(from, to) {
    if (!from.length) return;
    to.push(JSON.stringify(this.project));
    this.project = JSON.parse(from.pop());
    if (!this.track(this.selectedId)) this.selectedId = this.project.tracks[0]?.id;
    this._gcSources();
    this.emit('change', 'structure');
    this.emit('restore');
    this.emit('history');
    this.emit('saved-state-dirty');
  }

  load(project, sources = new Map()) {
    this.project = project;
    this.sources = sources;
    this.undoStack = []; this.redoStack = []; this._pending = null;
    this.selectedId = project.tracks[0]?.id;
    this.selectedSegId = project.tracks[0]?.segments[0]?.id || null;
    this.emit('change', 'structure');
    this.emit('restore');
    this.emit('history');
    this.emit('project');
  }

  /** Keys (raw + processed) still referenced by the project or its history. */
  usedKeys() {
    const used = new Set();
    const scan = (p) => p.tracks.forEach((t) => { if (t.sourceId) { used.add(t.sourceId); for (const v of variants(t)) used.add(procKey(v)); } });
    scan(this.project);
    for (const s of [...this.undoStack, ...this.redoStack]) scan(JSON.parse(s));
    return used;
  }
  /**
   * Free memory. Raw files referenced by the project or its undo history stay.
   * Processed versions (speed / pitch / noise reduction) are full copies of the
   * audio, so the ones only reachable through undo are kept within a memory
   * budget (least recently used dropped first). Undoing to a dropped one simply
   * re-processes it, with the raw preview playing meanwhile.
   */
  _gcSources() {
    const cur = new Set(), hist = new Set();
    const scan = (p, set) => p.tracks.forEach((t) => { if (t.sourceId) { set.add(t.sourceId); for (const v of variants(t)) set.add(procKey(v)); } });
    scan(this.project, cur);
    for (const s of [...this.undoStack, ...this.redoStack]) scan(JSON.parse(s), hist);
    const now = Date.now(), spare = [];
    for (const [k, v] of [...this.sources]) {
      if (cur.has(k)) { v.lastUsed = now; continue; }
      if (!hist.has(k)) { this.sources.delete(k); continue; }
      if (k.includes('#')) spare.push([k, v]); // processed, reachable only via undo/redo
    }
    spare.sort((a, b) => (b[1].lastUsed || 0) - (a[1].lastUsed || 0));
    let bytes = 0;
    for (const [k, v] of spare) {
      bytes += v.buffer.length * v.buffer.numberOfChannels * 4;
      if (bytes > PROC_CACHE_BYTES) this.sources.delete(k);
    }
  }

  /** Attach decoded audio to a track (import / replace). One undo step. */
  attachSource(trackId, sourceId, src, { keepEdits = false } = {}) {
    this.sources.set(sourceId, src);
    const dur = src.buffer.duration;
    this.update((p) => {
      const t = p.tracks.find((x) => x.id === trackId);
      const speed = t.process?.speed || 1;
      if (keepEdits && t.segments.length && t.segments.every((s) => s.trimEnd <= dur / speed + 0.01)) {
        t.sourceId = sourceId; t.file = { ...src.meta };  // re-link a missing file, keep edits
        return;
      }
      t.sourceId = sourceId;
      t.file = { ...src.meta };
      t.name = src.meta.name.replace(/\.[^.]+$/, '');
      t.process = { denoise: { enabled: false, strength: t.process?.denoise?.strength ?? 0.6 }, breath: { enabled: false, reduce: t.process?.breath?.reduce ?? 15 }, smooth: { enabled: false, strength: t.process?.smooth?.strength ?? 0.5 }, speed: 1, pitch: 0 };
      t.segments = [newSeg(0, 0, dur)];
      t.fadeIn = clamp(t.fadeIn, 0, dur / 2);
      t.fadeOut = clamp(t.fadeOut, 0, dur / 2);
      this.selectedSegId = t.segments[0].id;
    });
  }

  removeSource(trackId) {
    this.update((p) => {
      const t = p.tracks.find((x) => x.id === trackId);
      t.sourceId = null; t.file = null; t.segments = [];
      t.name = t.type === 'voice' ? 'صدا' : 'موسیقی';
    });
  }

  // ---------------------------------------------------------------- tracks
  addTrack(type) {
    if (this.tracks.length >= MAX_TRACKS) return null;
    const n = this.tracks.filter((t) => t.type === type).length + 1;
    const t = createTrack(type, { name: (type === 'voice' ? 'صدا ' : 'موسیقی ') + n });
    this.update((p) => { p.tracks.push(t); });
    this.select(t.id);
    return t;
  }
  removeTrack(id) {
    if (this.tracks.length <= 1) return false;
    this.update((p) => { p.tracks = p.tracks.filter((t) => t.id !== id); });
    if (this.selectedId === id) this.select(this.tracks[0].id);
    return true;
  }
  moveTrack(id, dir) {
    this.update((p) => {
      const i = p.tracks.findIndex((t) => t.id === id), j = i + dir;
      if (i < 0 || j < 0 || j >= p.tracks.length) return;
      [p.tracks[i], p.tracks[j]] = [p.tracks[j], p.tracks[i]];
    });
  }

  // -------------------------------------------------------------- segments
  segmentAt(t, time) {
    return liveSegs(t).find((s) => time > s.start + 1e-6 && time < segEnd(s) - 1e-6) || null;
  }
  /** Split the segment under `time` (selected track). Returns new segment id or null. */
  split(trackId, time) {
    const t = this.track(trackId);
    const s = t && this.segmentAt(t, time);
    if (!s || time - s.start < MIN_SEG || segEnd(s) - time < MIN_SEG) return null;
    const cut = s.trimStart + (time - s.start);
    const right = newSeg(time, cut, s.trimEnd);
    if (s.fx) right.fx = clone(s.fx); // both halves keep the segment's effects
    this.update((p) => {
      const tr = p.tracks.find((x) => x.id === trackId);
      const seg = tr.segments.find((x) => x.id === s.id);
      seg.trimEnd = cut;
      tr.segments.splice(tr.segments.indexOf(seg) + 1, 0, right);
      if (tr.loop) tr.loop.mode = 'off';
    });
    this.select(trackId, right.id);
    return right.id;
  }
  deleteSegment(trackId, segId) {
    this.update((p) => {
      const tr = p.tracks.find((x) => x.id === trackId);
      tr.segments = tr.segments.filter((s) => s.id !== segId);
    });
    this.select(trackId);
  }
  duplicateSegment(trackId, segId) {
    const t = this.track(trackId), s = t?.segments.find((x) => x.id === segId);
    if (!s) return null;
    const copy = newSeg(segEnd(s), s.trimStart, s.trimEnd);
    if (s.fx) copy.fx = clone(s.fx);
    this.update((p) => {
      const tr = p.tracks.find((x) => x.id === trackId);
      tr.segments.push(copy);
      if (tr.loop) tr.loop.mode = 'off';
    });
    this.select(trackId, copy.id);
    return copy.id;
  }
  /** Copy one segment's effects to every other segment of the track. */
  copySegFxToAll(trackId, segId) {
    this.update((p) => {
      const tr = p.tracks.find((x) => x.id === trackId);
      const src = tr.segments.find((s) => s.id === segId);
      for (const s of tr.segments) if (s !== src) { if (src.fx) s.fx = clone(src.fx); else delete s.fx; }
    });
  }
  clearSegFx(trackId, segId) {
    this.update((p) => { const s = p.tracks.find((x) => x.id === trackId).segments.find((g) => g.id === segId); delete s.fx; });
  }

  /** Change speed and rescale segment trims (processed buffer time = raw / speed). */
  setSpeed(trackId, speed) {
    this.update((p) => {
      const tr = p.tracks.find((x) => x.id === trackId);
      const old = tr.process.speed || 1;
      if (Math.abs(old - speed) < 1e-4) return;
      const f = old / speed;
      for (const s of tr.segments) { s.trimStart *= f; s.trimEnd *= f; }
      tr.process.speed = speed;
    });
  }

  snapshot() { return clone(this.project); }
}

export { segLen, segEnd };
