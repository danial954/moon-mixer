// Builds the Web Audio graph for a project. Used by BOTH the live Player
// (AudioContext) and the exporter (OfflineAudioContext), so what you hear is
// what you export.
//
//  track: segment sources (+3 ms declick at cuts) -> env(fades x ducking)
//         -> [HPF] -> [LPF] -> [hum notches] -> [noise gate] -> EQ(3 band)
//         -> [compressor -> makeup] -> [stereo width] -> [delay] -> [reverb]
//         -> volume(gain x normalize) -> mute -> master.input
//  master: input(gain) -> [look-ahead peak limiter, AudioWorklet] -> output
import { isAudible, trackSpan, trackEnvelope, sliceEnvelope, liveSegs, segLen, srcOf, srcDur, normGain } from './timing.js';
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
const DECLICK = 0.003;

export function buildMaster(ctx, project, { report = false, workletReady = true } = {}) {
  const input = ctx.createGain();
  const m = project.master;
  input.gain.value = m.muted ? 0 : m.gain;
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
  master.input.gain.setTargetAtTime(m.muted ? 0 : m.gain, ctx.currentTime, 0.015);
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

export function buildTrackChain(ctx, t, project, sources, dest, { workletReady = true } = {}) {
  const nodes = [];
  const mk = (n) => { nodes.push(n); return n; };
  const chain = { id: t.id, nodes, sources: [] };
  const env = (chain.env = mk(ctx.createGain()));
  let last = env;
  const link = (n) => { last.connect(n); last = n; return n; };

  if (t.hp?.enabled) { chain.hp = link(mk(ctx.createBiquadFilter())); chain.hp.type = 'highpass'; chain.hp.Q.value = 0.707; }
  if (t.lp?.enabled) { chain.lp = link(mk(ctx.createBiquadFilter())); chain.lp.type = 'lowpass'; chain.lp.Q.value = 0.707; }
  if (t.hum?.enabled) {
    for (let k = 1; k <= 4; k++) {
      const n = link(mk(ctx.createBiquadFilter()));
      n.type = 'notch'; n.frequency.value = t.hum.freq * k; n.Q.value = 30;
    }
  }
  if (t.gate?.enabled && workletReady) {
    chain.gate = link(mk(new AudioWorkletNode(ctx, 'noise-gate', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2], channelCount: 2, channelCountMode: 'explicit' })));
  }
  chain.low = link(mk(ctx.createBiquadFilter())); chain.low.type = 'lowshelf'; chain.low.frequency.value = 120;
  chain.mid = link(mk(ctx.createBiquadFilter())); chain.mid.type = 'peaking'; chain.mid.frequency.value = 1000; chain.mid.Q.value = 0.9;
  chain.high = link(mk(ctx.createBiquadFilter())); chain.high.type = 'highshelf'; chain.high.frequency.value = 6000;
  if (t.comp.enabled) {
    chain.comp = link(mk(ctx.createDynamicsCompressor()));
    chain.makeup = link(mk(ctx.createGain()));
  }
  if (t.width?.enabled) {
    const inG = link(mk(ctx.createGain()));
    inG.channelCount = 2; inG.channelCountMode = 'explicit';
    const sp = mk(ctx.createChannelSplitter(2)), mg = mk(ctx.createChannelMerger(2));
    inG.connect(sp);
    const g = {};
    for (const [k, i, o] of [['LL', 0, 0], ['RL', 1, 0], ['LR', 0, 1], ['RR', 1, 1]]) {
      g[k] = mk(ctx.createGain()); sp.connect(g[k], i); g[k].connect(mg, 0, o);
    }
    chain.width = g; last = mg;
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
  if (t.delay?.enabled) {
    chain.delayWet = wetDry((input, wet) => {
      const d = (chain.delayNode = mk(ctx.createDelay(2)));
      const fb = (chain.delayFb = mk(ctx.createGain()));
      input.connect(d); d.connect(fb); fb.connect(d); d.connect(wet);
    });
  }
  if (t.reverb?.enabled) {
    chain.reverbWet = wetDry((input, wet) => {
      const pre = mk(ctx.createDelay(1)); pre.delayTime.value = t.reverb.predelay;
      const conv = mk(ctx.createConvolver()); conv.normalize = true; conv.buffer = impulse(ctx, t.reverb.decay);
      input.connect(pre); pre.connect(conv); conv.connect(wet);
    });
  }
  chain.volume = link(mk(ctx.createGain()));
  chain.mute = link(mk(ctx.createGain()));
  chain.mute.connect(dest);
  applyTrackParams(chain, t, project, sources, ctx, true);
  return chain;
}

/** Real-time parameters (no rebuild needed). */
export function applyTrackParams(ch, t, project, sources, ctx, immediate = false) {
  const now = ctx.currentTime;
  const set = (param, v) => (immediate ? (param.value = v) : param.setTargetAtTime(v, now, 0.012));
  const eqOn = t.eq.enabled;
  set(ch.low.gain, eqOn ? t.eq.low : 0);
  set(ch.mid.gain, eqOn ? t.eq.mid : 0);
  set(ch.high.gain, eqOn ? t.eq.high : 0);
  if (ch.hp) set(ch.hp.frequency, t.hp.freq);
  if (ch.lp) set(ch.lp.frequency, t.lp.freq);
  if (ch.gate) {
    const P = ch.gate.parameters;
    P.get('threshold').value = t.gate.threshold; P.get('attack').value = t.gate.attack;
    P.get('hold').value = t.gate.hold; P.get('release').value = t.gate.release; P.get('range').value = t.gate.range;
  }
  if (ch.comp) {
    ch.comp.threshold.value = t.comp.threshold;
    ch.comp.ratio.value = t.comp.ratio;
    ch.comp.attack.value = t.comp.attack;
    ch.comp.release.value = t.comp.release;
    ch.comp.knee.value = 6;
    set(ch.makeup.gain, dbToGain(t.comp.makeup));
  }
  if (ch.width) {
    const w = t.width.amount, a = (1 + w) / 2, b = (1 - w) / 2;
    set(ch.width.LL.gain, a); set(ch.width.RR.gain, a); set(ch.width.RL.gain, b); set(ch.width.LR.gain, b);
  }
  if (ch.delayWet) { set(ch.delayWet.gain, t.delay.mix); set(ch.delayNode.delayTime, t.delay.time); set(ch.delayFb.gain, Math.min(0.95, t.delay.feedback)); }
  if (ch.reverbWet) set(ch.reverbWet.gain, t.reverb.mix);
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
  // preview of a not-yet-processed track: raw buffer at `ts` x speed (see srcOf)
  const ts = src.timeScale || 1;
  const mk = () => { const n = ctx.createBufferSource(); n.buffer = src.buffer; if (ts !== 1) n.playbackRate.value = ts; return n; };

  if (span.loop) {
    const s = span.seg;
    const into = Math.max(0, from - span.start);
    const node = mk();
    node.loop = true; node.loopStart = s.trimStart * ts; node.loopEnd = s.trimEnd * ts;
    node.start(Math.max(when, at(span.start)), (s.trimStart + (into % span.len)) * ts);
    node.stop(at(span.end));
    node.connect(ch.env);
    out.push(node);
  } else {
    const dur = srcDur(src);
    for (const s of liveSegs(t)) {
      let end = s.start + segLen(s);
      if (t.type !== 'voice' && t.loop?.mode === 'voice' && canCut(t)) end = Math.min(end, span.end); // cut at voice end
      if (from >= end) continue;
      const into = Math.max(0, from - s.start);
      const startAt = Math.max(when, at(s.start));
      const node = mk();
      // offset / duration are in buffer seconds
      node.start(startAt, (s.trimStart + into) * ts, (end - s.start - into) * ts);
      // 3 ms declick where the segment was cut out of the file
      const g = ctx.createGain();
      const t0 = at(s.start), t1 = at(end);
      if (s.trimStart > 0.001 && into < DECLICK) { g.gain.setValueAtTime(0, t0); g.gain.linearRampToValueAtTime(1, t0 + DECLICK); }
      if (s.trimEnd < dur - 0.001 || end < s.start + segLen(s)) { g.gain.setValueAtTime(1, Math.max(startAt, t1 - DECLICK)); g.gain.linearRampToValueAtTime(0, t1); }
      node.connect(g); g.connect(ch.env);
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
