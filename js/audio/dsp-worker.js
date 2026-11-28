// Offline DSP worker (classic worker). Non-destructive: produces a processed
// copy of a source that preview AND export then play.
//  1) noise reduction  — STFT spectral gating with a noise profile taken from
//                        the quietest frames of the file
//  2) speed / pitch    — WSOLA time-stretch (pitch preserved) + cubic resample
// in:  {channels: Float32Array[], sr, denoise:{enabled,strength}, speed, pitch}
// out: {type:'progress', p} … {type:'done', channels} | {type:'error', message}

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
    const { channels, sr, denoise: dn, speed = 1, pitch = 0 } = e.data;
    let chans = channels;
    const steps = (dn?.enabled ? 1 : 0) + (speed !== 1 || pitch !== 0 ? 1 : 0);
    let step = 0;
    if (dn?.enabled) {
      chans = chans.map((ch, i) => { progressBase = (i / chans.length) / steps; progressSpan = 1 / chans.length / steps; return denoise(ch, dn.strength, report); });
      step++;
    }
    if (speed !== 1 || pitch !== 0) {
      const p = Math.pow(2, pitch / 12);
      const r = p / speed;
      progressBase = step / steps; progressSpan = 0.9 / steps;
      if (Math.abs(r - 1) > 1e-4) chans = wsola(chans, sr, r, report);
      if (Math.abs(p - 1) > 1e-4) chans = chans.map((c) => resample(c, p));
    }
    postMessage({ type: 'done', channels: chans }, chans.map((c) => c.buffer));
  } catch (err) {
    postMessage({ type: 'error', message: String(err && err.message || err) });
  }
};
