// M4A/AAC: PCM is streamed to Android's MediaCodec through the bridge.
import { toPcm16 } from './pcm.js';
import { yieldUI, AppError } from '../core/util.js';

export async function encodeAacNative(buffer, sink, onProgress, isCancelled) {
  const C = buffer.numberOfChannels, sr = buffer.sampleRate, n = buffer.length;
  const chans = []; for (let c = 0; c < C; c++) chans.push(buffer.getChannelData(c));
  const step = sr; // 1 s per call
  for (let i = 0; i < n; i += step) {
    if (isCancelled()) throw new AppError('لغو شد.', 'cancelled');
    const pcm = toPcm16(chans, i, Math.min(n, i + step));
    await sink.write(new Uint8Array(pcm.buffer)); // blocks while MediaCodec encodes
    onProgress(Math.min(1, (i + step) / n));
    await yieldUI();
  }
}
