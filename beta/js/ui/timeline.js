// Canvas timeline (always LTR). One shared time axis in seconds.
//  • drag a segment         -> move it (or the whole track when `link` is on)
//  • drag segment edges     -> trim start / end (content stays anchored)
//  • tap / drag on ruler    -> seek / scrub
//  • drag empty lane area   -> pan;  two fingers -> pinch zoom + pan
//  • snapping to 0, playhead, other clips' edges and the grid
import { h, icon } from './dom.js';
import { clamp, fmtTime } from '../core/util.js';
import { trackSpan, segLen, segEnd, liveSegs, hasAudio, projectDuration, duckCurve, fadeShape, isDucked, srcDur, ENV_RATE } from '../audio/timing.js';
import { MIN_SEG } from '../core/project.js';

const RULER = 26, TOP = RULER + 6;
// lanes get compact when there are many tracks; the timeline never grows
// past ~45% of the screen and scrolls its lanes vertically inside instead
const OV_H = 30;
const LANE_BADGE_Y = 6; // overview / horizontal scroll strip under the lanes
const laneSize = (n) => (n <= 3 ? { lh: 76, gp: 8 } : { lh: 58, gp: 6 });
const HANDLE_HIT = 22, SNAP_PX = 12, DRAG_PX = 7;
const COLORS = {
  voice: { a: '#49E7F5', b: '#5B8CFF', base: '#5B8CFF' },
  music: { a: '#A77AFF', b: '#EC76D9', base: '#A77AFF' },
};
const STEPS = [0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];

export class Timeline {
  constructor(store, player) {
    this.store = store; this.player = player;
    this.pps = 40; this.x0 = -0.2;
    this.scrollY = 0;
    this.snap = true;
    this.link = false;   // move all segments of a track together
    this.pointers = new Map();
    this.drag = null;
    this._dirty = true;
    this.canvas = h('canvas');
    this.tip = h('div', { class: 'tl-tip hidden' });
    this.ov = h('canvas', { class: 'tl-overview', 'aria-label': 'نوار اسکرول تایم‌لاین' });
    this.el = h('div', { class: 'timeline-wrap' }, this.canvas, this.tip, this.ov);
    this.ctx = this.canvas.getContext('2d');
    this.octx = this.ov.getContext('2d');
    this._bind();
    this._bindOverview();
    new ResizeObserver(() => requestAnimationFrame(() => this.resize())).observe(this.el);
    this._audioKey = '';
    store.on('change', () => {
      this._duck = null;
      const key = store.tracks.map((t) => (store.source(t) ? t.sourceId : '-')).join('|');
      if (key !== this._audioKey) { this._audioKey = key; this._fitted = false; requestAnimationFrame(() => this.resize()); }
      else if (this.canvas.style.height !== this.height + 'px') requestAnimationFrame(() => this.resize());
      this.request();
    });
    store.on('select', (id) => { const i = store.tracks.findIndex((t) => t.id === id); if (i >= 0) this.revealLane(i); this.request(); });
    window.addEventListener('resize', () => requestAnimationFrame(() => this.resize()));
    store.on('processing', () => this.request());
    store.on('project', () => { this._fitted = false; requestAnimationFrame(() => this.resize()); });
    player.on('time', (t) => this._follow(t));
    player.on('state', () => this.request());
  }

  get width() { return this.el.clientWidth || 300; }
  get lh() { return laneSize(this.store.tracks.length).lh; }
  get gp() { return laneSize(this.store.tracks.length).gp; }
  get contentHeight() { return TOP + this.store.tracks.length * (this.lh + this.gp); }
  // lanes + the overview strip together stay within ~45% of the screen
  get maxHeight() { return Math.max(TOP + 2 * (this.lh + this.gp), Math.round((window.innerHeight || 700) * 0.45) - (OV_H + 6)); }
  get height() { return Math.min(this.contentHeight, this.maxHeight); }
  get maxScrollY() { return Math.max(0, this.contentHeight - this.height); }
  setScrollY(v) { this.scrollY = clamp(v, 0, this.maxScrollY); this.request(); }
  /** Scroll so lane i is fully visible. */
  revealLane(i) {
    const top = TOP + i * (this.lh + this.gp) - this.scrollY, bot = top + this.lh;
    if (top < TOP) this.setScrollY(this.scrollY - (TOP - top));
    else if (bot > this.height) this.setScrollY(this.scrollY + (bot - this.height) + 2);
  }
  timeAt(x) { return this.x0 + x / this.pps; }
  xAt(t) { return (t - this.x0) * this.pps; }
  laneY(i) { return TOP + i * (this.lh + this.gp) - this.scrollY; }

  maxTime() {
    const S = this.store.sources;
    let m = projectDuration(this.store.project, S, false);
    for (const t of this.store.tracks) {
      const src = this.store.source(t);
      if (src) for (const g of t.segments) m = Math.max(m, g.start - g.trimStart + srcDur(src));
    }
    return Math.max(m, 5);
  }

  resize() {
    const w = this.width, hgt = this.height, dpr = window.devicePixelRatio || 1;
    this.canvas.width = Math.round(w * dpr); this.canvas.height = Math.round(hgt * dpr);
    this.canvas.style.height = hgt + 'px';
    this.ov.width = Math.round(w * dpr); this.ov.height = Math.round(OV_H * dpr);
    this.ov.style.height = OV_H + 'px';
    this.octx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (!this._fitted && this.store.tracks.some((t) => hasAudio(t, this.store.sources))) { this.fit(); this._fitted = true; }
    this._clampView();
    this.scrollY = clamp(this.scrollY, 0, this.maxScrollY);
    this.request(true);
  }

  request(now = false) {
    this._dirty = true;
    if (now) { this.draw(); return; }
    if (this._raf) return;
    this._raf = requestAnimationFrame(() => { this._raf = 0; if (this._dirty) this.draw(); });
  }

  // ---------------------------------------------------------------- view
  fit() {
    const d = this.maxTime();
    this.pps = clamp((this.width - 16) / d, 0.5, 2000);
    this.x0 = -8 / this.pps;
    this.request();
    this.onZoom && this.onZoom();
  }
  zoom(f, anchorX = this.width / 2) {
    const t = this.timeAt(anchorX);
    const minPps = (this.width - 16) / (this.maxTime() * 1.5);
    this.pps = clamp(this.pps * f, Math.min(minPps, 20), 2000);
    this.x0 = t - anchorX / this.pps;
    this._clampView();
    this.request();
    this.onZoom && this.onZoom();
  }
  _clampView() {
    const visible = this.width / this.pps;
    const max = Math.max(0, this.maxTime() + visible * 0.3 - visible);
    this.x0 = clamp(this.x0, -24 / this.pps, max);
  }
  _follow(t) {
    if (this.player.playing && !this.drag && this.pointers.size === 0) {
      const x = this.xAt(t), w = this.width;
      if (x > w * 0.88 || x < 0) { this.x0 = t - (w * 0.12) / this.pps; this._clampView(); }
    }
    this.request();
  }
  zoomLabel() {
    const sec = this.width / this.pps;
    return sec >= 60 ? (sec / 60).toFixed(1) + 'm' : sec.toFixed(sec < 10 ? 1 : 0) + 's';
  }

  // ---------------------------------------------------------------- drawing
  draw() {
    this._dirty = false;
    const c = this.ctx, w = this.width, H = this.height;
    c.clearRect(0, 0, w, H);
    const { step, minor } = this._ticks();
    // grid + ruler
    c.font = '10.5px ui-monospace, Menlo, monospace';
    c.textBaseline = 'middle';
    const tStart = Math.floor(this.timeAt(0) / minor) * minor;
    for (let t = tStart; t <= this.timeAt(w); t += minor) {
      const x = Math.round(this.xAt(t)) + 0.5;
      const major = Math.abs(t / step - Math.round(t / step)) < 1e-6;
      c.strokeStyle = major ? 'rgba(255,255,255,0.10)' : 'rgba(255,255,255,0.04)';
      c.beginPath(); c.moveTo(x, major ? 8 : 16); c.lineTo(x, H); c.stroke();
      if (major && t >= -1e-9) {
        c.fillStyle = '#8490AA';
        c.fillText(this._label(t, step), x + 4, 12);
      }
    }
    c.fillStyle = 'rgba(255,255,255,0.06)';
    c.fillRect(0, RULER - 1, w, 1);
    // zero line
    if (this.xAt(0) >= 0) { c.fillStyle = 'rgba(73,231,245,0.25)'; c.fillRect(Math.round(this.xAt(0)), RULER, 1, H - RULER); }

    const p = this.store.project, S = this.store.sources;
    c.save();
    c.beginPath(); c.rect(0, RULER, w, H - RULER); c.clip();
    p.tracks.forEach((t, i) => { const y = this.laneY(i); if (y + this.lh > RULER && y < H) this._drawLane(t, i); });
    c.restore();
    // vertical scroll indicator
    if (this.maxScrollY > 0) {
      const trackH = H - TOP - 4, thumb = Math.max(24, trackH * (H - TOP) / (this.contentHeight - TOP));
      const ty = TOP + (trackH - thumb) * (this.scrollY / this.maxScrollY);
      c.fillStyle = 'rgba(255,255,255,0.28)'; rr(c, w - 5, ty, 3, thumb, 2); c.fill();
    }
    // playhead
    const px = Math.round(this.xAt(this.player.position)) + 0.5;
    if (px > -2 && px < w + 2) {
      c.strokeStyle = '#F4F6FF'; c.lineWidth = 1.5;
      c.beginPath(); c.moveTo(px, 6); c.lineTo(px, H); c.stroke(); c.lineWidth = 1;
      c.fillStyle = '#5B8CFF';
      c.beginPath(); c.arc(px, 8, 5.5, 0, Math.PI * 2); c.fill();
      c.strokeStyle = '#fff'; c.stroke();
    }
    // project end marker
    const end = projectDuration(p, S, true);
    if (end > 0) {
      const ex = Math.round(this.xAt(end)) + 0.5;
      c.setLineDash([3, 4]); c.strokeStyle = 'rgba(236,118,217,0.5)';
      c.beginPath(); c.moveTo(ex, RULER); c.lineTo(ex, H); c.stroke(); c.setLineDash([]);
    }
    this._drawOverview();
  }

  _drawLane(t, i) {
    const c = this.ctx, w = this.width, y = this.laneY(i), col = COLORS[t.type] || COLORS.voice;
    const S = this.store.sources, src = this.store.source(t), sel = this.store.selectedId === t.id;
    const selSeg = sel ? this.store.selectedSeg : null;
    c.fillStyle = sel ? 'rgba(255,255,255,0.04)' : 'rgba(255,255,255,0.025)';
    rr(c, 2, y, w - 4, this.lh, 12); c.fill();
    if (!src || !hasAudio(t, S)) {
      const pend = this.store.processor?.pending(t);
      let msg;
      if (pend != null) msg = `در حال پردازش… ${Math.round(pend * 100)}%`;
      else if (t.sourceId && !this.store.rawSource(t)) msg = 'فایل منبع موجود نیست';
      else if (t.sourceId && this.store.rawSource(t) && !src) msg = 'در انتظار پردازش…';
      else if (t.sourceId) msg = 'همه بخش‌ها حذف شده‌اند';
      else msg = `${t.name} — خالی`;
      c.fillStyle = pend != null ? '#49E7F5' : '#5C6680'; c.font = '12px Vazirmatn, sans-serif'; c.textBaseline = 'middle';
      c.textAlign = 'center'; c.fillText(msg, w / 2, y + this.lh / 2); c.textAlign = 'start';
      return;
    }
    const span = trackSpan(t, this.store.project, S);
    const segs = liveSegs(t);
    const mid = y + this.lh / 2, half = this.lh / 2 - 9;
    const dim = t.muted || (this.store.tracks.some((x) => x.solo) && !t.solo);
    c.globalAlpha = dim ? 0.38 : 1;

    // ghost of the whole file around the selected segment
    if (selSeg && segLen(selSeg) > 0 && !span.loop) {
      const g0 = selSeg.start - selSeg.trimStart, g1 = g0 + srcDur(src);
      this._wave(src, g0, selSeg.start, (tt) => tt - g0, mid, half, 'rgba(160,170,200,0.2)');
      this._wave(src, segEnd(selSeg), g1, (tt) => tt - g0, mid, half, 'rgba(160,170,200,0.2)');
    }

    for (const g of segs) {
      const isSel = selSeg && g.id === selSeg.id;
      const end = span.loop ? span.end : (segs.length === 1 ? Math.min(segEnd(g), span.end) : segEnd(g));
      const x1 = this.xAt(g.start), x2 = this.xAt(end);
      if (x2 < -4 || x1 > w + 4) continue;
      const grad = c.createLinearGradient(x1, 0, Math.max(x2, x1 + 1), 0);
      grad.addColorStop(0, col.a); grad.addColorStop(1, col.b);
      c.fillStyle = hexA(col.base, isSel ? 0.2 : sel ? 0.12 : 0.09);
      rr(c, x1, y + 3, Math.max(2, x2 - x1), this.lh - 6, 10); c.fill();
      c.strokeStyle = hexA(col.base, isSel ? 0.95 : sel ? 0.55 : 0.35); c.lineWidth = isSel ? 1.6 : 1; c.stroke(); c.lineWidth = 1;
      const len = segLen(g);
      const map = (tt) => g.trimStart + ((((tt - g.start) % len) + len) % len);
      this._wave(src, g.start, Math.min(end, g.start + len), map, mid, half, grad);
      if (g.fx && x2 - x1 > 34) { // this segment has its own effects
        const bx = Math.min(x2 - 30, w - 34);
        c.fillStyle = 'rgba(255,200,97,0.92)'; rr(c, bx, y + LANE_BADGE_Y, 24, 15, 5); c.fill();
        c.fillStyle = '#1a1020'; c.font = 'bold 9.5px ui-monospace, Menlo, monospace'; c.textBaseline = 'middle';
        c.fillText('FX', bx + 5, y + LANE_BADGE_Y + 8);
      }
      if (span.loop) {
        c.globalAlpha *= 0.55;
        this._wave(src, g.start + len, end, map, mid, half, grad);
        c.globalAlpha = dim ? 0.38 : 1;
        for (let k = g.start + len; k < end - 1e-6; k += len) {
          const lx = Math.round(this.xAt(k)) + 0.5;
          c.strokeStyle = 'rgba(255,255,255,0.25)'; c.setLineDash([2, 3]);
          c.beginPath(); c.moveTo(lx, y + 6); c.lineTo(lx, y + this.lh - 6); c.stroke(); c.setLineDash([]);
        }
      }
    }

    // fades (track level)
    const dur = span.end - span.start;
    const fi = t.fadeOn ? Math.min(t.fadeIn, dur) : 0, fo = t.fadeOn ? Math.min(t.fadeOut, dur) : 0;
    const drawFade = (a, b, rising) => {
      const xa = this.xAt(a), xb = this.xAt(b);
      if (xb < 0 || xa > w || xb - xa < 1) return;
      c.beginPath();
      const top = y + 5, bot = y + this.lh - 5;
      for (let x = xa; x <= xb; x += 2) {
        const r = (x - xa) / (xb - xa);
        const gg = fadeShape(rising ? r : 1 - r, t.fadeCurve);
        const yy = bot - gg * (bot - top);
        x === xa ? c.moveTo(x, yy) : c.lineTo(x, yy);
      }
      c.lineTo(xb, rising ? top : bot);
      c.strokeStyle = 'rgba(255,255,255,0.85)'; c.stroke();
      c.lineTo(xb, top); c.lineTo(xa, top); c.closePath();
      c.fillStyle = 'rgba(8,11,21,0.45)'; c.fill();
    };
    if (fi > 0) drawFade(span.start, span.start + fi, true);
    if (fo > 0) drawFade(span.end - fo, span.end, false);

    // ducking curve
    const p = this.store.project;
    if (isDucked(t, p)) {
      if (!this._duck) this._duck = duckCurve(p, S, Math.max(projectDuration(p, S, true), 1));
      const d = this._duck, top = y + 5, bot = y + this.lh - 5;
      c.beginPath();
      const xs = Math.max(0, this.xAt(span.start)), xe = Math.min(w, this.xAt(span.end));
      for (let x = xs; x <= xe; x += 2) {
        const k = Math.min(d.length - 1, Math.max(0, Math.round(this.timeAt(x) * ENV_RATE)));
        const yy = bot - d[k] * (bot - top);
        x === xs ? c.moveTo(x, yy) : c.lineTo(x, yy);
      }
      c.strokeStyle = 'rgba(255,200,97,0.9)'; c.lineWidth = 1.5; c.stroke(); c.lineWidth = 1;
    }
    c.globalAlpha = 1;

    // trim handles (every segment; bigger on the selected one)
    for (const g of segs) {
      const isSel = selSeg && g.id === selSeg.id;
      for (const x of [this.xAt(g.start), this.xAt(segEnd(g))]) {
        if (x < -10 || x > w + 10) continue;
        c.fillStyle = isSel ? '#F4F6FF' : sel ? 'rgba(244,246,255,0.6)' : 'rgba(244,246,255,0.4)';
        rr(c, x - (isSel ? 4 : 3), y + this.lh / 2 - (isSel ? 16 : 12), isSel ? 8 : 6, isSel ? 32 : 24, 4); c.fill();
      }
    }

    // label chip
    const first = segs[0];
    const label = `${t.name.slice(0, 14)} • ${fmtTime(first.start)}${segs.length > 1 ? ` • ${segs.length} seg` : ''}${span.loop ? ' • loop' : ''}${t.muted ? ' • M' : ''}${t.solo ? ' • S' : ''}`;
    c.font = '11px ui-monospace, Menlo, Vazirmatn, monospace';
    const lx = clamp(this.xAt(span.start) + 6, 6, Math.max(6, this.xAt(span.end) - 60));
    const tw = c.measureText(label).width + 12;
    c.fillStyle = 'rgba(8,11,21,0.7)'; rr(c, lx, y + 6, tw, 18, 6); c.fill();
    c.fillStyle = col.a; c.textBaseline = 'middle'; c.fillText(label, lx + 6, y + 15.5);
  }

  /** Waveform between timeline times [ta, tb); map(t) -> source seconds. */
  _wave(src, ta, tb, map, mid, half, style) {
    const c = this.ctx, w = this.width;
    let xa = Math.max(0, Math.floor(this.xAt(ta))), xb = Math.min(w, Math.ceil(this.xAt(tb)));
    if (xb <= xa) return;
    const peaks = src.peaks, rate = src.peakRate * (src.timeScale || 1), n = peaks.length; // preview: raw time = track time x speed
    const scale = displayScale(src);
    c.beginPath();
    for (let x = xa; x < xb; x++) {
      const t0 = Math.max(ta, this.timeAt(x)), t1 = Math.min(tb, this.timeAt(x + 1));
      if (t1 <= t0) continue;
      let s0 = map(t0), s1 = s0 + (t1 - t0);
      let i0 = Math.floor(s0 * rate), i1 = Math.max(i0 + 1, Math.ceil(s1 * rate));
      let m = 0;
      for (let k = Math.max(0, i0); k < Math.min(n, i1); k++) if (peaks[k] > m) m = peaks[k];
      const hh = Math.max(0.7, Math.min(1, m * scale) * half);
      c.rect(x, mid - hh, 1, hh * 2);
    }
    c.fillStyle = style; c.fill();
  }

  _ticks() {
    const target = 80 / this.pps;
    const step = STEPS.find((s) => s >= target) || 600;
    const minor = step / (String(step).startsWith('2') ? 4 : 5);
    return { step, minor };
  }
  _label(t, step) {
    if (step >= 1) { const m = Math.floor(t / 60), s = Math.round(t - m * 60); return `${m}:${String(s).padStart(2, '0')}`; }
    return t.toFixed(step >= 0.1 ? 1 : 2);
  }

  // ---------------------------------------------------------------- overview strip
  /** Whole project in miniature + the visible window. Drag it to scroll. */
  _drawOverview() {
    const c = this.octx, w = this.width, H = OV_H;
    if (!c) return;
    c.clearRect(0, 0, w, H);
    c.fillStyle = 'rgba(255,255,255,0.035)'; rr(c, 0, 2, w, H - 4, 8); c.fill();
    const total = this.maxTime(), S = this.store.sources, n = this.store.tracks.length || 1;
    const k = (w - 8) / total, rowH = Math.max(2, (H - 10) / n);
    this.store.tracks.forEach((t, i) => {
      if (!hasAudio(t, S)) return;
      const col = COLORS[t.type] || COLORS.voice;
      c.fillStyle = hexA(col.base, t.muted ? 0.3 : 0.75);
      const span = trackSpan(t, this.store.project, S);
      const parts = span.loop ? [[span.start, span.end]] : liveSegs(t).map((g) => [g.start, segEnd(g)]);
      for (const [a, b] of parts) c.fillRect(4 + a * k, 5 + i * rowH, Math.max(1.5, (b - a) * k), Math.max(1.5, rowH - 1.5));
    });
    // playhead
    c.fillStyle = '#F4F6FF'; c.fillRect(4 + this.player.position * k, 3, 1.5, H - 6);
    // visible window
    const vx = 4 + Math.max(0, this.x0) * k, vw = Math.max(14, (this.width / this.pps) * k);
    c.fillStyle = 'rgba(73,231,245,0.14)'; rr(c, vx, 2, Math.min(vw, w - vx), H - 4, 7); c.fill();
    c.strokeStyle = 'rgba(73,231,245,0.85)'; c.lineWidth = 1.5; c.stroke(); c.lineWidth = 1;
  }
  _bindOverview() {
    const el = this.ov;
    let drag = null;
    const toTime = (x) => ((x - 4) / Math.max(1, this.width - 8)) * this.maxTime();
    el.addEventListener('pointerdown', (e) => {
      el.setPointerCapture(e.pointerId);
      const x = e.clientX - el.getBoundingClientRect().left;
      const vis = this.width / this.pps, t = toTime(x);
      // grab the window where it is, or jump so the tap point is centred
      if (t < this.x0 || t > this.x0 + vis) { this.x0 = t - vis / 2; this._clampView(); this.request(); }
      drag = { x, x00: this.x0 };
    });
    el.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const x = e.clientX - el.getBoundingClientRect().left;
      this.x0 = drag.x00 + (toTime(x) - toTime(drag.x));
      this._clampView(); this.request();
    });
    const end = () => { drag = null; };
    el.addEventListener('pointerup', end); el.addEventListener('pointercancel', end);
  }

  // ---------------------------------------------------------------- snapping
  _snapCandidates(excludeSegIds) {
    const S = this.store.sources, c = [0, this.player.position];
    for (const t of this.store.tracks) {
      if (!hasAudio(t, S)) continue;
      for (const g of liveSegs(t)) {
        if (excludeSegIds.has(g.id)) continue;
        c.push(g.start, segEnd(g));
      }
      const sp = trackSpan(t, this.store.project, S);
      c.push(sp.end);
    }
    return c;
  }
  _snap(t, exclude = new Set()) {
    if (!this.snap) return { t, hit: false };
    let best = t, bd = SNAP_PX / this.pps, hit = false;
    for (const cnd of this._snapCandidates(exclude)) {
      const d = Math.abs(cnd - t);
      if (d < bd) { bd = d; best = cnd; hit = true; }
    }
    if (!hit) { // grid
      const { minor } = this._ticks();
      const g = Math.round(t / minor) * minor;
      if (Math.abs(g - t) < (SNAP_PX * 0.6) / this.pps) { best = g; hit = true; }
    }
    return { t: best, hit };
  }

  // ---------------------------------------------------------------- input
  _bind() {
    const el = this.canvas;
    el.addEventListener('pointerdown', (e) => this._down(e));
    el.addEventListener('pointermove', (e) => this._move(e));
    el.addEventListener('pointerup', (e) => this._up(e));
    el.addEventListener('pointercancel', (e) => this._up(e, true));
    el.addEventListener('wheel', (e) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      if (!e.ctrlKey && !e.shiftKey && this.maxScrollY > 0 && Math.abs(e.deltaY) > Math.abs(e.deltaX)) this.setScrollY(this.scrollY + e.deltaY);
      else if (e.ctrlKey || Math.abs(e.deltaY) > Math.abs(e.deltaX) && !e.shiftKey) this.zoom(Math.exp(-e.deltaY * 0.0025), e.clientX - r.left);
      else { this.x0 += (e.deltaX || e.deltaY) / this.pps; this._clampView(); this.request(); }
    }, { passive: false });
  }
  _pt(e) { const r = this.canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }

  _hit(x, y) {
    if (y < RULER + 2) return { zone: 'ruler' };
    const i = Math.floor((y - TOP + this.scrollY) / (this.lh + this.gp));
    const t = this.store.tracks[i];
    if (!t || y < this.laneY(i) || y > this.laneY(i) + this.lh) return { zone: 'empty' };
    if (!hasAudio(t, this.store.sources)) return { zone: 'lane', track: t };
    const segs = liveSegs(t);
    const span = trackSpan(t, this.store.project, this.store.sources);
    const sel = this.store.selectedId === t.id;
    const hitPx = sel ? HANDLE_HIT : HANDLE_HIT * 0.75;
    // nearest handle first (selected segment wins ties)
    let best = null;
    for (const g of segs) {
      for (const [zone, tx] of [['trimL', g.start], ['trimR', segEnd(g)]]) {
        const d = Math.abs(x - this.xAt(tx)) - (sel && g.id === this.store.selectedSegId ? 2 : 0);
        if (d < hitPx && (!best || d < best.d)) best = { zone, track: t, seg: g, d };
      }
    }
    if (best) return best;
    const tm = this.timeAt(x);
    for (const g of [...segs].reverse()) {
      const end = span.loop ? span.end : segEnd(g);
      if (tm >= g.start && tm <= end) return { zone: 'clip', track: t, seg: g };
    }
    return { zone: 'lane', track: t };
  }

  _down(e) {
    this.canvas.setPointerCapture(e.pointerId);
    const p = this._pt(e);
    this.pointers.set(e.pointerId, p);
    if (this.pointers.size === 2) { // pinch
      this._cancelDrag();
      const [a, b] = [...this.pointers.values()];
      this.drag = { mode: 'pinch', d0: Math.hypot(a.x - b.x, a.y - b.y) || 1, pps0: this.pps, tc: this.timeAt((a.x + b.x) / 2) };
      return;
    }
    if (this.pointers.size > 2) return;
    const hit = this._hit(p.x, p.y);
    this.drag = { mode: 'pending', hit, x: p.x, y: p.y, x00: this.x0, moved: false };
    if (hit.seg) this.drag.orig = hit.track.segments.map((g) => ({ ...g }));
    if (hit.zone === 'trimL' || hit.zone === 'trimR') this._startEdit(hit); // handles react immediately
  }

  _startEdit(hit) {
    this.drag.mode = hit.zone === 'clip' ? 'move' : hit.zone;
    this.store.select(hit.track.id, hit.seg.id);
    this.store.begin();
  }

  _move(e) {
    if (!this.pointers.has(e.pointerId)) return;
    const p = this._pt(e);
    this.pointers.set(e.pointerId, p);
    const d = this.drag;
    if (!d) return;
    if (d.mode === 'pinch') {
      const [a, b] = [...this.pointers.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      const cx = (a.x + b.x) / 2;
      this.pps = clamp(d.pps0 * (dist / d.d0), 0.5, 2000);
      this.x0 = d.tc - cx / this.pps;
      this._clampView(); this.request(); this.onZoom && this.onZoom();
      return;
    }
    const dx = p.x - d.x;
    if (d.mode === 'pending') {
      if (Math.abs(dx) < DRAG_PX && Math.abs(p.y - d.y) < DRAG_PX) return;
      const z = d.hit.zone;
      if (z !== 'ruler' && this.maxScrollY > 0 && Math.abs(p.y - d.y) > Math.abs(dx)) { d.mode = 'vscroll'; d.sy0 = this.scrollY; }
      else if (z === 'clip') this._startEdit(d.hit);
      else if (z === 'ruler') d.mode = 'scrub';
      else d.mode = 'pan';
    }
    d.moved = true;
    if (d.mode === 'vscroll') { this.setScrollY(d.sy0 - (p.y - d.y)); return; }
    if (d.mode === 'pan') { this.x0 = d.x00 - dx / this.pps; this._clampView(); this.request(); return; }
    if (d.mode === 'scrub') { this.player.seek(Math.max(0, this.timeAt(p.x))); this._showTip(p.x, fmtTime(this.player.position)); return; }

    // edits (auto-scroll near the edges)
    if (p.x < 20) this.x0 -= 4 / this.pps; else if (p.x > this.width - 20) this.x0 += 4 / this.pps;
    const t = d.hit.track, src = this.store.source(t);
    const o = d.orig.find((g) => g.id === d.hit.seg.id);
    const delta = this.timeAt(p.x) - this.timeAt(d.x) + (this.x0 - d.x00);
    const len = o.trimEnd - o.trimStart;
    let tipText = '';
    this.store.update((proj) => {
      const tr = proj.tracks.find((x) => x.id === t.id);
      const sg = tr.segments.find((g) => g.id === o.id);
      if (d.mode === 'move') {
        const group = this.link ? d.orig : [o];
        const minStart = Math.min(...group.map((g) => g.start));
        const ex = new Set(group.map((g) => g.id));
        let ns = Math.max(0, o.start + delta);
        const a = this._snap(ns, ex), b = this._snap(ns + len, ex);
        if (a.hit && (!b.hit || Math.abs(a.t - ns) <= Math.abs(b.t - ns - len))) ns = a.t;
        else if (b.hit) ns = b.t - len;
        let shift = ns - o.start;
        shift = Math.max(shift, -minStart); // nothing before 0
        for (const g of group) tr.segments.find((x) => x.id === g.id).start = g.start + shift;
        tipText = (this.link ? 'track ' : 'start ') + fmtTime(sg.start);
      } else if (d.mode === 'trimL') {
        let ns = this._snap(o.start + delta, new Set([o.id])).t;
        let dd = clamp(ns - o.start, Math.max(-o.trimStart, -o.start), len - MIN_SEG);
        sg.trimStart = o.trimStart + dd; sg.start = o.start + dd;
        tipText = 'in ' + fmtTime(sg.trimStart);
      } else if (d.mode === 'trimR') {
        const ne = this._snap(o.start + len + delta, new Set([o.id])).t;
        sg.trimEnd = clamp(o.trimStart + (ne - o.start), o.trimStart + MIN_SEG, srcDur(src));
        tipText = 'out ' + fmtTime(sg.trimEnd) + '  (' + (sg.trimEnd - sg.trimStart).toFixed(2) + 's)';
      }
    }, 'structure');
    this._showTip(p.x, tipText);
  }

  _up(e, cancelled = false) {
    this.pointers.delete(e.pointerId);
    const d = this.drag;
    if (!d) return;
    if (d.mode === 'pinch') { if (this.pointers.size === 0) this.drag = null; return; }
    this.drag = null;
    this._hideTip();
    if (d.mode === 'move' || d.mode === 'trimL' || d.mode === 'trimR') {
      if (cancelled) { this.store.commit(); this.store.undo(); }
      else this.store.commit();
      return;
    }
    if (!d.moved && !cancelled) { // tap: select segment + seek
      const tm = this.timeAt(d.x);
      if (d.hit.track) this.store.select(d.hit.track.id, d.hit.seg?.id);
      this.player.seek(Math.max(0, this._snap(tm).t));
    }
  }
  _cancelDrag() {
    const d = this.drag;
    if (d && (d.mode === 'move' || d.mode === 'trimL' || d.mode === 'trimR')) this.store.commit();
    this.drag = null; this._hideTip();
  }
  _showTip(x, text) {
    if (!text) return;
    this.tip.textContent = text;
    this.tip.style.left = clamp(x, 50, this.width - 50) + 'px';
    this.tip.classList.remove('hidden');
  }
  _hideTip() { this.tip.classList.add('hidden'); }
}

function rr(c, x, y, w, h, r) {
  r = Math.min(r, w / 2, h / 2);
  c.beginPath();
  c.moveTo(x + r, y); c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r);
  c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r); c.closePath();
}
function hexA(hex, a) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`;
}

/** Mini waveform for the home screen cards. */
export function drawMini(canvas, src, t, color) {
  const dpr = window.devicePixelRatio || 1, w = canvas.clientWidth || 200, hh = canvas.clientHeight || 30;
  canvas.width = w * dpr; canvas.height = hh * dpr;
  const c = canvas.getContext('2d'); c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.clearRect(0, 0, w, hh);
  if (!src) return;
  const dur = srcDur(src), peaks = src.peaks, rate = src.peakRate * (src.timeScale || 1), scale = displayScale(src);
  const grad = c.createLinearGradient(0, 0, w, 0);
  grad.addColorStop(0, color[0]); grad.addColorStop(1, color[1]);
  for (const pass of [0, 1]) {
    c.beginPath();
    for (let x = 0; x < w; x += 2) {
      const s0 = (x / w) * dur, s1 = ((x + 2) / w) * dur;
      const inTrim = t.segments.some((g) => s1 > g.trimStart && s0 < g.trimEnd);
      if ((pass === 1) !== inTrim) continue;
      let m = 0;
      for (let k = Math.floor(s0 * rate); k < Math.ceil(s1 * rate) && k < peaks.length; k++) if (peaks[k] > m) m = peaks[k];
      const v = Math.max(0.5, Math.min(1, m * scale) * (hh / 2 - 1));
      c.rect(x, hh / 2 - v, 1.4, v * 2);
    }
    c.fillStyle = pass ? grad : 'rgba(160,170,200,0.25)';
    c.fill();
  }
}

/** Waveforms are drawn normalised to the file's own peak (display only). */
function displayScale(src) {
  if (src._scale == null) {
    let m = 0; const p = src.peaks;
    for (let i = 0; i < p.length; i++) if (p[i] > m) m = p[i];
    src._scale = 0.95 / Math.max(m, 0.02);
  }
  return src._scale;
}
