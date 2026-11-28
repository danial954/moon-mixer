import { AppError } from '../core/util.js';

/** Starts the MP3 worker ("Loading engine" stage). */
export function loadMp3Engine(channels, sampleRate, kbps) {
  return new Promise((resolve, reject) => {
    let w;
    try { w = new Worker(new URL('./mp3-worker.js', import.meta.url)); }
    catch (e) { reject(new AppError('موتور MP3 بارگذاری نشد.', 'engine', String(e))); return; }
    w.onerror = (e) => reject(new AppError('موتور MP3 بارگذاری نشد.', 'engine', e.message));
    w.onmessage = (e) => {
      if (e.data.type === 'ready') resolve(w);
      else if (e.data.type === 'error') reject(new AppError('خطای موتور MP3', 'engine', e.data.message));
    };
    w.postMessage({ type: 'init', channels, sampleRate, kbps });
  });
}

export async function encodeMp3(worker, buffer, sink, onProgress, isCancelled) {
  const C = buffer.numberOfChannels, sr = buffer.sampleRate, n = buffer.length;
  const L = buffer.getChannelData(0), R = C > 1 ? buffer.getChannelData(1) : null;
  const ask = (msg, transfer) => new Promise((res, rej) => {
    worker.onmessage = (e) => {
      if (e.data.type === 'error') rej(new AppError('خطای رمزگذاری MP3', 'encode', e.data.message));
      else res(e.data);
    };
    worker.onerror = (e) => rej(new AppError('خطای رمزگذاری MP3', 'encode', e.message));
    worker.postMessage(msg, transfer);
  });
  const parts = []; // MP3 is small; buffered so the Info/LAME header can be written first
  try {
    const step = 1152 * 64; // ~1.5 s
    for (let i = 0; i < n; i += step) {
      if (isCancelled()) throw new AppError('لغو شد.', 'cancelled');
      const left = L.slice(i, Math.min(n, i + step));
      const right = R ? R.slice(i, Math.min(n, i + step)) : null;
      const r = await ask({ type: 'data', left, right }, right ? [left.buffer, right.buffer] : [left.buffer]);
      if (r.data.length) parts.push(r.data);
      onProgress(Math.min(1, (i + step) / n));
    }
    const fin = await ask({ type: 'flush' });
    if (fin.data.length) parts.push(fin.data);
    const info = lameInfoFrame(parts, n, sr, C);
    if (info) await sink.write(info);
    for (const p of parts) await sink.write(p);
  } finally {
    worker.terminate();
  }
}

// ---------------------------------------------------------------------------
// Xing "Info" + LAME tag frame carrying encoder delay / padding, so gapless
// decoders (FFmpeg/Chrome/Android) drop LAME's 576+529 sample start delay and
// the file starts exactly at 0:00 like the preview.
const BITRATES = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const RATES = { 44100: 0, 48000: 1, 32000: 2 };
export const LAME_ENC_DELAY = 576;

function countFrames(parts) {
  // concatenate lazily: frame headers can straddle chunk borders
  let total = 0; for (const p of parts) total += p.length;
  const all = new Uint8Array(total); let k = 0;
  for (const p of parts) { all.set(p, k); k += p.length; }
  let i = 0, frames = 0;
  while (i + 4 <= all.length) {
    if (all[i] !== 0xff || (all[i + 1] & 0xe0) !== 0xe0) { i++; continue; }
    const br = BITRATES[all[i + 2] >> 4], sri = (all[i + 2] >> 2) & 3, pad = (all[i + 2] >> 1) & 1;
    const sr = [44100, 48000, 32000][sri];
    if (!br || !sr) { i++; continue; }
    i += Math.floor((144000 * br) / sr) + pad;
    frames++;
  }
  return { frames, bytes: total };
}

export function lameInfoFrame(parts, samples, sr, channels) {
  if (!(sr in RATES)) return null;
  const { frames, bytes } = countFrames(parts);
  const bi = BITRATES.indexOf(128);
  const size = Math.floor((144000 * 128) / sr);
  const f = new Uint8Array(size);
  f[0] = 0xff; f[1] = 0xfb; f[2] = (bi << 4) | (RATES[sr] << 2); f[3] = channels === 1 ? 0xc0 : 0x40;
  let o = 4 + (channels === 1 ? 17 : 32);
  const dv = new DataView(f.buffer);
  f.set([0x49, 0x6e, 0x66, 0x6f], o); o += 4;          // "Info" (CBR)
  dv.setUint32(o, 0x03); o += 4;                       // frames + bytes present
  dv.setUint32(o, frames); o += 4;
  dv.setUint32(o, bytes + size); o += 4;
  f.set([...'LAME3.100'].map((c) => c.charCodeAt(0)), o); o += 9;
  o += 1 + 1 + 4 + 2 + 2 + 1 + 1;                     // rev/vbr, lowpass, peak, gains, flags, abr
  const padding = Math.max(0, frames * 1152 - LAME_ENC_DELAY - samples);
  const v = (LAME_ENC_DELAY << 12) | Math.min(4095, padding);
  f[o] = (v >> 16) & 0xff; f[o + 1] = (v >> 8) & 0xff; f[o + 2] = v & 0xff;
  return f;
}
