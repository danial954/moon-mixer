// Opus fallback for browsers without WebCodecs AudioEncoder (e.g. older iOS
// Safari): libopus compiled to WebAssembly (opus-recorder, MIT, vendor/opus).
// Its Ogg pages declare pre-skip 3840 and a short final granule, which would
// shift / truncate the audio — so we extract the raw Opus packets and re-mux
// them with our own Ogg writer using the measured true encoder delay.
import { AppError, yieldUI } from '../core/util.js';
import { muxOgg } from './opus.js';

export const WASM_OPUS_DELAY = 336; // samples @48k (libopus lookahead + resampler), measured with an impulse

/** Samples in one Opus packet, from its TOC byte (RFC 6716 §3.1). */
export function opusPacketSamples(p) {
  if (!p.length) return 0;
  const toc = p[0], config = toc >> 3;
  let frame;
  if (config < 12) frame = [480, 960, 1920, 2880][config & 3];          // SILK 10/20/40/60 ms
  else if (config < 16) frame = [480, 960][config & 1];                 // hybrid 10/20 ms
  else frame = [120, 240, 480, 960][config & 3];                        // CELT 2.5/5/10/20 ms
  const code = toc & 3;
  const count = code === 0 ? 1 : code === 3 ? (p[1] & 0x3f) : 2;
  return frame * count;
}

/** Split concatenated Ogg pages back into packets (skips the 2 header packets). */
function packetsFromPages(pages) {
  const out = [];
  let cur = [];
  for (const pg of pages) {
    const nseg = pg[26];
    let off = 27 + nseg;
    for (let i = 0; i < nseg; i++) {
      const l = pg[27 + i];
      cur.push(pg.subarray(off, off + l));
      off += l;
      if (l < 255) {
        let n = 0; for (const c of cur) n += c.length;
        const pkt = new Uint8Array(n); let k = 0;
        for (const c of cur) { pkt.set(c, k); k += c.length; }
        out.push(pkt); cur = [];
      }
    }
  }
  return out.slice(2).filter((p) => p.length); // drop OpusHead / OpusTags
}

export async function encodeOpusWasm(buffer, sink, { bitrate = 64000, voice = false }, onProgress, isCancelled) {
  if (buffer.sampleRate !== 48000) throw new AppError('Opus نیاز به نرخ نمونه 48kHz دارد.', 'config');
  const C = buffer.numberOfChannels, n = buffer.length;
  let w;
  try { w = new Worker(new URL('../../vendor/opus/encoderWorker.min.js', import.meta.url)); }
  catch (e) { throw new AppError('موتور Opus بارگذاری نشد.', 'engine', String(e)); }
  const pages = [];
  let readyRes, doneRes, fail;
  const ready = new Promise((r) => (readyRes = r)), done = new Promise((r) => (doneRes = r));
  w.onmessage = (e) => {
    const d = e.data;
    if (d && d.page) { pages.push(new Uint8Array(d.page)); return; }
    if (d && d.message === 'ready') readyRes();
    if (d && d.message === 'done') doneRes();
  };
  w.onerror = (e) => { fail = e.message || 'worker error'; readyRes(); doneRes(); };
  try {
    w.postMessage({ command: 'init', encoderSampleRate: 48000, originalSampleRate: 48000, numberOfChannels: C,
      encoderApplication: voice ? 2048 : 2049, encoderBitRate: bitrate, encoderComplexity: 10,
      resampleQuality: 3, maxFramesPerPage: 40, streamPages: true });
    await ready;
    if (fail) throw new AppError('موتور Opus خطا داد.', 'engine', fail);
    w.postMessage({ command: 'getHeaderPages' });
    const chans = []; for (let c = 0; c < C; c++) chans.push(buffer.getChannelData(c));
    const step = 4800 * 10; // 1 s
    for (let i = 0; i < n; i += step) {
      if (isCancelled()) throw new AppError('لغو شد.', 'cancelled');
      w.postMessage({ command: 'encode', buffers: chans.map((ch) => ch.slice(i, Math.min(n, i + step))) });
      onProgress(Math.min(0.95, (i + step) / n));
      if ((i / step) % 4 === 3) await yieldUI();
    }
    // flush the encoder's look-ahead with silence (trimmed again by the end granule)
    const pad = new Float32Array(WASM_OPUS_DELAY + 1920);
    w.postMessage({ command: 'encode', buffers: chans.map(() => pad.slice()) });
    w.postMessage({ command: 'done' });
    await done;
    if (fail) throw new AppError('خطای رمزگذار Opus', 'encode', fail);
  } finally {
    w.terminate();
  }
  const packets = packetsFromPages(pages).map((data) => ({ data, samples: opusPacketSamples(data) }));
  if (!packets.length) throw new AppError('رمزگذار Opus خروجی تولید نکرد.', 'encode');
  await muxOgg(packets, { channels: C, preSkip: WASM_OPUS_DELAY, totalSamples: n }, sink);
  onProgress(1);
}
