// Offline render of the project with the SAME graph code as the Player.
import { AppError } from '../core/util.js';
import { hasAudio, isAudible, projectDuration, duckCurve, srcOf, variants } from './timing.js';
import { buildMaster, buildTrackChain, scheduleTrack, prepareContext, LIMITER_LOOKAHEAD } from './graph.js';

/**
 * @returns {Promise<{buffer: AudioBuffer, peak: number, duration: number}>}
 * onProgress(0..1) is driven by OfflineAudioContext.suspend() checkpoints, so
 * it reflects the real render position.
 */
export async function renderMix(project, sources, { sampleRate = 48000, channels = 2, onProgress = () => {}, isCancelled = () => false } = {}) {
  const duration = projectDuration(project, sources, true);
  if (!(duration > 0)) throw new AppError('هیچ ترک فعالی برای خروجی وجود ندارد.', 'empty');
  const needed = Math.ceil(duration * sampleRate);
  const pad = project.master.limiter.enabled ? Math.round(sampleRate * LIMITER_LOOKAHEAD) : 0;
  const length = needed + pad;
  const ctx = new OfflineAudioContext({ numberOfChannels: channels, length, sampleRate });

  const workletReady = await prepareContext(ctx);
  const master = buildMaster(ctx, project, { workletReady });
  if (master.limiterMissing) throw new AppError('لیمیتر روی این دستگاه پشتیبانی نمی‌شود (AudioWorklet). لیمیتر را در بخش مستر خاموش کنید.', 'limiter');
  master.output.connect(ctx.destination);
  const duck = project.ducking.enabled ? duckCurve(project, sources, Math.max(duration, 1)) : null;
  for (const t of project.tracks) {
    if (!hasAudio(t, sources) || !isAudible(t, project, sources)) continue;
    if (variants(t).some((v) => srcOf(v, sources)?.preview)) throw new AppError(`پردازش ترک «${t.name}» هنوز تمام نشده است؛ کمی صبر کنید و دوباره خروجی بگیرید.`, 'pending');
    const ch = buildTrackChain(ctx, t, project, sources, master.input, { workletReady });
    scheduleTrack(ctx, ch, t, project, sources, duck, 0, 0);
  }

  // progress checkpoints (suspend times must be on render-quantum boundaries)
  const steps = Math.min(100, Math.max(4, Math.ceil(duration)));
  let cancelled = false;
  for (let k = 1; k < steps; k++) {
    const frame = Math.floor((length * k) / steps / 128) * 128;
    if (frame <= 0 || frame >= length) continue;
    if (typeof ctx.suspend !== 'function') break; // e.g. older Safari: progress only at the end
    try {
      ctx.suspend(frame / sampleRate).then(() => {
        onProgress(frame / length);
        if (isCancelled()) cancelled = true;
        // An OfflineAudioContext cannot be aborted; we finish fast-forward and drop the result.
        ctx.resume();
      }).catch(() => {});
    } catch (_) { break; }
  }
  const rendered = await ctx.startRendering();
  if (cancelled || isCancelled()) throw new AppError('لغو شد.', 'cancelled');
  onProgress(1);
  // compensate the limiter look-ahead delay without copying the audio
  const buffer = master.latency ? new AudioView(rendered, master.latency, needed) : rendered;
  let peak = 0;
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const d = buffer.getChannelData(c);
    for (let i = 0; i < d.length; i++) { const v = d[i] < 0 ? -d[i] : d[i]; if (v > peak) peak = v; }
  }
  return { buffer, peak, duration };
}

/** Read-only window into an AudioBuffer (same interface the encoders use). */
export class AudioView {
  constructor(buf, offset, length) {
    this.buf = buf; this.offset = offset; this.length = length;
    this.sampleRate = buf.sampleRate; this.numberOfChannels = buf.numberOfChannels;
    this.duration = length / buf.sampleRate;
  }
  getChannelData(c) { return this.buf.getChannelData(c).subarray(this.offset, this.offset + this.length); }
}
