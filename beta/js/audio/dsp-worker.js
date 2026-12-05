// Offline DSP worker (classic worker). Non-destructive: produces a processed
// copy of a source that preview AND export then play.
//  1) noise reduction  — STFT spectral gating with a noise profile taken from
//                        the quietest frames of the file
//  2) breath reduction — finds breaths between phrases and turns them down
//  3) pitch smoothing  — YIN pitch track + TD-PSOLA: removes wobble / jitter
//                        of the pitch, keeps the melody (not autotune)
//  4) speed / pitch    — WSOLA time-stretch (pitch preserved) + cubic resample
// Steps 1-3 keep the length, so segment positions stay valid.
// in:  {channels: Float32Array[], sr, denoise:{enabled,strength},
//       breath:{enabled,reduce}, smooth:{enabled,strength}, speed, pitch}
// out: {type:'progress', p} … {type:'done', channels, info} | {type:'error', message}

let progressBase = 0, progressSpan = 1;
const report = (p) => postMessage({ type: 'progress', p: progressBase + progressSpan * Math.min(1, p) });

// ------------------------------------------------------------------ FFT ----
function makeFFT(n) {
  const rev = new Uint32Array(n), bits = Math.log2(n);
  for (let i = 0; i < n; i++) { let r = 0; for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b); rev[i] = r; }
  const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos(-2 * Math.PI * i / n); sin[i] = Math.sin(-2 * Math.PI * i / n); }
  return function fft(re, im, inverse) {
    for (let i = 0; i < n; i++) { const j = rev[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1, step = n / size;
      for (let i = 0; i < n; i += size) {
        for (let j = 0, k = 0; j < half; j++, k += step) {
          const wr = cos[k], wi = inverse ? -sin[k] : sin[k];
          const a = i + j, b = a + half;
          const tr = re[b] * wr - im[b] * wi, ti = re[b] * wi + im[b] * wr;
          re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        }
      }
    }
    if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
  };
}

// ------------------------------------------------------- noise reduction ----
function denoise(x, strength, onP) {
  const N = 2048, H = 512, B = N / 2 + 1, L = x.length;
  const fft = makeFFT(N);
  const win = new Float64Array(N);
  for (let i = 0; i < N; i++) win[i] = Math.sqrt(0.5 - 0.5 * Math.cos(2 * Math.PI * i / N)); // sqrt-hann
  const frames = Math.max(1, Math.ceil((L + N) / H));
  const at = (k) => k * H - N; // frame start (padded)
  // pass 1: frame energies -> quietest 15% define the noise profile
  const energy = new Float64Array(frames);
  for (let k = 0; k < frames; k++) {
    let e = 0; const s0 = at(k);
    for (let i = 0; i < N; i += 4) { const j = s0 + i; if (j >= 0 && j < L) e += x[j] * x[j]; }
    energy[k] = e;
  }
  const sorted = Float64Array.from(energy).sort();
  const lim = sorted[Math.floor(frames * 0.15)];
  const noise = new Float64Array(B); let nCount = 0;
  const re = new Float64Array(N), im = new Float64Array(N);
  const load = (k) => {
    const s0 = at(k);
    for (let i = 0; i < N; i++) { const j = s0 + i; re[i] = j >= 0 && j < L ? x[j] * win[i] : 0; im[i] = 0; }
    fft(re, im, false);
  };
  for (let k = 0; k < frames; k++) {
    if (energy[k] > lim || energy[k] === 0) continue;
    load(k);
    for (let b = 0; b < B; b++) noise[b] += Math.hypot(re[b], im[b]);
    nCount++;
  }
  if (!nCount) return x;
  for (let b = 0; b < B; b++) noise[b] /= nCount;
  // pass 2: spectral gating, smoothed in time and frequency
  const alpha = 1 + 2.5 * strength;
  const floor = Math.pow(10, -(6 + 24 * strength) / 20);
  const out = new Float32Array(L);
  const prevG = new Float64Array(B).fill(1), g = new Float64Array(B);
  for (let k = 0; k < frames; k++) {
    load(k);
    for (let b = 0; b < B; b++) {
      const mag = Math.hypot(re[b], im[b]) + 1e-12;
      g[b] = Math.max(floor, 1 - alpha * noise[b] / mag);
    }
    for (let b = 0; b < B; b++) {
      const sm = (g[Math.max(0, b - 1)] + 2 * g[b] + g[Math.min(B - 1, b + 1)]) / 4;
      const v = sm > prevG[b] ? sm : 0.5 * sm + 0.5 * prevG[b]; // fast open, slow close
      prevG[b] = v;
      re[b] *= v; im[b] *= v;
      if (b > 0 && b < N / 2) { re[N - b] = re[b]; im[N - b] = -im[b]; }
    }
    fft(re, im, true);
    const s0 = at(k);
    for (let i = 0; i < N; i++) { const j = s0 + i; if (j >= 0 && j < L) out[j] += re[i] * win[i] * 0.5; }
    if ((k & 255) === 0) onP(k / frames);
  }
  return out;
}

// ------------------------------------------------------------ WSOLA -------
/** Time-stretch all channels by `r` (output length = input * r), pitch kept. */
function wsola(chans, sr, r, onP) {
  const L = chans[0].length, C = chans.length;
  const N = 2 * Math.round(sr * 0.023), Hs = N / 2, Ha = Hs / r;
  const delta = Math.round(sr * 0.012);
  const guide = new Float32Array(L);
  for (const ch of chans) for (let i = 0; i < L; i++) guide[i] += ch[i] / C;
  const win = new Float32Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N);
  const outLen = Math.ceil(L * r) + N;
  const out = chans.map(() => new Float32Array(outLen));
  const wsum = new Float32Array(outLen);
  const g = (i) => (i >= 0 && i < L ? guide[i] : 0);
  let prev = 0;
  const frames = Math.ceil(L / Ha) + 1;
  for (let k = 0; k < frames; k++) {
    const ideal = Math.round(k * Ha);
    let pos = ideal;
    if (k > 0) {
      const cont = prev + Hs; // natural continuation of the previous frame
      let best = -Infinity;
      for (let d = -delta; d <= delta; d += 2) {
        const p = ideal + d;
        if (p < 0) continue;
        let c = 0;
        for (let i = 0; i < Hs; i += 4) c += g(cont + i) * g(p + i);
        if (c > best) { best = c; pos = p; }
      }
    }
    const o = k * Hs;
    if (o >= outLen) break;
    for (let c = 0; c < C; c++) {
      const src = chans[c], dst = out[c];
      for (let i = 0; i < N && o + i < outLen; i++) { const j = pos + i; if (j >= 0 && j < L) dst[o + i] += src[j] * win[i]; }
    }
    for (let i = 0; i < N && o + i < outLen; i++) wsum[o + i] += win[i];
    prev = pos;
    if ((k & 127) === 0) onP(k / frames);
  }
  const target = Math.round(L * r);
  return out.map((d) => {
    const res = new Float32Array(target);
    for (let i = 0; i < target; i++) res[i] = wsum[i] > 1e-3 ? d[i] / wsum[i] : 0;
    return res;
  });
}

const mono = (chans) => {
  if (chans.length === 1) return chans[0];
  const n = chans[0].length, m = new Float32Array(n);
  for (const c of chans) for (let i = 0; i < n; i++) m[i] += c[i] / chans.length;
  return m;
};
const pctl = (arr, q) => { const a = Float64Array.from(arr).sort(); return a[Math.min(a.length - 1, Math.max(0, Math.floor(q * (a.length - 1))))]; };

// ------------------------------------------------------- breath reduction ----
/**
 * Breath = a quiet, noise-like (not voiced, not hissy "s") sound of 0.12-0.9 s
 * that sits next to a pause. Returns regions [startSample, endSample].
 */
function findBreaths(x, sr, onP) {
  const N = 1024, hop = Math.round(sr * 0.01), fft = makeFFT(N), L = x.length;
  const nF = Math.max(0, Math.floor((L - N) / hop) + 1);
  const db = new Float32Array(nF), flat = new Float32Array(nF), cent = new Float32Array(nF), zc = new Float32Array(nF);
  const re = new Float64Array(N), im = new Float64Array(N), win = new Float64Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N);
  const binHz = sr / N, lo = Math.ceil(150 / binHz), hi = Math.min(N / 2, Math.floor(10000 / binHz));
  for (let f = 0; f < nF; f++) {
    const o = f * hop; let e = 0, z = 0;
    for (let i = 0; i < N; i++) { const v = x[o + i]; e += v * v; re[i] = v * win[i]; im[i] = 0; if (i && (v >= 0) !== (x[o + i - 1] >= 0)) z++; }
    db[f] = 10 * Math.log10(e / N + 1e-12); zc[f] = z / N;
    fft(re, im, false);
    let lg = 0, ar = 0, ws = 0, ps = 0;
    for (let k = lo; k <= hi; k++) { const pw = re[k] * re[k] + im[k] * im[k] + 1e-14; lg += Math.log(pw); ar += pw; ws += pw * k * binHz; ps += pw; }
    const nb = hi - lo + 1;
    flat[f] = Math.exp(lg / nb) / (ar / nb); cent[f] = ws / ps;
    if ((f & 255) === 0) onP(f / nF * 0.9);
  }
  if (nF < 20) return [];
  const loud = pctl(db, 0.95), floor = pctl(db, 0.1);
  const quiet = (f) => db[f] < Math.min(floor + 10, loud - 40);
  const cand = (f) => db[f] < loud - 14 && db[f] > floor + 5 && flat[f] > 0.05 && cent[f] > 500 && cent[f] < 4200;
  const out = [];
  for (let f = 0; f < nF;) {
    if (!cand(f)) { f++; continue; }
    let g = f, gap = 0;
    while (g + 1 < nF && (cand(g + 1) || (gap < 2 && g + 2 < nF && cand(g + 2)))) { if (!cand(g + 1)) gap++; g++; }
    const dur = (g - f + 1) * hop / sr;
    const near = (a, b) => { for (let k = Math.max(0, a); k <= Math.min(nF - 1, b); k++) if (quiet(k)) return true; return false; };
    const w = Math.round(0.12 * sr / hop);
    if (dur >= 0.12 && dur <= 0.9 && (near(f - w, f - 1) || near(g + 1, g + w))) out.push([f * hop, Math.min(L, g * hop + N)]);
    f = g + 1;
  }
  onP(1);
  return out;
}
function applyBreaths(chans, regions, sr, reduceDb) {
  const floor = Math.pow(10, -Math.abs(reduceDb) / 20), ramp = Math.round(0.02 * sr);
  for (const [a, b] of regions) {
    const n = b - a, r = Math.min(ramp, n >> 2);
    for (let i = 0; i < n; i++) {
      let w = 1; // 1 = fully reduced
      if (i < r) w = 0.5 - 0.5 * Math.cos(Math.PI * i / r); else if (i >= n - r) w = 0.5 - 0.5 * Math.cos(Math.PI * (n - 1 - i) / r);
      const g = 1 - w * (1 - floor);
      for (const c of chans) c[a + i] *= g;
    }
  }
}

// -------------------------------------------------------- pitch smoothing ----
/** YIN pitch track: period in samples per hop (0 = unvoiced). */
function yinTrack(x, sr, hop, onP) {
  const W = Math.round(sr * 0.03), tMin = Math.floor(sr / 500), tMax = Math.ceil(sr / 70);
  const nF = Math.max(0, Math.floor((x.length - W - tMax) / hop) + 1);
  const per = new Float32Array(nF), d = new Float64Array(tMax + 2);
  let e0 = 0; for (let i = 0; i < x.length; i++) e0 += x[i] * x[i];
  const gate = (e0 / Math.max(1, x.length)) * 0.02 * W; // ignore very quiet frames
  for (let f = 0; f < nF; f++) {
    const o = f * hop;
    let en = 0; for (let i = 0; i < W; i++) en += x[o + i] * x[o + i];
    if (en < gate) { per[f] = 0; continue; }
    let run = 0, best = 0;
    for (let t = 1; t <= tMax; t++) {
      let s = 0; for (let i = 0; i < W; i++) { const v = x[o + i] - x[o + i + t]; s += v * v; }
      run += s; d[t] = run > 0 ? s * t / run : 1;
    }
    for (let t = tMin; t <= tMax; t++) {
      if (d[t] < 0.15) { while (t + 1 <= tMax && d[t + 1] < d[t]) t++; best = t; break; }
    }
    if (best) { // parabolic refinement
      const a = d[best - 1], b = d[best], c = d[best + 1] ?? b, den = a - 2 * b + c;
      per[f] = best + (den ? 0.5 * (a - c) / den : 0);
    }
    if ((f & 127) === 0) onP(f / nF);
  }
  return per;
}
/**
 * Gentle smoothing: in each voiced run, the pitch (in cents) is pulled toward
 * its own moving average (~150 ms). strength 0..1. TD-PSOLA keeps length and
 * formants; unvoiced parts pass through unchanged.
 */
function smoothPitch(chans, sr, strength, onP) {
  const x = mono(chans), L = x.length;
  // pitch is tracked on a ~8 kHz copy (low-passed by a double box filter)
  const D = Math.max(1, Math.floor(sr / 8000)), dsr = sr / D;
  const xd = new Float32Array(Math.floor(L / D));
  { let acc = 0; const tmp = new Float32Array(L);
    for (let i = 0; i < L; i++) { acc += x[i] - (i >= D ? x[i - D] : 0); tmp[i] = acc / D; }
    acc = 0; for (let i = 0; i < L; i++) { acc += tmp[i] - (i >= D ? tmp[i - D] : 0); if (i % D === D - 1) xd[(i / D) | 0] = acc / D; } }
  const dhop = Math.max(1, Math.round(dsr * 0.005)), hop = dhop * D;
  const per = yinTrack(xd, dsr, dhop, (p) => onP(p * 0.6)).map((v) => v * D);
  const nF = per.length;
  // octave-jump cleanup: a single-frame jump > 600 cents is treated as unvoiced
  for (let f = 1; f + 1 < nF; f++) if (per[f] && per[f - 1] && per[f + 1] && Math.abs(1200 * Math.log2(per[f] / per[f - 1])) > 600 && Math.abs(1200 * Math.log2(per[f] / per[f + 1])) > 600) per[f] = 0;
  const ratio = new Float32Array(nF).fill(1); // pitch scale per frame (>1 = higher)
  const half = Math.round(0.075 * sr / hop);
  for (let f = 0; f < nF;) {
    if (!per[f]) { f++; continue; }
    let g = f; while (g + 1 < nF && per[g + 1]) g++;
    if (g - f >= 6) {
      const c = []; for (let k = f; k <= g; k++) c.push(-1200 * Math.log2(per[k]));
      for (let k = f; k <= g; k++) {
        let s = 0, n = 0; for (let j = Math.max(f, k - half); j <= Math.min(g, k + half); j++) { s += c[j - f]; n++; }
        const target = c[k - f] + (s / n - c[k - f]) * strength;
        let dc = target - c[k - f]; dc = Math.max(-150, Math.min(150, dc));
        // fade the correction in/out at the run edges (no clicks at voicing changes)
        const edge = Math.min(k - f, g - k, 8) / 8;
        ratio[k] = Math.pow(2, dc * edge / 1200);
      }
    }
    f = g + 1;
  }
  const off = Math.round(0.015 * dsr) * D; // YIN frame f analyses [f*hop, f*hop + 30 ms]
  const at = (i) => { const f = Math.min(nF - 1, Math.max(0, Math.round((i - off) / hop))); return nF ? f : -1; };
  const perAt = (i) => { const f = at(i); return f >= 0 && per[f] ? per[f] : 0; };
  // analysis marks: one period apart in voiced parts, 10 ms elsewhere
  const marks = [];
  for (let i = 0; i < L;) { marks.push(i); const p = perAt(i); i += Math.max(16, Math.round(p || sr * 0.01)); }
  const out = chans.map(() => new Float32Array(L)), wsum = new Float32Array(L);
  let k = 0;
  for (let ts = 0; ts < L;) {
    while (k + 1 < marks.length && Math.abs(marks[k + 1] - ts) <= Math.abs(marks[k] - ts)) k++;
    const a = marks[k], p = perAt(a), T = Math.max(16, Math.round(p || sr * 0.01));
    const r = p ? ratio[at(a)] : 1;
    for (let i = -T; i < T; i++) {
      const src = a + i, dst = ts + i;
      if (src < 0 || src >= L || dst < 0 || dst >= L) continue;
      const w = 0.5 + 0.5 * Math.cos(Math.PI * i / T);
      for (let c = 0; c < chans.length; c++) out[c][dst] += chans[c][src] * w;
      wsum[dst] += w;
    }
    ts += Math.max(8, Math.round(T / r));
    if ((ts & 0xffff) < T) onP(0.6 + 0.4 * ts / L);
  }
  for (let c = 0; c < out.length; c++) { const o = out[c]; for (let i = 0; i < L; i++) o[i] = wsum[i] > 1e-3 ? o[i] / wsum[i] : chans[c][i]; }
  return out;
}

/** Cubic (Catmull-Rom) resample: reads input at step `p` (p > 1 = higher pitch). */
function resample(x, p) {
  const n = Math.floor(x.length / p), out = new Float32Array(n), L = x.length;
  const at = (i) => x[i < 0 ? 0 : i >= L ? L - 1 : i];
  for (let i = 0; i < n; i++) {
    const t = i * p, k = Math.floor(t), f = t - k;
    const a = at(k - 1), b = at(k), c = at(k + 1), d = at(k + 2);
    out[i] = b + 0.5 * f * (c - a + f * (2 * a - 5 * b + 4 * c - d + f * (3 * (b - c) + d - a)));
  }
  return out;
}

onmessage = (e) => {
  try {
    const { channels, sr, denoise: dn, breath: br, smooth: sm, speed = 1, pitch = 0 } = e.data;
    let chans = channels;
    const info = {};
    const doSp = speed !== 1 || pitch !== 0;
    const steps = (dn?.enabled ? 1 : 0) + (br?.enabled ? 1 : 0) + (sm?.enabled ? 1 : 0) + (doSp ? 1 : 0);
    let step = 0;
    const stage = () => { progressBase = step / steps; progressSpan = 1 / steps; };
    if (dn?.enabled) {
      chans = chans.map((ch, i) => { progressBase = (i / chans.length) / steps; progressSpan = 1 / chans.length / steps; return denoise(ch, dn.strength, report); });
      step++;
    }
    if (br?.enabled) {
      stage();
      const regions = findBreaths(mono(chans), sr, report);
      applyBreaths(chans, regions, sr, br.reduce ?? 15);
      info.breaths = regions.length;
      step++;
    }
    if (sm?.enabled && sm.strength > 0) {
      stage();
      chans = smoothPitch(chans, sr, Math.min(1, sm.strength), report);
      step++;
    }
    if (doSp) {
      const p = Math.pow(2, pitch / 12);
      const r = p / speed;
      progressBase = step / steps; progressSpan = 0.9 / steps;
      if (Math.abs(r - 1) > 1e-4) chans = wsola(chans, sr, r, report);
      if (Math.abs(p - 1) > 1e-4) chans = chans.map((c) => resample(c, p));
    }
    postMessage({ type: 'done', channels: chans, info }, chans.map((c) => c.buffer));
  } catch (err) {
    postMessage({ type: 'error', message: String(err && err.message || err) });
  }
};
