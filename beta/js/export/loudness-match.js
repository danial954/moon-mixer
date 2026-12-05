// Bring the mix to a LUFS target: render, measure, adjust the master gain,
// repeat once (the limiter can lower the result after a big boost).
import { renderMix } from '../audio/render.js';
import { integratedLoudness, mixKey } from '../audio/loudness.js';
import { AppError } from '../core/util.js';

export async function matchLoudness(store, { sampleRate = 48000, channels = 2, onProgress = () => {}, isCancelled = () => false } = {}) {
  const lo = store.project.master.loudness;
  let gain = 1, measured = null;
  for (let pass = 0; pass < 3; pass++) {
    const snap = store.snapshot();
    snap.master.loudness = { ...snap.master.loudness, enabled: true, gain };
    const { buffer } = await renderMix(snap, store.sources, { sampleRate, channels, isCancelled,
      onProgress: (p) => onProgress((pass + p) / 3) });
    measured = integratedLoudness(buffer);
    if (!isFinite(measured)) throw new AppError('صدای کافی برای اندازه‌گیری بلندی وجود ندارد.', 'loudness');
    const diff = lo.target - measured;
    if (Math.abs(diff) < 0.3) break;
    gain *= Math.pow(10, diff / 20);
    gain = Math.min(gain, 30); // +29.5 dB at most
  }
  onProgress(1);
  // a measurement, not an edit: no undo step
  Object.assign(store.project.master.loudness, { gain, measured: +measured.toFixed(1), key: mixKey(store.project) });
  store.emit('change', 'param');
  store.emit('saved-state-dirty');
  return { gain, measured };
}

/** Is the stored loudness gain still valid for the current mix? */
export const loudnessFresh = (project) => project.master.loudness.key === mixKey(project);
