// Preview engine: one AudioContext, one master clock (ctx.currentTime),
// one source per track at any time. Structural edits (trim, offset, loop,
// fades, ducking) re-schedule from the current position; parameter edits
// (volume, mute, solo, EQ, compressor, master) are applied live.
import { Emitter, clamp } from '../core/util.js';
import { hasAudio, projectDuration, duckCurve, trackSpan, trackEnd } from './timing.js';
import { buildMaster, updateMaster, buildTrackChain, applyTrackParams, scheduleTrack, disposeChain, prepareContext, needsRebuild } from './graph.js';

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

    this._stale = false;
    this._lastStop = 0;
    store.on('change', (kind) => this._onChange(kind));
    // after the app was in the background, start the next playback on a fresh
    // AudioContext (the old one may have lost its audio output)
    document.addEventListener('visibilitychange', () => { if (document.hidden) this._stale = true; });
    try { navigator.mediaDevices?.addEventListener?.('devicechange', () => { this._stale = true; }); } catch (_) {}
  }

  /**
   * The AudioContext is (re)created when it is closed, was interrupted by the
   * system, the page was in the background, or playback has been stopped for a
   * while: a context whose output was taken away can keep its clock running
   * while producing no sound, so starting from a fresh one is the safe choice.
   * Must be called synchronously from the Play tap (iOS gesture rule).
   */
  ensureContext(fresh = false) {
    if (this.ctx && (fresh || this.ctx.state === 'closed')) this._dropContext();
    if (!this.ctx) {
      // iOS: play through the silent switch like a media app (Safari 16.4+)
      try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (_) {}
      const ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'playback' });
      this.ctx = ctx;
      this.analyserL = ctx.createAnalyser();
      this.analyserR = ctx.createAnalyser();
      this.splitter = ctx.createChannelSplitter(2);
      this.out = ctx.createGain();
      this.out.channelCount = 2; this.out.channelCountMode = 'explicit'; // mono -> both meters
      this.out.connect(ctx.destination);
      this.out.connect(this.splitter);
      this.splitter.connect(this.analyserL, 0);
      this.splitter.connect(this.analyserR, 1);
      for (const a of [this.analyserL, this.analyserR]) a.fftSize = 2048;
      this._buf = new Float32Array(2048);
      ctx.onstatechange = () => this._onCtxState(ctx);
      this._stale = false;
    }
    if (this.ctx.state !== 'running') { try { this.ctx.resume(); } catch (_) {} }
    return this.ctx;
  }

  /** Before recording: make sure the context is fresh now, so play() won't swap it mid-take. */
  readyContext() {
    const ctx = this.ensureContext(this._needFresh());
    this._stale = false; this._lastStop = 0;
    return ctx;
  }
  /** Context time at which timeline position `timeline` is heard (valid while playing). */
  anchor() { return { ctxTime: this._t0, timeline: this._p0 }; }

  _dropContext() {
    this._teardown();
    const c = this.ctx;
    this.ctx = null; this.analyserL = this.analyserR = this.splitter = this.out = null;
    if (c) { c.onstatechange = null; try { c.close(); } catch (_) {} }
  }

  _needFresh() {
    return !!this.ctx && (this._stale || (this._lastStop > 0 && Date.now() - this._lastStop > 120000));
  }

  async _whenRunning(ctx, ms = 2000) {
    if (ctx.state === 'running') return true;
    try { await Promise.race([ctx.resume(), new Promise((r) => setTimeout(r, ms))]); } catch (_) {}
    return ctx.state === 'running';
  }

  /** The system took the audio away (call, another app, interruption). */
  _onCtxState(ctx) {
    if (ctx !== this.ctx) return;
    if (ctx.state !== 'running' && ctx.state !== 'closed') this._stale = true;
    if (this.playing && ctx.state !== 'running') {
      this.pause();
      this.emit('notice', 'پخش متوقف شد چون سیستم صدا را در اختیار گرفت. دوباره Play بزنید.');
    }
  }

  get project() { return this.store.project; }
  get duration() { return projectDuration(this.project, this.store.sources, true); }

  get position() {
    if (!this.playing || !this.ctx) return this.pos;
    return Math.max(this._p0, this._p0 + (this.ctx.currentTime - this._t0));
  }

  async play(from = this.pos, opts = {}) {
    const dur = this.only ? this._onlyEnd() : this.duration;
    if (dur <= 0) { this.only = null; this.emit('error', 'هیچ ترک قابل‌پخشی وجود ندارد.'); return; }
    if (from >= dur - 0.01) from = 0;
    const restart = this.playing;
    const ctx = this.ensureContext(!restart && this._needFresh());
    const token = ++this._token;
    const [workletReady, running] = await Promise.all([prepareContext(ctx), this._whenRunning(ctx)]);
    if (token !== this._token || ctx !== this.ctx) return; // a newer play/pause won the race
    if (!running) {
      this._stale = true;
      this._stop();
      this.emit('error', 'سیستم اجازه پخش صدا نداد. دوباره روی Play بزنید.');
      return;
    }
    const p = this.project, S = this.store.sources;
    // Build the complete new graph first; only when that worked replace the
    // old one. A failure stops playback with a message instead of leaving the
    // playhead running in silence.
    let master = null;
    const chains = [];
    try {
      master = buildMaster(ctx, p, { report: true, workletReady });
      const duck = p.ducking.enabled ? duckCurve(p, S, Math.max(dur, 1)) : null;
      const when = ctx.currentTime + LEAD;
      for (const t of p.tracks) {
        if (!hasAudio(t, S)) continue;
        if (this.only && t.id !== this.only) continue;
        const ch = buildTrackChain(ctx, t, p, S, master.input, { workletReady });
        chains.push(ch);
        if (this.only) ch.mute.gain.value = 1;
        scheduleTrack(ctx, ch, t, p, S, duck, when, from);
      }
      this._teardown();
      master.output.connect(this.out);
      if (master.limiter) master.limiter.port.onmessage = (e) => { this.meter.reduction = e.data; };
      if (master.limiterMissing) this.emit('error', 'لیمیتر روی این دستگاه پشتیبانی نمی‌شود.');
      this.master = master;
      this.chains = chains;
      this._t0 = when; this._p0 = from; this.pos = from;
    } catch (e) {
      console.error('play failed', e);
      for (const ch of chains) disposeChain(ch);
      if (master) { try { master.input.disconnect(); master.output.disconnect(); } catch (_) {} }
      this._stop();
      this.emit('error', 'پخش شروع نشد: ' + (e && e.message || e));
      return;
    }
    this.playing = true;
    this.emit('state', true);
    if (!opts.silent) this._loop();
  }

  /** Stop everything and report the stopped state (keeps this.pos). */
  _stop() {
    this._teardown();
    const was = this.playing;
    this.playing = false;
    this.only = null;
    this._lastStop = Date.now();
    if (was) this.emit('state', false);
    this.emit('time', this.pos);
  }

  _onlyEnd() {
    const t = this.store.track(this.only);
    return t ? trackEnd(t, this.project, this.store.sources) : 0;
  }

  playTrack(id) { const t = this.store.track(id); this.only = id; this.play(t ? trackSpan(t, this.project, this.store.sources).start : 0); }

  pause() {
    this._token++;
    if (!this.playing) { this.only = null; return; }
    this.pos = this.position;
    this._stop();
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
    this._restartTimer = 0; // otherwise later edits during playback would never restart it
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
      let rebuild = false;
      for (const ch of this.chains) {
        const t = this.store.track(ch.id);
        if (!t) continue;
        applyTrackParams(ch, t, p, this.store.sources, this.ctx);
        if (needsRebuild(ch, t)) rebuild = true; // a segment just got its first effect
      }
      if (rebuild) { this._scheduleRestart(60); return; }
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
        this.pos = end;
        this._stop();
        this.emit('ended');
        return;
      }
      this.emit('time', pos);
      this._raf = requestAnimationFrame(tick);
    };
    this._raf = requestAnimationFrame(tick);
  }

  _meter() {
    if (!this.analyserL) return;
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
