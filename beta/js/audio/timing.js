// Pure timing + automation math shared by Preview (AudioContext) and Export
// (OfflineAudioContext). No Web Audio objects here, so it is unit-testable.
//
// Coordinate system: project timeline seconds. A track holds segments; each
// segment plays the source region [trimStart, trimEnd) starting at timeline
// time `start`. Fades / ducking / loop apply to the track as a whole.

export const ENV_RATE = 200; // automation points per second (5 ms resolution)

export const segLen = (s) => Math.max(0, s.trimEnd - s.trimStart);
export const segEnd = (s) => s.start + segLen(s);

/** Key of the buffer a track plays: raw source or its processed variant. */
export function procKey(t) {
  if (!t.sourceId) return null;
  const p = t.process;
  if (!p) return t.sourceId;
  const dn = p.denoise?.enabled ? +p.denoise.strength.toFixed(2) : 0;
  const sp = +(p.speed || 1).toFixed(3), pi = +(p.pitch || 0).toFixed(2);
  const br = p.breath?.enabled ? +(+p.breath.reduce).toFixed(1) : 0;
  const sm = p.smooth?.enabled ? +(+p.smooth.strength).toFixed(2) : 0;
  if (!dn && sp === 1 && pi === 0 && !br && !sm) return t.sourceId;
  return `${t.sourceId}#${dn}_${sp}_${pi}` + (br || sm ? `_b${br}_s${sm}` : '');
}
/** Offline-processing fields a segment may override (speed stays per track). */
export const SEG_PROC_KEYS = ['denoise', 'breath', 'smooth', 'pitch'];
/**
 * The track as one segment hears it: a segment with its own offline
 * processing (fx.proc) plays a processed copy made with those settings.
 * These copies keep the track's length, so segment positions stay valid.
 */
export function segView(t, s) {
  const pr = s && s.fx && s.fx.proc;
  if (!pr) return t;
  const process = { ...t.process };
  for (const k of SEG_PROC_KEYS) if (pr[k] !== undefined) process[k] = pr[k];
  return { ...t, process };
}
/** The track plus one view per segment with its own processing. */
export function variants(t) {
  const out = [t];
  for (const s of t.segments || []) if (s.fx?.proc) out.push(segView(t, s));
  return out;
}
/**
 * Buffer a track plays. While its processed version (speed / pitch / noise
 * reduction) is not ready, the raw file is returned as a *preview* so the track
 * is never silent: `timeScale` maps processed-time seconds to raw seconds and
 * playback runs at that rate (right timing; pitch is temporarily off for speed).
 */
const previews = new WeakMap();
export function srcOf(t, sources) {
  const k = procKey(t);
  if (!k || !sources) return null;
  const s = sources.get(k);
  if (s) return s;
  const raw = sources.get(t.sourceId);
  if (!raw) return null;
  const ts = +(t.process?.speed || 1);
  let m = previews.get(raw);
  if (!m) previews.set(raw, (m = new Map()));
  if (!m.has(ts)) m.set(ts, { ...raw, timeScale: ts, preview: true });
  return m.get(ts);
}
/** Length of a source in the track's (processed) time. */
export const srcDur = (src) => src.buffer.duration / (src.timeScale || 1);
/** Is the processed version of this track ready (or not needed)? */
export function processedReady(t, sources) {
  return variants(t).every((v) => { const k = procKey(v); return !k || k === v.sourceId || (!!sources && sources.has(k)); });
}

export function liveSegs(t) {
  return (t.segments || []).filter((s) => segLen(s) > 0);
}

export function hasAudio(t, sources) {
  if (!t.sourceId || !liveSegs(t).length) return false;
  return !sources || !!srcOf(t, sources);
}

/** Is the track heard in the mix (mute / solo rules)? */
export function isAudible(t, project, sources) {
  if (!hasAudio(t, sources) || t.muted) return false;
  const anySolo = project.tracks.some((x) => x.solo && hasAudio(x, sources));
  return anySolo ? !!t.solo : true;
}

/** End of the last audible voice segment, or null. */
export function voiceEnd(project, sources) {
  let end = null;
  for (const t of project.tracks) {
    if (t.type !== 'voice' || !isAudible(t, project, sources)) continue;
    for (const s of liveSegs(t)) end = end == null ? segEnd(s) : Math.max(end, segEnd(s));
  }
  return end;
}

export const canLoop = (t) => t.type !== 'voice' && liveSegs(t).length === 1;

/**
 * The span a track occupies on the timeline (first segment start .. last end),
 * including looping (only for single-segment music tracks):
 *  'voice' -> repeat until the voice ends (or cut there), 'count' -> N times.
 */
export function trackSpan(t, project, sources) {
  const segs = liveSegs(t);
  if (!segs.length) return { start: 0, end: 0, len: 0, loop: false, seg: null };
  let start = Infinity, end = -Infinity;
  for (const s of segs) { start = Math.min(start, s.start); end = Math.max(end, segEnd(s)); }
  let loop = false;
  const seg = segs[0], len = segLen(seg);
  if (canLoop(t)) {
    if (t.loop?.mode === 'voice') {
      const ve = voiceEnd(project, sources);
      if (ve != null && ve > start) { end = ve; loop = ve > start + len; }
    } else if (t.loop?.mode === 'count') {
      const n = Math.max(1, Math.min(999, Math.round(t.loop.count || 1)));
      end = start + len * n; loop = n > 1;
    }
  }
  return { start, end, len, loop, seg };
}

/** Seconds of effect tail (reverb / delay) after the last sample. */
export function tailOf(t) {
  let tail = 0;
  if (t.reverb?.enabled) tail = Math.max(tail, t.reverb.predelay + t.reverb.decay);
  if (t.delay?.enabled) {
    const fb = Math.min(0.95, Math.max(0.01, t.delay.feedback));
    tail = Math.max(tail, Math.min(10, t.delay.time * (Math.log(0.001) / Math.log(fb) + 1)));
  }
  return tail;
}

/** Where a track's sound really ends: span end or a segment's reverb/delay tail, plus the track tail. */
export function trackEnd(t, project, sources) {
  let end = trackSpan(t, project, sources).end;
  for (const s of liveSegs(t)) if (s.fx) end = Math.max(end, segEnd(s) + tailOf(s.fx));
  return end + tailOf(t);
}

/** Mix length: latest end (+ effect tails) of all audible tracks. */
export function projectDuration(project, sources, audibleOnly = true) {
  let d = 0;
  for (const t of project.tracks) {
    if (audibleOnly ? !isAudible(t, project, sources) : !hasAudio(t, sources)) continue;
    d = Math.max(d, trackEnd(t, project, sources));
  }
  return d;
}

/** Linear gain that brings the track's peak (over its segments) to target dBFS. */
export function normGain(t, sources) {
  if (!t.normalize?.enabled) return 1;
  const src = srcOf(t, sources);
  if (!src) return 1;
  let peak = 0;
  const ts = src.timeScale || 1;
  for (const s of liveSegs(t)) {
    const a = Math.floor(s.trimStart * ts * src.peakRate), b = Math.ceil(s.trimEnd * ts * src.peakRate);
    for (let i = Math.max(0, a); i < Math.min(src.peaks.length, b); i++) if (src.peaks[i] > peak) peak = src.peaks[i];
  }
  if (peak < 1e-5) return 1;
  return Math.min(16, Math.max(0.01, Math.pow(10, t.normalize.target / 20) / peak));
}

/** Normalization gain of one segment's own effects (peak of that segment only). */
export function segNormGain(s, t, sources) {
  if (!s.fx?.normalize?.enabled) return 1;
  const src = srcOf(t, sources);
  if (!src) return 1;
  const ts = src.timeScale || 1;
  let peak = 0;
  const a = Math.floor(s.trimStart * ts * src.peakRate), b = Math.ceil(s.trimEnd * ts * src.peakRate);
  for (let i = Math.max(0, a); i < Math.min(src.peaks.length, b); i++) if (src.peaks[i] > peak) peak = src.peaks[i];
  if (peak < 1e-5) return 1;
  return Math.min(16, Math.max(0.01, Math.pow(10, s.fx.normalize.target / 20) / peak));
}

// ---------------------------------------------------------------- fades ----
export function fadeShape(x, curve) {
  x = x <= 0 ? 0 : x >= 1 ? 1 : x;
  switch (curve) {
    case 'linear': return x;
    case 'smooth': return x * x * (3 - 2 * x);         // S-curve
    default: return Math.sin((x * Math.PI) / 2);       // equal power
  }
}

/** Fade gain at time `rel` seconds into a span of length `dur`. */
export function fadeGainAt(t, rel, dur) {
  let g = 1;
  if (!t.fadeOn) return g;
  const fi = Math.min(t.fadeIn || 0, dur), fo = Math.min(t.fadeOut || 0, dur);
  if (fi > 0 && rel < fi) g *= fadeShape(rel / fi, t.fadeCurve);
  if (fo > 0 && rel > dur - fo) g *= fadeShape((dur - rel) / fo, t.fadeCurve);
  return g;
}

// -------------------------------------------------------------- ducking ----
/** Voice activity on the ENV_RATE grid from the voice tracks' RMS analysis. */
export function voiceActivity(project, sources, duration) {
  const n = Math.ceil(duration * ENV_RATE) + 1;
  const act = new Uint8Array(n);
  const thr = project.ducking.threshold;
  for (const t of project.tracks) {
    if (t.type !== 'voice' || !isAudible(t, project, sources)) continue;
    const src = srcOf(t, sources);
    if (!src?.rms) continue;
    const { rms, rmsRate } = src;
    const ts = src.timeScale || 1;
    for (const s of liveSegs(t)) {
      const len = segLen(s);
      const i0 = Math.max(0, Math.floor(s.start * ENV_RATE));
      const i1 = Math.min(n - 1, Math.ceil((s.start + len) * ENV_RATE));
      for (let i = i0; i <= i1; i++) {
        const rel = i / ENV_RATE - s.start;
        if (rel < 0 || rel >= len) continue;
        const k = Math.floor((s.trimStart + rel) * ts * rmsRate);
        if (k >= 0 && k < rms.length && rms[k] > thr) act[i] = 1;
      }
    }
  }
  return act;
}

/**
 * Gain curve (linear) for ducked music over 0..duration on the ENV_RATE grid.
 * Ducking starts `attack` seconds *before* speech (look-ahead, possible because
 * the voice is a known file), holds `hold` s after speech, then releases.
 */
export function duckCurve(project, sources, duration) {
  const d = project.ducking;
  const n = Math.ceil(duration * ENV_RATE) + 1;
  const out = new Float32Array(n).fill(1);
  if (!d.enabled) return out;
  const act = voiceActivity(project, sources, duration);
  const look = Math.round(Math.max(0, d.attack) * ENV_RATE);
  const hold = Math.round(Math.max(0, d.hold) * ENV_RATE);
  const want = new Uint8Array(n);
  let last = 1e12; // no future activity yet
  for (let i = n - 1; i >= 0; i--) { // look-ahead pass
    if (act[i]) last = i;
    if (last - i <= look) want[i] = 1;
  }
  let since = 1e9;
  for (let i = 0; i < n; i++) {     // hold pass
    if (act[i]) since = 0; else since++;
    if (since <= hold) want[i] = 1;
  }
  const low = Math.pow(10, Math.min(0, d.amount) / 20);
  const dt = 1 / ENV_RATE;
  const aA = 1 - Math.exp(-dt / Math.max(0.005, d.attack / 3));
  const aR = 1 - Math.exp(-dt / Math.max(0.005, d.release / 3));
  let g = 1;
  for (let i = 0; i < n; i++) {
    const target = want[i] ? low : 1;
    g += (target - g) * (target < g ? aA : aR);
    out[i] = g;
  }
  return out;
}

export const isDucked = (t, project) => t.type === 'music' && t.duck !== false && project.ducking.enabled;

/** Automation envelope for one track over its span: fades x ducking. */
export function trackEnvelope(t, project, sources, duck /* Float32Array|null */) {
  const span = trackSpan(t, project, sources);
  const dur = span.end - span.start;
  const n = Math.max(2, Math.ceil(dur * ENV_RATE) + 1);
  const data = new Float32Array(n);
  const useDuck = duck && isDucked(t, project);
  for (let i = 0; i < n; i++) {
    const rel = Math.min(dur, i / ENV_RATE);
    let g = fadeGainAt(t, rel, dur);
    if (useDuck) {
      const k = Math.min(duck.length - 1, Math.round((span.start + rel) * ENV_RATE));
      g *= duck[k];
    }
    data[i] = g;
  }
  return { start: span.start, dur, rate: ENV_RATE, data };
}

/** Envelope values from `rel` seconds onward (linear interpolation). */
export function sliceEnvelope(env, rel) {
  const pos = rel * env.rate;
  const remain = env.dur - rel;
  const n = Math.max(2, Math.ceil(remain * env.rate) + 1);
  const out = new Float32Array(n);
  const last = env.data.length - 1;
  for (let i = 0; i < n; i++) {
    const p = Math.min(last, pos + i);
    const a = Math.floor(p), f = p - a;
    out[i] = a >= last ? env.data[last] : env.data[a] * (1 - f) + env.data[a + 1] * f;
  }
  return { data: out, dur: (n - 1) / env.rate }; // exact 1/rate spacing
}
