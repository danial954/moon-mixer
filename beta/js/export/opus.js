// OGG/Opus: Opus packets from WebCodecs AudioEncoder (libopus inside Chromium /
// Android WebView), wrapped in an Ogg container by a small muxer (RFC 7845).
// Mono 48 kHz Opus-in-Ogg is the format Telegram uses for voice messages.
import { AppError, yieldUI } from '../core/util.js';

export async function opusSupported(channels = 1, bitrate = 64000) {
  if (typeof AudioEncoder === 'undefined') return false;
  try {
    const r = await AudioEncoder.isConfigSupported({ codec: 'opus', sampleRate: 48000, numberOfChannels: channels, bitrate });
    return !!r.supported;
  } catch (_) { return false; }
}

export async function encodeOpus(buffer, sink, { bitrate = 64000, voice = false }, onProgress, isCancelled) {
  if (buffer.sampleRate !== 48000) throw new AppError('Opus نیاز به نرخ نمونه 48kHz دارد.', 'config');
  if (globalThis.__forceWasmOpus || !(await opusSupported(buffer.numberOfChannels, bitrate))) {
    // no WebCodecs Opus (e.g. iOS Safari): libopus WebAssembly fallback
    const { encodeOpusWasm } = await import('./opus-wasm.js');
    return encodeOpusWasm(buffer, sink, { bitrate, voice }, onProgress, isCancelled);
  }

  const C = buffer.numberOfChannels, n = buffer.length;
  const packets = []; // {data: Uint8Array, samples: number}
  let description = null, failure = null;
  const enc = new AudioEncoder({
    output: (chunk, meta) => {
      if (meta && meta.decoderConfig && meta.decoderConfig.description && !description)
        description = new Uint8Array(meta.decoderConfig.description.buffer || meta.decoderConfig.description);
      const d = new Uint8Array(chunk.byteLength);
      chunk.copyTo(d);
      packets.push({ data: d, samples: Math.round((chunk.duration || 20000) * 48000 / 1e6) });
    },
    error: (e) => { failure = e; },
  });
  const config = { codec: 'opus', sampleRate: 48000, numberOfChannels: C, bitrate };
  config.opus = { frameDuration: 20000, complexity: 10 };
  if (voice) config.opus.signal = 'voice'; // hint only (ignored if unsupported)
  try { enc.configure(config); } catch (_) { delete config.opus.signal; enc.configure(config); }

  const chans = []; for (let c = 0; c < C; c++) chans.push(buffer.getChannelData(c));
  const step = 48000 / 2; // 0.5 s per AudioData
  for (let i = 0; i < n; i += step) {
    if (failure) throw new AppError('خطای رمزگذار Opus', 'encode', String(failure));
    if (isCancelled()) { enc.close(); throw new AppError('لغو شد.', 'cancelled'); }
    const len = Math.min(step, n - i);
    const planar = new Float32Array(len * C);
    for (let c = 0; c < C; c++) planar.set(chans[c].subarray(i, i + len), c * len);
    const ad = new AudioData({ format: 'f32-planar', sampleRate: 48000, numberOfFrames: len, numberOfChannels: C, timestamp: Math.round(i * 1e6 / 48000), data: planar });
    enc.encode(ad);
    ad.close();
    while (enc.encodeQueueSize > 4) await new Promise((r) => setTimeout(r, 5));
    onProgress(Math.min(0.97, (i + len) / n));
    if ((i / step) % 8 === 0) await yieldUI();
  }
  await enc.flush();
  enc.close();
  if (failure) throw new AppError('خطای رمزگذار Opus', 'encode', String(failure));
  if (!packets.length) throw new AppError('رمزگذار Opus خروجی تولید نکرد.', 'encode');

  let preSkip = 312;
  if (description && description.length >= 19 && String.fromCharCode(...description.slice(0, 8)) === 'OpusHead')
    preSkip = description[10] | (description[11] << 8);

  await muxOgg(packets, { channels: C, preSkip, totalSamples: n }, sink);
  onProgress(1);
}

// ------------------------------------------------------------- Ogg muxer ----
const CRC = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let k = 0; k < 8; k++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
    t[i] = r >>> 0;
  }
  return t;
})();
function crc32(bytes) {
  let c = 0;
  for (let i = 0; i < bytes.length; i++) c = ((c << 8) ^ CRC[((c >>> 24) ^ bytes[i]) & 0xff]) >>> 0;
  return c >>> 0;
}

export async function muxOgg(packets, { channels, preSkip, totalSamples }, sink) {
  const serial = (Math.random() * 0xffffffff) >>> 0;
  let seq = 0;
  const page = (pkts, granule, flags) => {
    const lacing = [];
    for (const p of pkts) {
      let l = p.length;
      while (l >= 255) { lacing.push(255); l -= 255; }
      lacing.push(l);
    }
    const bodyLen = pkts.reduce((a, p) => a + p.length, 0);
    const out = new Uint8Array(27 + lacing.length + bodyLen);
    const dv = new DataView(out.buffer);
    out.set([0x4f, 0x67, 0x67, 0x53], 0); // OggS
    out[4] = 0; out[5] = flags;
    dv.setUint32(6, granule % 0x100000000, true);
    dv.setUint32(10, Math.floor(granule / 0x100000000), true);
    dv.setUint32(14, serial, true);
    dv.setUint32(18, seq++, true);
    out[26] = lacing.length;
    out.set(lacing, 27);
    let k = 27 + lacing.length;
    for (const p of pkts) { out.set(p, k); k += p.length; }
    dv.setUint32(22, crc32(out), true);
    return out;
  };

  const head = new Uint8Array(19);
  const hv = new DataView(head.buffer);
  head.set([...'OpusHead'].map((c) => c.charCodeAt(0)), 0);
  head[8] = 1; head[9] = channels;
  hv.setUint16(10, preSkip, true);
  hv.setUint32(12, 48000, true);
  hv.setInt16(16, 0, true); head[18] = 0;
  await sink.write(page([head], 0, 0x02));

  const vendor = new TextEncoder().encode('Moon Audio Mixer (WebCodecs libopus)');
  const tags = new Uint8Array(8 + 4 + vendor.length + 4);
  const tv = new DataView(tags.buffer);
  tags.set([...'OpusTags'].map((c) => c.charCodeAt(0)), 0);
  tv.setUint32(8, vendor.length, true); tags.set(vendor, 12); tv.setUint32(12 + vendor.length, 0, true);
  await sink.write(page([tags], 0, 0x00));

  // data pages: up to ~1 s of audio or 255 lacing values per page
  const finalGranule = preSkip + totalSamples;
  let granule = 0, cur = [], segs = 0, curSamples = 0; // RFC 7845: counts pre-skip samples too
  const flush = async (last) => {
    if (!cur.length) return;
    const g = Math.min(granule, finalGranule); // granules must never pass the real end
    await sink.write(page(cur, g, last ? 0x04 : 0x00));
    cur = []; segs = 0; curSamples = 0;
  };
  // drop packets that start after the last real sample (encoder padding)
  let have = 0, keep = packets.length;
  for (let i = 0; i < packets.length; i++) { if (have >= finalGranule) { keep = i; break; } have += packets[i].samples; }
  const used = packets.slice(0, keep);
  for (let i = 0; i < used.length; i++) {
    const p = used[i];
    const need = Math.floor(p.data.length / 255) + 1;
    if (segs + need > 255 || curSamples >= 48000) await flush(false);
    cur.push(p.data); segs += need; curSamples += p.samples;
    granule += p.samples;
    if (i === used.length - 1) await flush(true);
  }
}
