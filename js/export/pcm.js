// Float32 planar -> 16-bit interleaved PCM, with TPDF dither.
export function toPcm16(chans, from, to) {
  const n = to - from, C = chans.length;
  const out = new Int16Array(n * C);
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < C; c++) {
      let v = chans[c][from + i] * 32767 + (Math.random() - Math.random());
      v = v > 32767 ? 32767 : v < -32768 ? -32768 : v;
      out[i * C + c] = v;
    }
  }
  return out;
}
