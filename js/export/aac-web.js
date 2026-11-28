// M4A/AAC in the browser (iOS Safari / desktop browsers with an AAC
// encoder): WebCodecs AudioEncoder + mp4-muxer (MIT, vendor/mp4-muxer.js).
// The Android app uses MediaCodec instead (aac.js).
import { AppError, yieldUI } from '../core/util.js';
import { loadScript } from '../audio/decode.js';

export async function aacWebSupported(channels = 2, sampleRate = 48000, bitrate = 192000) {
  if (typeof AudioEncoder === 'undefined') return false;
  try {
    const r = await AudioEncoder.isConfigSupported({ codec: 'mp4a.40.2', sampleRate, numberOfChannels: channels, bitrate });
    return !!r.supported;
  } catch (_) { return false; }
}

export async function encodeAacWeb(buffer, sink, { bitrate = 192000 }, onProgress, isCancelled) {
  const C = buffer.numberOfChannels, sr = buffer.sampleRate, n = buffer.length;
  if (!(await aacWebSupported(C, sr, bitrate))) throw new AppError('این مرورگر رمزگذار AAC ندارد. MP3 یا OGG را انتخاب کنید.', 'unsupported');
  await loadScript('../../vendor/mp4-muxer.js');
  const { Muxer, ArrayBufferTarget } = window.Mp4Muxer;
  const target = new ArrayBufferTarget();
  const muxer = new Muxer({ target, audio: { codec: 'aac', numberOfChannels: C, sampleRate: sr }, fastStart: 'in-memory', firstTimestampBehavior: 'offset' });
  let failure = null;
  const enc = new AudioEncoder({ output: (chunk, meta) => muxer.addAudioChunk(chunk, meta), error: (e) => { failure = e; } });
  enc.configure({ codec: 'mp4a.40.2', sampleRate: sr, numberOfChannels: C, bitrate });
  const chans = []; for (let c = 0; c < C; c++) chans.push(buffer.getChannelData(c));
  const step = sr / 2;
  for (let i = 0; i < n; i += step) {
    if (failure) throw new AppError('خطای رمزگذار AAC', 'encode', String(failure));
    if (isCancelled()) { enc.close(); throw new AppError('لغو شد.', 'cancelled'); }
    const len = Math.min(step, n - i);
    const planar = new Float32Array(len * C);
    for (let c = 0; c < C; c++) planar.set(chans[c].subarray(i, i + len), c * len);
    const ad = new AudioData({ format: 'f32-planar', sampleRate: sr, numberOfFrames: len, numberOfChannels: C, timestamp: Math.round(i * 1e6 / sr), data: planar });
    enc.encode(ad); ad.close();
    while (enc.encodeQueueSize > 4) await new Promise((r) => setTimeout(r, 5));
    onProgress(Math.min(0.97, (i + len) / n));
    if ((i / step) % 8 === 0) await yieldUI();
  }
  await enc.flush(); enc.close();
  if (failure) throw new AppError('خطای رمزگذار AAC', 'encode', String(failure));
  muxer.finalize();
  await sink.write(new Uint8Array(target.buffer));
  onProgress(1);
}
