// Integrated loudness (ITU-R BS.1770-4 / EBU R128), in LUFS.
//  K-weighting (high shelf +4 dB @ ~1.5 kHz, then high-pass @ ~38 Hz),
//  400 ms blocks with 75% overlap, absolute gate -70 LUFS, relative gate -10 LU.
// Works on anything with numberOfChannels / sampleRate / length / getChannelData.

function biquad(x, b, a) {
  const y = new Float32Array(x.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = b[0] * x[i] + b[1] * x1 + b[2] * x2 - a[1] * y1 - a[2] * y2;
    x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v;
  }
  return y;
}

/** K-weighting filter coefficients for any sample rate (RBJ forms, BS.1770 parameters). */
export function kWeighting(sr) {
  // stage 1: high shelf
  let G = 3.999843853973347, Q = 0.7071752369554196, fc = 1681.974450955533;
  let A = Math.pow(10, G / 40), w = 2 * Math.PI * fc / sr, cs = Math.cos(w), al = Math.sin(w) / (2 * Q), sA = Math.sqrt(A);
  let a0 = (A + 1) - (A - 1) * cs + 2 * sA * al;
  const shelf = {
    b: [A * ((A + 1) + (A - 1) * cs + 2 * sA * al) / a0, -2 * A * ((A - 1) + (A + 1) * cs) / a0, A * ((A + 1) + (A - 1) * cs - 2 * sA * al) / a0],
    a: [1, 2 * ((A - 1) - (A + 1) * cs) / a0, ((A + 1) - (A - 1) * cs - 2 * sA * al) / a0],
  };
  // stage 2: high-pass (RLB)
  Q = 0.5003270373238773; fc = 38.13547087602444;
  w = 2 * Math.PI * fc / sr; cs = Math.cos(w); al = Math.sin(w) / (2 * Q); a0 = 1 + al;
  const hp = { b: [(1 + cs) / 2 / a0, -(1 + cs) / a0, (1 + cs) / 2 / a0], a: [1, -2 * cs / a0, (1 - al) / a0] };
  return [shelf, hp];
}

export function integratedLoudness(buf) {
  const sr = buf.sampleRate, C = buf.numberOfChannels, n = buf.length;
  const [shelf, hp] = kWeighting(sr);
  const block = Math.round(0.4 * sr), step = Math.round(0.1 * sr);
  if (n < block) return -Infinity;
  const nBlocks = Math.floor((n - block) / step) + 1;
  const power = new Float64Array(nBlocks); // channel-summed mean square per block
  for (let c = 0; c < C; c++) {
    const z = biquad(biquad(buf.getChannelData(c), shelf.b, shelf.a), hp.b, hp.a);
    // prefix sums of squares for fast block sums
    const ps = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) ps[i + 1] = ps[i] + z[i] * z[i];
    const g = C > 3 && c >= 3 ? 1.41 : 1; // surround weights (not used for mono/stereo)
    for (let j = 0; j < nBlocks; j++) power[j] += g * (ps[j * step + block] - ps[j * step]) / block;
  }
  const L = (p) => -0.691 + 10 * Math.log10(p);
  const abs = [];
  for (const p of power) if (p > 0 && L(p) > -70) abs.push(p);
  if (!abs.length) return -Infinity;
  const rel = L(abs.reduce((s, p) => s + p, 0) / abs.length) - 10;
  const gated = abs.filter((p) => L(p) > rel);
  if (!gated.length) return -Infinity;
  return L(gated.reduce((s, p) => s + p, 0) / gated.length);
}

export const LOUDNESS_PRESETS = [
  { value: -16, label: 'پادکست / پیام صوتی (-16)' },
  { value: -14, label: 'شبکه‌های اجتماعی (-14)' },
  { value: -23, label: 'استاندارد پخش EBU (-23)' },
];

/**
 * Key of everything that changes the mix sound (not export format / names),
 * so a measured loudness gain can be marked out of date after edits.
 */
export function mixKey(project) {
  const p = JSON.parse(JSON.stringify(project));
  delete p.export; delete p.name; delete p.updated; delete p.created; delete p.script;
  if (p.master?.loudness) p.master.loudness = { enabled: p.master.loudness.enabled, target: p.master.loudness.target };
  let h = 0; const s = JSON.stringify(p);
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return String(h);
}
