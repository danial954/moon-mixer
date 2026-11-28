import { toPcm16 } from './pcm.js';
import { yieldUI, AppError } from '../core/util.js';

export async function encodeWav(buffer, sink, onProgress, isCancelled) {
  const C = buffer.numberOfChannels, sr = buffer.sampleRate, n = buffer.length;
  const dataBytes = n * C * 2;
  const h = new DataView(new ArrayBuffer(44));
  const str = (o, s) => [...s].forEach((ch, i) => h.setUint8(o + i, ch.charCodeAt(0)));
  str(0, 'RIFF'); h.setUint32(4, 36 + dataBytes, true); str(8, 'WAVE');
  str(12, 'fmt '); h.setUint32(16, 16, true); h.setUint16(20, 1, true); h.setUint16(22, C, true);
  h.setUint32(24, sr, true); h.setUint32(28, sr * C * 2, true); h.setUint16(32, C * 2, true); h.setUint16(34, 16, true);
  str(36, 'data'); h.setUint32(40, dataBytes, true);
  await sink.write(new Uint8Array(h.buffer));
  const chans = []; for (let c = 0; c < C; c++) chans.push(buffer.getChannelData(c));
  const step = sr * 2;
  for (let i = 0; i < n; i += step) {
    if (isCancelled()) throw new AppError('لغو شد.', 'cancelled');
    const pcm = toPcm16(chans, i, Math.min(n, i + step));
    await sink.write(new Uint8Array(pcm.buffer));
    onProgress(Math.min(1, (i + step) / n));
    await yieldUI();
  }
}
