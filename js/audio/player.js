// Preview engine: one AudioContext, one master clock (ctx.currentTime),
// one source per track at any time. Structural edits (trim, offset, loop,
// fades, ducking) re-schedule from the current position; parameter edits
// (volume, mute, solo, EQ, compressor, master) are applied live.
import { Emitter, clamp } from '../core/util.js';
import { hasAudio, projectDuration, duckCurve, trackSpan, tailOf } from './timing.js';
import { buildMaster, updateMaster, buildTrackChain, applyTrackParams, scheduleTrack, disposeChain, prepareContext } from './graph.js';

const LEAD = 0.06; // scheduling headroom (s)

export class Player extends Emitter {
  constructor(store) {
    super();
    this.store = store;
    this.ctx = null;
    this.playing = false;
    this.pos = 0;              // timeline position while paused
    this._t0 = 0; this._p0 = 0; // ctx time <-> timeline anchor while playing
    this.chains = [];
    this.master = null;
    this.only = null;          // play a single track (import preview)
    this._raf = 0;
    this._restartTimer = 0;
    this._token = 0;
    this.meter = { peakL: 0, peakR: 0, holdL: 0, holdR: 0, clip: false, reduction: 0 };

    store.on('change', (kind) => this._onChange(kind));
  }

  ensureContext() {
    if (!this.ctx) {
      // iOS: play through the silent switch like a media app (Safari 16.4+)
      try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (_) {}
      this.ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'playback' });
      this.analyserL = this.ctx.createAnalyser();
      this.analyserR = this.ctx.createAnalyser();
      this.splitter = this.ctx.createChannelSplitter(2);
      this.out = this.ctx.createGain();
      this.out.channelCount = 2; this.out.channelCountMode = 'explicit'; // mono -> both meters
      this.out.connect(this.ctx.destination);
      this.out.connect(this.splitter);
      this.splitter.connect(this.analyserL, 0);
      this.splitter.connect(this.analyserR, 1);
      for (const a of [this.analyserL, this.analyserR]) a.fftSize = 2048;
      this._buf = new Float32Array(2048);
    }
    if (this.ctx.state === 'suspended') this.ctx.resume();
    return this.ctx;
  }

  get project() { return this.store.project; }
  get duration() { return projectDuration(this.project, this.store.sources, true); }

  get position() {
    if (!this.playing) return this.pos;
    return Math.max(this._p0, this._p0 + (this.ctx.currentTime - this._t0));
  }

  async play(from = this.pos, opts = {}) {
    const dur = this.only ? this._onlyEnd() : this.duration;
    if (dur <= 0) { this.emit('error', 'هیچ ترک قابل‌پخشی وجود ندارد.'); return; }
    if (from >= dur - 0.01) from = 0;
    const ctx = this.ensureContext();
    const token = ++this._token;
    const workletReady = await prepareContext(ctx);
    if (token !== this._token) return; // a newer play/pause won the race
    this._teardown();
    const p = this.project, S = this.store.sources;

    this.master = buildMaster(ctx, p, { report: true, workletReady });
    this.master.output.connect(this.out);
    if (this.master.limiter) this.master.limiter.port.onmessage = (e) => { this.meter.reduction = e.data; };
    if (this.master.limiterMissing) this.emit('error', 'لیمیتر روی این دستگاه پشتیبانی نمی‌شود.');
    const duck = p.ducking.enabled ? duckCurve(p, S, Math.max(dur, 1)) : null;
    const when = ctx.currentTime + LEAD;
    for (const t of p.tracks) {
      if (!hasAudio(t, S)) continue;
      if (this.only && t.id !== this.only) continue;
      const ch = buildTrackChain(ctx, t, p, S, this.master.input, { workletReady });
      if (this.only) ch.mute.gain.value = 1;
      scheduleTrack(ctx, ch, t, p, S, duck, when, from);
      this.chains.push(ch);
    }
    this._t0 = when; this._p0 = from; this.pos = from;
    this.playing = true;
    this.emit('state', true);
    if (!opts.silent) this._loop();
  }

  _onlyEnd() {
    const t = this.store.track(this.only);
    return t ? trackSpan(t, this.project, this.store.sources).end + tailOf(t) : 0;
  }

  playTrack(id) { const t = this.store.track(id); this.only = id; this.play(t ? trackSpan(t, this.project, this.store.sources).start : 0); }

  pause() {
    this._token++;
    if (!this.playing) return;
    this.pos = this.position;
    this._teardown();
    this.playing = false;
    this.only = null;
    this.emit('state', false);
    this.emit('time', this.pos);
  }

  toggle() { this.playing ? this.pause() : this.play(this.pos); }

  stop() { this.pause(); this.seek(0); }

  seek(p) {
    const d = this.duration;
    p = clamp(p, 0, Math.max(0, d));
    if (this.playing && !this.only) this.play(p);
    else { this.pos = p; this.emit('time', p); }
  }

  _teardown() {
    clearTimeout(this._restartTimer);
    for (const ch of this.chains) disposeChain(ch);
    this.chains = [];
    if (this.master) {
      try { this.master.input.disconnect(); this.master.output.disconnect(); } catch (_) {}
      this.master = null;
    }
  }

  _onChange(kind) {
    if (!this.playing) {
      const d = this.duration;
      if (this.pos > d) { this.pos = d; this.emit('time', d); }
      return;
    }
    if (kind === 'param' && this.master) {
      const p = this.project;
      updateMaster(this.master, p, this.ctx);
      for (const ch of this.chains) {
        const t = this.store.track(ch.id);
        if (t) applyTrackParams(ch, t, p, this.store.sources, this.ctx);
      }
      // mute/solo affect ducking + duration: re-sync shortly
      if (p.ducking.enabled) this._scheduleRestart(150);
      return;
    }
    this._scheduleRestart(90); // throttled while dragging
  }

  _scheduleRestart(ms) {
    if (this._restartTimer) return;
    this._restartTimer = setTimeout(() => {
      this._restartTimer = 0;
      if (this.playing) this.play(this.position);
    }, ms);
  }

  _loop() {
    cancelAnimationFrame(this._raf);
    const tick = () => {
      if (!this.playing) return;
      const pos = this.position;
      const end = this.only ? this._onlyEnd() : this.duration;
      this._meter();
      if (pos >= end) {
        this._teardown();
        this.playing = false; this.only = null;
        this.pos = end;
        this.emit('state', false);
        this.emit('time', end);
        this.emit('ended');
        return;
      }
      this.emit('time', pos);
      this._raf = requestAnimationFrame(tick);
    };
    this._raf = requestAnimationFrame(tick);
  }

  _meter() {
    const m = this.meter, b = this._buf;
    const peak = (a) => {
      a.getFloatTimeDomainData(b);
      let p = 0;
      for (let i = 0; i < b.length; i++) { const v = Math.abs(b[i]); if (v > p) p = v; }
      return p;
    };
    const l = peak(this.analyserL), r = peak(this.analyserR);
    m.peakL = Math.max(l, m.peakL * 0.85);
    m.peakR = Math.max(r, m.peakR * 0.85);
    if (l >= 0.999 || r >= 0.999) { m.clip = true; m.clipAt = performance.now(); }
    else if (m.clip && performance.now() - m.clipAt > 2500) m.clip = false;
    if (!this.master?.limiter) m.reduction = 0;
    this.emit('meter', m);
  }

  onPause() { if (this.playing) this.pause(); }
}
