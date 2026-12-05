// Microphone recording on the playback clock.
//
// A take is captured through an AudioWorklet in the SAME AudioContext that
// plays the project, so every captured block carries a context frame number.
// Timeline position of a captured sample =
//   playback anchor (timeline) + (capture time - anchor time) - latency
// where latency = output latency (you hear the music late) + input latency
// (the mic signal arrives late) + an optional manual correction.
import { Emitter, AppError } from '../core/util.js';
import { prepareContext } from './graph.js';

/** System processing modes (what iOS / Android may do to the mic signal). */
export const MIC_MODES = {
  auto: { label: 'خودکار', echoCancellation: false, noiseSuppression: true },
  full: { label: 'کامل (برای بلندگو)', echoCancellation: true, noiseSuppression: true },
  raw: { label: 'خام', echoCancellation: false, noiseSuppression: false },
};

const LS = 'moon.recorder';
export function loadRecSettings() {
  const d = { mode: 'auto', agc: true, latencyMs: 0, speed: 28, font: 26 };
  try { return { ...d, ...JSON.parse(localStorage.getItem(LS) || '{}') }; } catch (_) { return d; }
}
export function saveRecSettings(s) { try { localStorage.setItem(LS, JSON.stringify(s)); } catch (_) {} }

export const canRecord = () => !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia) && window.isSecureContext !== false;

export class Recorder extends Emitter {
  constructor(player) {
    super();
    this.player = player;
    this.stream = null; this.srcNode = null; this.tap = null; this.analyser = null;
    this.blocks = []; this.recording = false;
  }

  /** Ask for the microphone (must follow a user tap). */
  async open(settings) {
    if (!canRecord()) throw new AppError('ضبط صدا در این مرورگر در دسترس نیست (به HTTPS و مرورگر جدید نیاز است).', 'unsupported');
    this.close();
    const m = MIC_MODES[settings.mode] || MIC_MODES.auto;
    const constraints = { audio: { echoCancellation: m.echoCancellation, noiseSuppression: m.noiseSuppression, autoGainControl: settings.mode === 'raw' ? false : !!settings.agc, channelCount: 1 } };
    const ctx = this.player.ensureContext();
    // iOS 16.4+: allow recording while the music keeps playing
    try { if (navigator.audioSession) navigator.audioSession.type = 'play-and-record'; } catch (_) {}
    try {
      this.stream = await navigator.mediaDevices.getUserMedia(constraints);
    } catch (e) {
      try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (_) {}
      const denied = e && (e.name === 'NotAllowedError' || e.name === 'SecurityError');
      throw new AppError(denied ? 'اجازه دسترسی به میکروفون داده نشد. از تنظیمات گوشی اجازه میکروفون را برای این برنامه/مرورگر روشن کنید.' : 'میکروفون باز نشد: ' + (e && e.message || e), 'mic');
    }
    const ok = await prepareContext(ctx);
    if (!ok) { this.close(); throw new AppError('ضبط روی این دستگاه پشتیبانی نمی‌شود (AudioWorklet).', 'unsupported'); }
    try { await ctx.resume(); } catch (_) {}
    this.ctx = ctx;
    this.srcNode = ctx.createMediaStreamSource(this.stream);
    this.analyser = ctx.createAnalyser(); this.analyser.fftSize = 2048;
    this.tap = new AudioWorkletNode(ctx, 'recorder-tap', { numberOfInputs: 1, numberOfOutputs: 0 });
    this.srcNode.connect(this.analyser);
    this.srcNode.connect(this.tap);
    this.tap.port.onmessage = (e) => {
      if (e.data.done) { this._done && this._done(); return; }
      this.blocks.push(e.data);
    };
    const tr = this.stream.getAudioTracks()[0];
    this.trackSettings = tr && tr.getSettings ? tr.getSettings() : {};
    this._lvl = new Float32Array(2048);
    return this.trackSettings;
  }

  /** Current input peak (0..1) for the level meter. */
  level() {
    if (!this.analyser) return 0;
    this.analyser.getFloatTimeDomainData(this._lvl);
    let p = 0; for (let i = 0; i < this._lvl.length; i++) { const v = Math.abs(this._lvl[i]); if (v > p) p = v; }
    return p;
  }

  /** Estimated total latency (s) to subtract from capture times. */
  latency(settings) {
    const ctx = this.ctx;
    const out = (ctx.outputLatency || 0) + (ctx.baseLatency || 0);
    const inp = this.trackSettings && typeof this.trackSettings.latency === 'number' ? this.trackSettings.latency : 0;
    return Math.max(0, out + inp + (settings.latencyMs || 0) / 1000);
  }

  /**
   * Start capturing. `anchor` = { ctxTime, timeline }: the context time at
   * which timeline position `timeline` is heard (from the Player).
   */
  start(anchor) {
    if (!this.tap) throw new AppError('میکروفون آماده نیست.', 'mic');
    this.blocks = [];
    this.anchor = anchor;
    this.recording = true;
    this.tap.port.postMessage('start');
  }

  /** Stop and return { buffer, start } (start = timeline seconds of the first sample). */
  async stop(settings) {
    if (!this.recording) return null;
    this.recording = false;
    await new Promise((res) => { this._done = res; this.tap.port.postMessage('stop'); setTimeout(res, 800); });
    this._done = null;
    const sr = this.ctx.sampleRate;
    const blocks = this.blocks; this.blocks = [];
    if (!blocks.length) return null;
    const firstFrame = blocks[0].frame;
    const total = blocks.reduce((a, b) => Math.max(a, b.frame - firstFrame + b.data.length), 0);
    const data = new Float32Array(total);
    for (const b of blocks) data.set(b.data, b.frame - firstFrame);
    // where the first captured sample belongs on the timeline
    let start = this.anchor.timeline + (firstFrame / sr - this.anchor.ctxTime) - this.latency(settings);
    let skip = 0;
    if (start < 0) { skip = Math.min(total - 1, Math.round(-start * sr)); start = 0; }
    const len = total - skip;
    if (len < sr * 0.2) throw new AppError('ضبط خیلی کوتاه بود.', 'short');
    const buffer = new AudioBuffer({ length: len, numberOfChannels: 1, sampleRate: sr });
    buffer.copyToChannel(data.subarray(skip), 0);
    return { buffer, start };
  }

  close() {
    this.recording = false;
    try { this.srcNode && this.srcNode.disconnect(); } catch (_) {}
    try { this.tap && this.tap.disconnect(); } catch (_) {}
    if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
    this.stream = null; this.srcNode = null; this.tap = null; this.analyser = null;
    try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (_) {}
  }
}

/** 16-bit mono/stereo WAV file of an AudioBuffer (to store a take with the project). */
export function bufferToWavFile(buffer, name) {
  const C = buffer.numberOfChannels, n = buffer.length, sr = buffer.sampleRate;
  const out = new DataView(new ArrayBuffer(44 + n * C * 2));
  const str = (o, s) => [...s].forEach((ch, i) => out.setUint8(o + i, ch.charCodeAt(0)));
  str(0, 'RIFF'); out.setUint32(4, 36 + n * C * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
  out.setUint32(16, 16, true); out.setUint16(20, 1, true); out.setUint16(22, C, true); out.setUint32(24, sr, true);
  out.setUint32(28, sr * C * 2, true); out.setUint16(32, C * 2, true); out.setUint16(34, 16, true); str(36, 'data'); out.setUint32(40, n * C * 2, true);
  const chans = []; for (let c = 0; c < C; c++) chans.push(buffer.getChannelData(c));
  let o = 44;
  for (let i = 0; i < n; i++) for (let c = 0; c < C; c++) { const v = Math.max(-1, Math.min(1, chans[c][i])); out.setInt16(o, v < 0 ? v * 32768 : v * 32767, true); o += 2; }
  return new File([out.buffer], name, { type: 'audio/wav' });
}
