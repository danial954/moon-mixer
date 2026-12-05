// Import: validate -> decode -> analyse (waveform peaks + RMS for ducking).
import { AppError, extOf, yieldUI } from '../core/util.js';

export const DECODE_RATE = 48000;   // all sources are decoded/resampled to this
export const PEAK_RATE = 200;       // waveform buckets per second
export const RMS_RATE = 100;        // loudness frames per second (ducking)
// iOS Safari gives web pages much less memory: warn earlier there
const IOS = typeof navigator !== 'undefined' && (/iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));
export const WARN_BYTES = (IOS ? 20 : 60) * 1048576;
export const MAX_BYTES = 300 * 1048576;

const KNOWN = ['mp3', 'm4a', 'aac', 'mp4', 'wav', 'ogg', 'oga', 'opus', 'flac', 'webm', '3gp', 'amr'];

export function checkFile(file) {
  if (!file || !file.size) throw new AppError('فایل خالی است یا خوانده نشد.', 'empty');
  if (file.size > MAX_BYTES) throw new AppError('فایل بیش از حد بزرگ است (حداکثر ۳۰۰ مگابایت).', 'too-big');
  const ext = extOf(file.name);
  const looksAudio = (file.type || '').startsWith('audio/') || KNOWN.includes(ext) || file.type === 'application/ogg';
  return { ext, looksAudio, big: file.size > WARN_BYTES };
}

/**
 * Decode a File/Blob into an AudioBuffer at DECODE_RATE and analyse it.
 * Rough decoded size: duration * 48000 * 4 bytes * channels.
 */
export async function decodeFile(file, onStage = () => {}) {
  const info = checkFile(file);
  onStage('reading');
  const bytes = await file.arrayBuffer();
  onStage('decoding');
  let buffer;
  try {
    if (globalThis.__forceWasmDecode && /ogg|oga|opus/.test(info.ext)) throw new Error('forced');
    const ctx = new OfflineAudioContext(1, 1, DECODE_RATE);
    buffer = await ctx.decodeAudioData(bytes);
  } catch (e) {
    // Browsers without Ogg support (older iOS Safari): WebAssembly decoders
    try { buffer = await decodeOggWasm(new Uint8Array(await file.arrayBuffer())); } catch (_) { buffer = null; }
    if (!buffer) throw new AppError(
      info.looksAudio ? 'فایل خراب است یا کدک آن پشتیبانی نمی‌شود.' : 'این فایل صوتی نیست یا فرمت آن پشتیبانی نمی‌شود.',
      'decode', String(e && e.message || e));
  }
  if (!buffer || buffer.duration < 0.02) throw new AppError('فایل صدای قابل‌پخشی ندارد.', 'empty-audio');
  onStage('analysing');
  const { peaks, rms } = await analyse(buffer);
  const meta = {
    name: file.name || 'audio',
    size: file.size,
    mime: file.type || '',
    format: (info.ext || (file.type || '').split('/')[1] || '?').toUpperCase(),
    duration: buffer.duration,
    sampleRate: buffer.sampleRate,
    channels: buffer.numberOfChannels,
  };
  return { buffer, peaks, peakRate: PEAK_RATE, rms, rmsRate: RMS_RATE, meta };
}

/** Max-abs peaks (waveform) and RMS dBFS (ducking), computed in slices. */
export async function analyse(buffer) {
  const sr = buffer.sampleRate;
  const chans = [];
  for (let c = 0; c < buffer.numberOfChannels; c++) chans.push(buffer.getChannelData(c));
  const len = buffer.length;
  const pStep = sr / PEAK_RATE, rStep = sr / RMS_RATE;
  const peaks = new Float32Array(Math.ceil(len / pStep));
  const rms = new Float32Array(Math.ceil(len / rStep));
  const SLICE = sr * 20; // ~20 s of audio per UI yield
  for (let s0 = 0; s0 < len; s0 += SLICE) {
    const s1 = Math.min(len, s0 + SLICE);
    for (const ch of chans) {
      for (let i = s0; i < s1; i++) {
        const v = ch[i];
        const a = v < 0 ? -v : v;
        const pi = (i / pStep) | 0;
        if (a > peaks[pi]) peaks[pi] = a;
        rms[(i / rStep) | 0] += v * v;
      }
    }
    await yieldUI();
  }
  const norm = rStep * chans.length;
  for (let i = 0; i < rms.length; i++) {
    const m = rms[i] / norm;
    rms[i] = m > 1e-12 ? 10 * Math.log10(m) : -120;
  }
  return { peaks, rms };
}

// ------------------------------------------------------- Ogg WASM fallback
const scripts = new Map();
export function loadScript(rel) {
  const url = new URL(rel, import.meta.url).href;
  if (!scripts.has(url)) {
    scripts.set(url, new Promise((res, rej) => {
      const el = document.createElement('script');
      el.src = url; el.onload = res; el.onerror = () => { scripts.delete(url); rej(new Error('load ' + rel)); };
      document.head.appendChild(el);
    }));
  }
  return scripts.get(url);
}

/** Decode Ogg Opus / Ogg Vorbis with wasm-audio-decoders, resampled to DECODE_RATE. Returns null if not Ogg. */
export async function decodeOggWasm(u8) {
  if (u8.length < 64 || String.fromCharCode(u8[0], u8[1], u8[2], u8[3]) !== 'OggS') return null;
  const b0 = 27 + u8[26]; // first packet after the segment table
  const head = String.fromCharCode(...u8.subarray(b0, b0 + 8));
  let dec;
  if (head.startsWith('OpusHead')) {
    await loadScript('../../vendor/decoders/ogg-opus-decoder.min.js');
    dec = new window['ogg-opus-decoder'].OggOpusDecoder();
  } else if (head.slice(1, 7) === 'vorbis') {
    await loadScript('../../vendor/decoders/ogg-vorbis-decoder.min.js');
    dec = new window['ogg-vorbis-decoder'].OggVorbisDecoder();
  } else return null;
  await dec.ready;
  const r = await dec.decodeFile(u8);
  dec.free && dec.free();
  if (!r || !r.samplesDecoded) return null;
  const C = r.channelData.length, len = r.samplesDecoded;
  const src = new AudioBuffer({ length: len, numberOfChannels: C, sampleRate: r.sampleRate });
  r.channelData.forEach((d, c) => src.copyToChannel(d.subarray(0, len), c));
  if (r.sampleRate === DECODE_RATE) return src;
  const off = new OfflineAudioContext(C, Math.ceil(len * DECODE_RATE / r.sampleRate), DECODE_RATE);
  const node = off.createBufferSource(); node.buffer = src; node.connect(off.destination); node.start();
  return off.startRendering();
}
