// Builds the Web Audio graph for a project. Used by BOTH the live Player
// (AudioContext) and the exporter (OfflineAudioContext), so what you hear is
// what you export.
//
//  segment with own effects: source -> declick -> [segment effects] -> segment gain -> track env
//  track: segment sources (+3 ms declick at cuts) -> env(fades x ducking)
//         -> [HPF] -> [LPF] -> [hum notches] -> [noise gate] -> EQ(3 band)
//         -> [compressor -> makeup] -> [stereo width] -> [delay] -> [reverb]
//         -> volume(gain x normalize) -> mute -> master.input
//  master: input(gain) -> [look-ahead peak limiter, AudioWorklet] -> output
import { isAudible, trackSpan, trackEnvelope, sliceEnvelope, liveSegs, segLen, srcOf, srcDur, normGain, segNormGain, segView } from './timing.js';
import { dbToGain } from '../core/util.js';

const prepared = new WeakMap();
/** Load the AudioWorklets (limiter + gate) into a context (once per context). */
export function prepareContext(ctx) {
  if (!prepared.has(ctx)) {
    const p = ctx.audioWorklet
      ? ctx.audioWorklet.addModule(new URL('./limiter-worklet.js', import.meta.url)).then(() => true, (e) => { console.warn('worklet', e); return false; })
      : Promise.resolve(false);
    prepared.set(ctx, p);
  }
  return prepared.get(ctx);
}

export const LIMITER_LOOKAHEAD = 0.005; // s

/** Master gain including the measured loudness (LUFS) correction. */
export const masterGain = (m) => m.gain * (m.loudness?.enabled ? (m.loudness.gain || 1) : 1);
const DECLICK = 0.003;

export function buildMaster(ctx, project, { report = false, workletReady = true } = {}) {
  const input = ctx.createGain();
  const m = project.master;
  input.gain.value = m.muted ? 0 : masterGain(m);
  let output = input, limiter = null, latency = 0;
  if (m.limiter.enabled && workletReady) {
    const ch = Math.min(2, ctx.destination.channelCount || 2);
    latency = Math.round(ctx.sampleRate * LIMITER_LOOKAHEAD);
    limiter = new AudioWorkletNode(ctx, 'peak-limiter', {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [ch],
      channelCount: ch, channelCountMode: 'explicit', channelInterpretation: 'speakers',
      processorOptions: { lookahead: latency, report },
    });
    limiter.parameters.get('ceiling').value = m.limiter.ceiling;
    limiter.parameters.get('release').value = m.limiter.release;
    input.connect(limiter);
    output = limiter;
  }
  return { input, limiter, output, latency, limiterMissing: m.limiter.enabled && !workletReady };
}

export function updateMaster(master, project, ctx) {
  const m = project.master;
  master.input.gain.setTargetAtTime(m.muted ? 0 : masterGain(m), ctx.currentTime, 0.015);
  if (master.limiter) {
    master.limiter.parameters.get('ceiling').setValueAtTime(m.limiter.ceiling, ctx.currentTime);
    master.limiter.parameters.get('release').setValueAtTime(m.limiter.release, ctx.currentTime);
  }
}

// ----------------------------------------------------------- reverb IR ----
const irCache = new WeakMap();
/** Deterministic stereo impulse response (seeded noise, exponential decay). */
function impulse(ctx, decay) {
  let m = irCache.get(ctx);
  if (!m) irCache.set(ctx, (m = new Map()));
  const key = decay.toFixed(2);
  if (m.has(key)) return m.get(key);
  const sr = ctx.sampleRate, n = Math.max(1, Math.round(sr * decay));
  const buf = ctx.createBuffer(2, n, sr);
  for (let c = 0; c < 2; c++) {
    let seed = 1234567 + c * 7654321;
    const d = buf.getChannelData(c);
    for (let i = 0; i < n; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      const r = seed / 4294967296 * 2 - 1;
      d[i] = r * Math.pow(1 - i / n, 2.2) * Math.exp(-3 * i / n);
    }
  }
  m.set(key, buf);
  return buf;
}

/**
 * Effect chain shared by tracks and segments. `fx` has the track-effect shape
 * (hp, lp, hum, gate, eq, comp, width, delay, reverb). Starts after `from`;
 * returns the node references (for live parameter changes) and the last node.
 */
function buildFx(ctx, fx, mk, from, workletReady) {
  const r = {};
  let last = from;
  const link = (n) => { last.connect(n); last = n; return n; };
  if (fx.hp?.enabled) { r.hp = link(mk(ctx.createBiquadFilter())); r.hp.type = 'highpass'; r.hp.Q.value = 0.707; }
  if (fx.lp?.enabled) { r.lp = link(mk(ctx.createBiquadFilter())); r.lp.type = 'lowpass'; r.lp.Q.value = 0.707; }
  if (fx.hum?.enabled) {
    for (let k = 1; k <= 4; k++) {
      const n = link(mk(ctx.createBiquadFilter()));
      n.type = 'notch'; n.frequency.value = fx.hum.freq * k; n.Q.value = 30;
    }
  }
  if (fx.gate?.enabled && workletReady) {
    r.gate = link(mk(new AudioWorkletNode(ctx, 'noise-gate', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2], channelCount: 2, channelCountMode: 'explicit' })));
  }
  if (fx.deess?.enabled && workletReady) {
    r.deess = link(mk(new AudioWorkletNode(ctx, 'de-esser', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2], channelCount: 2, channelCountMode: 'explicit' })));
  }
  r.low = link(mk(ctx.createBiquadFilter())); r.low.type = 'lowshelf'; r.low.frequency.value = 120;
  r.mid = link(mk(ctx.createBiquadFilter())); r.mid.type = 'peaking'; r.mid.frequency.value = 1000; r.mid.Q.value = 0.9;
  r.high = link(mk(ctx.createBiquadFilter())); r.high.type = 'highshelf'; r.high.frequency.value = 6000;
  if (fx.comp?.enabled) {
    r.comp = link(mk(ctx.createDynamicsCompressor()));
    r.makeup = link(mk(ctx.createGain()));
  }
  if (fx.width?.enabled) {
    const inG = link(mk(ctx.createGain()));
    inG.channelCount = 2; inG.channelCountMode = 'explicit';
    const sp = mk(ctx.createChannelSplitter(2)), mg = mk(ctx.createChannelMerger(2));
    inG.connect(sp);
    const g = {};
    for (const [k, i, o] of [['LL', 0, 0], ['RL', 1, 0], ['LR', 0, 1], ['RR', 1, 1]]) {
      g[k] = mk(ctx.createGain()); sp.connect(g[k], i); g[k].connect(mg, 0, o);
    }
    r.width = g; last = mg;
  }
  const wetDry = (build) => {
    const input = last, out = mk(ctx.createGain());
    input.connect(out); // dry
    const wet = mk(ctx.createGain());
    build(input, wet);
    wet.connect(out);
    last = out;
    return wet;
  };
  if (fx.delay?.enabled) {
    r.delayWet = wetDry((input, wet) => {
      const d = (r.delayNode = mk(ctx.createDelay(2)));
      const fb = (r.delayFb = mk(ctx.createGain()));
      input.connect(d); d.connect(fb); fb.connect(d); d.connect(wet);
    });
  }
  if (fx.reverb?.enabled) {
    r.reverbWet = wetDry((input, wet) => {
      const pre = mk(ctx.createDelay(1)); pre.delayTime.value = fx.reverb.predelay;
      const conv = mk(ctx.createConvolver()); conv.normalize = true; conv.buffer = impulse(ctx, fx.reverb.decay);
      input.connect(pre); pre.connect(conv); conv.connect(wet);
    });
  }
  return { r, last };
}

function applyFx(r, fx, set) {
  const eqOn = fx.eq?.enabled;
  set(r.low.gain, eqOn ? fx.eq.low : 0);
  set(r.mid.gain, eqOn ? fx.eq.mid : 0);
  set(r.high.gain, eqOn ? fx.eq.high : 0);
  if (r.hp) set(r.hp.frequency, fx.hp.freq);
  if (r.lp) set(r.lp.frequency, fx.lp.freq);
  if (r.gate) {
    const P = r.gate.parameters;
    P.get('threshold').value = fx.gate.threshold; P.get('attack').value = fx.gate.attack;
    P.get('hold').value = fx.gate.hold; P.get('release').value = fx.gate.release; P.get('range').value = fx.gate.range;
  }
  if (r.deess) {
    const P = r.deess.parameters;
    P.get('freq').value = fx.deess.freq; P.get('threshold').value = fx.deess.threshold; P.get('range').value = fx.deess.range;
  }
  if (r.comp) {
    r.comp.threshold.value = fx.comp.threshold;
    r.comp.ratio.value = fx.comp.ratio;
    r.comp.attack.value = fx.comp.attack;
    r.comp.release.value = fx.comp.release;
    r.comp.knee.value = 6;
    set(r.makeup.gain, dbToGain(fx.comp.makeup));
  }
  if (r.width) {
    const w = fx.width.amount, a = (1 + w) / 2, b = (1 - w) / 2;
    set(r.width.LL.gain, a); set(r.width.RR.gain, a); set(r.width.RL.gain, b); set(r.width.LR.gain, b);
  }
  if (r.delayWet) { set(r.delayWet.gain, fx.delay.mix); set(r.delayNode.delayTime, fx.delay.time); set(r.delayFb.gain, Math.min(0.95, fx.delay.feedback)); }
  if (r.reverbWet) set(r.reverbWet.gain, fx.reverb.mix);
}

export function buildTrackChain(ctx, t, project, sources, dest, { workletReady = true } = {}) {
  const nodes = [];
  const mk = (n) => { nodes.push(n); return n; };
  const chain = { id: t.id, nodes, sources: [], segChains: new Map(), workletReady };
  chain.env = mk(ctx.createGain());
  const { r, last } = buildFx(ctx, t, mk, chain.env, workletReady);
  chain.fx = r;
  chain.volume = mk(ctx.createGain());
  chain.mute = mk(ctx.createGain());
  last.connect(chain.volume); chain.volume.connect(chain.mute); chain.mute.connect(dest);
  applyTrackParams(chain, t, project, sources, ctx, true);
  return chain;
}

/**
 * Chain of one segment's own effects: input -> effects -> gain -> track env.
 * Built lazily the first time the segment is scheduled.
 */
function segChain(ctx, ch, s, t, sources) {
  let sc = ch.segChains.get(s.id);
  if (sc) return sc;
  const mk = (n) => { ch.nodes.push(n); return n; };
  const input = mk(ctx.createGain());
  const { r, last } = buildFx(ctx, s.fx, mk, input, ch.workletReady);
  const gain = mk(ctx.createGain());
  last.connect(gain); gain.connect(ch.env);
  sc = { input, r, gain };
  ch.segChains.set(s.id, sc);
  applyFx(r, s.fx, (param, v) => { param.value = v; });
  gain.gain.value = s.fx.gain * segNormGain(s, t, sources);
  return sc;
}

/** Does the running graph lack a chain for a segment that now has effects? */
export function needsRebuild(ch, t) {
  return t.segments.some((s) => s.fx && !ch.segChains.has(s.id));
}

/** Real-time parameters (no rebuild needed). */
export function applyTrackParams(ch, t, project, sources, ctx, immediate = false) {
  const now = ctx.currentTime;
  const set = (param, v) => (immediate ? (param.value = v) : param.setTargetAtTime(v, now, 0.012));
  applyFx(ch.fx, t, set);
  for (const [id, sc] of ch.segChains) {
    const s = t.segments.find((g) => g.id === id);
    if (!s?.fx) continue;
    applyFx(sc.r, s.fx, set);
    set(sc.gain.gain, s.fx.gain * segNormGain(s, t, sources));
  }
  set(ch.volume.gain, t.gain * normGain(t, sources));
  set(ch.mute.gain, isAudible(t, project, sources) ? 1 : 0);
}

/**
 * Create and schedule the sources for one track (one per segment, or one
 * looping source). `when` = context time matching timeline position `from`.
 */
export function scheduleTrack(ctx, ch, t, project, sources, duck, when, from) {
  const src = srcOf(t, sources);
  if (!src) return [];
  const span = trackSpan(t, project, sources);
  if (from >= span.end || span.len <= 0) return [];
  const at = (tl) => when + (tl - from); // timeline -> context time
  const out = [];
  // preview of a not-yet-processed track: raw buffer at `ts` x speed (see srcOf).
  // A segment with its own processing plays its own copy (same length).
  let ts = 1;
  const mk = (s) => {
    const sv = (s && srcOf(segView(t, s), sources)) || src;
    ts = sv.timeScale || 1;
    const n = ctx.createBufferSource(); n.buffer = sv.buffer; if (ts !== 1) n.playbackRate.value = ts; return n;
  };

  if (span.loop) {
    const s = span.seg;
    const into = Math.max(0, from - span.start);
    const node = mk(s);
    node.loop = true; node.loopStart = s.trimStart * ts; node.loopEnd = s.trimEnd * ts;
    node.start(Math.max(when, at(span.start)), (s.trimStart + (into % span.len)) * ts);
    node.stop(at(span.end));
    node.connect(s.fx ? segChain(ctx, ch, s, t, sources).input : ch.env);
    out.push(node);
  } else {
    const dur = srcDur(src);
    for (const s of liveSegs(t)) {
      let end = s.start + segLen(s);
      if (t.type !== 'voice' && t.loop?.mode === 'voice' && canCut(t)) end = Math.min(end, span.end); // cut at voice end
      if (from >= end) continue;
      const into = Math.max(0, from - s.start);
      const startAt = Math.max(when, at(s.start));
      const node = mk(s);
      // offset / duration are in buffer seconds
      node.start(startAt, (s.trimStart + into) * ts, (end - s.start - into) * ts);
      // 3 ms declick where the segment was cut out of the file
      const g = ctx.createGain();
      const t0 = at(s.start), t1 = at(end);
      if (s.trimStart > 0.001 && into < DECLICK) { g.gain.setValueAtTime(0, t0); g.gain.linearRampToValueAtTime(1, t0 + DECLICK); }
      if (s.trimEnd < dur - 0.001 || end < s.start + segLen(s)) { g.gain.setValueAtTime(1, Math.max(startAt, t1 - DECLICK)); g.gain.linearRampToValueAtTime(0, t1); }
      node.connect(g); g.connect(s.fx ? segChain(ctx, ch, s, t, sources).input : ch.env);
      out.push(node); ch.nodes.push(g);
    }
  }

  // automation (fades x ducking) aligned to the same clock
  const into = Math.max(0, from - span.start);
  const env = trackEnvelope(t, project, sources, duck);
  const sl = sliceEnvelope(env, Math.min(into, env.dur));
  const startAt = Math.max(when, at(span.start));
  ch.env.gain.cancelScheduledValues(0);
  ch.env.gain.setValueAtTime(sl.data[0], Math.max(0, startAt - 0.001));
  ch.env.gain.setValueCurveAtTime(sl.data, startAt, sl.dur);
  ch.sources.push(...out);
  return out;
}
const canCut = (t) => liveSegs(t).length === 1;

export function disposeChain(ch) {
  for (const s of ch.sources) { try { s.stop(); } catch (_) {} try { s.disconnect(); } catch (_) {} }
  for (const n of ch.nodes) { try { n.disconnect(); } catch (_) {} }
  ch.sources = []; ch.nodes = [];
}
