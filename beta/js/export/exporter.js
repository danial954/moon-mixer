// Export pipeline: validate -> render (same graph as preview) -> encode -> save.
// Stages are reported with real progress values.
import { AppError, fmtTime } from '../core/util.js';
import { renderMix } from '../audio/render.js';
import { projectDuration, isAudible } from '../audio/timing.js';
import { encodeWav } from './wav.js';
import { loadMp3Engine, encodeMp3 } from './mp3.js';
import { encodeOpus } from './opus.js';
import { encodeAacNative } from './aac.js';
import { matchLoudness, loudnessFresh } from './loudness-match.js';
import { integratedLoudness } from '../audio/loudness.js';
import { encodeAacWeb, aacWebSupported } from './aac-web.js';
import { openSink, openAacSink, isApp, saveResult, keepScreenOn } from '../platform.js';

export const FORMATS = {
  mp3:  { label: 'MP3',        ext: 'mp3', mime: 'audio/mpeg', bitrates: [128, 192, 256, 320], def: 192, rates: [44100, 48000] },
  m4a:  { label: 'M4A',        ext: 'm4a', mime: 'audio/mp4',  bitrates: [96, 128, 192, 256],  def: 192, rates: [44100, 48000], needsAac: true },
  opus: { label: 'OGG/Opus',   ext: 'ogg', mime: 'audio/ogg',  bitrates: [32, 48, 64, 96, 128], def: 64, rates: [48000] },
  wav:  { label: 'WAV',        ext: 'wav', mime: 'audio/wav',  bitrates: null, def: null, rates: [44100, 48000] },
};

export const STAGES = ['engine', 'prepare', 'render', 'encode', 'finalize'];

/** Telegram voice message preset: OGG/Opus, mono, 48 kHz, 64 kbps. */
export const TELEGRAM_VOICE = { format: 'opus', channels: 1, sampleRate: 48000, bitrate: 64 };

export function normalizeSettings(s) {
  const f = FORMATS[s.format] || FORMATS.mp3;
  const out = { ...s };
  if (out.telegramVoice) Object.assign(out, TELEGRAM_VOICE);
  if (!f.rates.includes(out.sampleRate)) out.sampleRate = f.rates[f.rates.length - 1];
  if (f.bitrates && !f.bitrates.includes(out.bitrate)) out.bitrate = f.def;
  out.channels = out.channels === 1 ? 1 : 2;
  return out;
}

export function estimateSize(settings, duration) {
  const s = normalizeSettings(settings);
  if (s.format === 'wav') return duration * s.sampleRate * s.channels * 2 + 44;
  return (duration * s.bitrate * 1000) / 8;
}

export function safeFileName(name, ext) {
  let base = (name || '').trim().replace(/[\\/:*?"<>|\n\r\t]+/g, '_').replace(/\.[a-z0-9]{2,4}$/i, '');
  if (!base) base = 'mix-' + new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
  return base.slice(0, 80) + '.' + ext;
}

export function validateProject(project, sources) {
  const problems = [];
  const active = project.tracks.filter((t) => isAudible(t, project, sources));
  if (!active.length) problems.push('هیچ ترک فعالی وجود ندارد (ترک‌ها خالی، بی‌صدا یا بدون Solo هستند).');
  for (const t of project.tracks) {
    if (t.sourceId && !sources.has(t.sourceId)) problems.push(`فایل منبع ترک «${t.name}» در دسترس نیست؛ دوباره وارد کنید.`);
    if (t.sourceId && sources.has(t.sourceId) && !t.segments.some((g) => g.trimEnd - g.trimStart > 0)) problems.push(`ترک «${t.name}» هیچ بخش فعالی ندارد.`);
  }
  const d = projectDuration(project, sources, true);
  if (d > 60 * 60) problems.push('مدت پروژه بیش از ۶۰ دقیقه است.');
  return { ok: problems.length === 0, problems, duration: d };
}

/**
 * @param job {cancelled:boolean} — set job.cancelled = true to stop.
 * onStage(stage, progress0to1, detail)
 */
export async function exportProject(store, rawSettings, onStage, job = { cancelled: false }) {
  const s = normalizeSettings(rawSettings);
  const f = FORMATS[s.format];
  const isCancelled = () => job.cancelled;
  const name = safeFileName(s.fileName || store.project.name, f.ext);
  let sink = null, worker = null;
  keepScreenOn(true);
  try {
    // 1. engine
    onStage('engine', 0);
    if (f.needsAac && !isApp && !(await aacWebSupported(s.channels, s.sampleRate, s.bitrate * 1000))) throw new AppError('این مرورگر رمزگذار AAC ندارد؛ M4A در دسترس نیست. MP3 یا OGG را انتخاب کنید.', 'unsupported');
    if (s.format === 'mp3') worker = await loadMp3Engine(s.channels, s.sampleRate, s.bitrate);
    onStage('engine', 1);

    // 2. validate
    onStage('prepare', 0);
    if (store.processor) await store.processor.ensureAll((p) => onStage('prepare', p * 0.9, 'پردازش کاهش نویز / سرعت / زیر و بمی…'));
    const v = validateProject(store.project, store.sources);
    if (!v.ok) throw new AppError(v.problems.join('\n'), 'invalid');
    const bytes = v.duration * s.sampleRate * s.channels * 4;
    onStage('prepare', 1, `مدت ${fmtTime(v.duration)} • ${(bytes / 1048576).toFixed(0)} MB حافظه رندر`);

    // 3. render (same graph as preview)
    const snapshot = store.snapshot();
    // LUFS target: (re)measure on the exact export settings when out of date
    if (store.project.master.loudness.enabled && (!loudnessFresh(store.project) || s.channels === 1)) {
      await matchLoudness(store, { sampleRate: s.sampleRate, channels: s.channels, isCancelled,
        onProgress: (p) => onStage('prepare', 0.9 + 0.1 * p, 'اندازه‌گیری و تنظیم بلندی (LUFS)…') });
      Object.assign(snapshot, store.snapshot());
    }
    const { buffer, peak } = await renderMix(snapshot, store.sources, {
      sampleRate: s.sampleRate, channels: s.channels, isCancelled,
      onProgress: (p) => onStage('render', p),
    });

    // 4. encode
    onStage('encode', 0);
    if (s.format === 'm4a' && isApp) sink = openAacSink(name, s.sampleRate, s.channels, s.bitrate);
    else sink = openSink(name, f.mime);
    const prog = (p) => onStage('encode', p);
    if (s.format === 'wav') await encodeWav(buffer, sink, prog, isCancelled);
    else if (s.format === 'mp3') { await encodeMp3(worker, buffer, sink, prog, isCancelled); worker = null; }
    else if (s.format === 'opus') await encodeOpus(buffer, sink, { bitrate: s.bitrate * 1000, voice: s.channels === 1 }, prog, isCancelled);
    else if (s.format === 'm4a' && isApp) await encodeAacNative(buffer, sink, prog, isCancelled);
    else if (s.format === 'm4a') await encodeAacWeb(buffer, sink, { bitrate: s.bitrate * 1000 }, prog, isCancelled);

    // 5. finalize
    onStage('finalize', 0);
    const result = await sink.close();
    sink = null;
    Object.assign(result, {
      format: s.format, label: f.label, duration: buffer.duration, sampleRate: s.sampleRate,
      channels: s.channels, bitrate: f.bitrates ? s.bitrate : null, peak,
      lufs: +integratedLoudness(buffer).toFixed(1),
      telegramVoice: s.format === 'opus' && s.channels === 1,
    });
    if (isApp) { try { saveResult(result); } catch (e) { result.saveError = e.message; } }
    onStage('finalize', 1);
    return result;
  } catch (e) {
    if (sink) sink.abort();
    throw e;
  } finally {
    if (worker) worker.terminate();
    keepScreenOn(false);
  }
}
