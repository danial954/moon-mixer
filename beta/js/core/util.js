// Small shared helpers (no DOM).
export const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
export const uid = () => Math.random().toString(36).slice(2, 9) + Date.now().toString(36).slice(-4);
export const dbToGain = (db) => Math.pow(10, db / 20);
export const gainToDb = (g) => (g <= 0 ? -Infinity : 20 * Math.log10(g));
export const yieldUI = () => new Promise((r) => setTimeout(r, 0));
export const round = (v, d = 3) => Math.round(v * 10 ** d) / 10 ** d;

/** 75.234 -> "01:15.23" (always LTR, Latin digits for technical values) */
export function fmtTime(sec, cs = true) {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  const ss = cs ? s.toFixed(2).padStart(5, '0') : String(Math.floor(s)).padStart(2, '0');
  return `${String(m).padStart(2, '0')}:${ss}`;
}

export function fmtBytes(n) {
  if (!isFinite(n)) return '—';
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1048576).toFixed(2) + ' MB';
}

export function fmtDb(db) {
  if (!isFinite(db)) return '-∞ dB';
  return (db > 0 ? '+' : '') + db.toFixed(1) + ' dB';
}

export function extOf(name = '') {
  const i = name.lastIndexOf('.');
  return i < 0 ? '' : name.slice(i + 1).toLowerCase();
}

export function debounce(fn, ms) {
  let t;
  const d = (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
  d.cancel = () => clearTimeout(t);
  return d;
}

export class Emitter {
  constructor() { this._h = new Map(); }
  on(ev, fn) {
    if (!this._h.has(ev)) this._h.set(ev, new Set());
    this._h.get(ev).add(fn);
    return () => this._h.get(ev)?.delete(fn);
  }
  emit(ev, ...a) { this._h.get(ev)?.forEach((fn) => { try { fn(...a); } catch (e) { console.error(e); } }); }
}

export class AppError extends Error {
  constructor(message, code = 'error', detail = '') { super(message); this.code = code; this.detail = detail; }
}
