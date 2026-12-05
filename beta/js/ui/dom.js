// Tiny DOM builder + reusable controls.
import { icon } from './icons.js';
import { clamp } from '../core/util.js';

export function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'html') el.innerHTML = v;
    else if (k in el && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  append(el, kids);
  return el;
}
function append(el, kids) {
  for (const k of kids.flat(Infinity)) {
    if (k == null || k === false) continue;
    el.appendChild(k instanceof Node ? k : document.createTextNode(String(k)));
  }
}
export const $ = (sel, root = document) => root.querySelector(sel);
export function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); return el; }
export { icon };

export function iconBtn(name, onClick, { title = '', cls = '' } = {}) {
  return h('button', { class: 'icon-btn ' + cls, title, 'aria-label': title, onClick }, icon(name));
}

/**
 * Slider bound to a numeric value. onInput fires while dragging, onCommit at
 * the end (used to close an undo gesture).
 */
/**
 * Scroll-safe slider. The native range input is display-only; touches are
 * handled on a wrapper (touch-action: pan-y) so that
 *  • a vertical swipe scrolls the page and never changes the value,
 *  • the value changes only after a clearly horizontal drag (relative to the
 *    current value — tapping the track does not jump),
 *  • a slider inside a disabled block (.off / inert / disabled) is locked.
 * Keyboard / accessibility still work through the focusable input.
 * onInput fires while dragging, onCommit at the end (closes an undo gesture).
 */
export function slider({ min, max, step = 0.01, value, color, onInput, onStart, onCommit, format }) {
  const inp = h('input', { type: 'range', min, max, step, tabindex: 0 });
  inp.value = value;
  const wrap = h('span', { class: 'range-wrap' }, inp);
  const paint = () => {
    const p = ((inp.value - min) / (max - min)) * 100;
    inp.style.setProperty('--p', clamp(p, 0, 100) + '%');
    if (color) inp.style.setProperty('--c', color);
  };
  let active = false, valEl = null;
  const emit = () => {
    if (!active) { active = true; onStart && onStart(); }
    paint(); onInput && onInput(parseFloat(inp.value));
    if (valEl && format) valEl.textContent = format(parseFloat(inp.value));
  };
  const commit = () => { if (!active) return; active = false; onCommit && onCommit(parseFloat(inp.value)); };
  // keyboard / assistive input on the native control
  inp.addEventListener('input', emit);
  inp.addEventListener('change', commit);

  const locked = () => inp.disabled || !!wrap.closest('.off, [inert], .locked');
  let g = null; // gesture
  wrap.addEventListener('pointerdown', (e) => {
    if (locked() || (e.pointerType === 'mouse' && e.button !== 0)) return;
    g = { id: e.pointerId, x: e.clientX, y: e.clientY, v: parseFloat(inp.value), drag: false,
      slop: e.pointerType === 'mouse' ? 2 : 10 };
  });
  wrap.addEventListener('pointermove', (e) => {
    if (!g || e.pointerId !== g.id) return;
    const dx = e.clientX - g.x, dy = e.clientY - g.y;
    if (!g.drag) {
      if (Math.abs(dy) > g.slop && Math.abs(dy) >= Math.abs(dx)) { g = null; return; } // vertical: it's a scroll
      if (Math.abs(dx) < g.slop) return;
      g.drag = true; g.x = e.clientX;                                          // horizontal: start dragging
      try { wrap.setPointerCapture(e.pointerId); } catch (_) {}
      wrap.classList.add('dragging');
      return;
    }
    e.preventDefault();
    const w = Math.max(40, wrap.clientWidth - 22);
    const v = clamp(g.v + ((e.clientX - g.x) / w) * (max - min), min, max);
    const before = inp.value;
    inp.value = v; // the input snaps to `step`
    if (inp.value !== before) emit();
  });
  const end = (e) => {
    if (!g || e.pointerId !== g.id) return;
    const dragged = g.drag; g = null;
    wrap.classList.remove('dragging');
    if (dragged) commit();
  };
  wrap.addEventListener('pointerup', end);
  wrap.addEventListener('pointercancel', end);
  wrap.addEventListener('lostpointercapture', end);

  wrap.input = inp;
  wrap.set = (v) => { if (!active) { inp.value = v; paint(); if (valEl && format) valEl.textContent = format(v); } };
  wrap.bindValue = (el) => { valEl = el; if (format) el.textContent = format(parseFloat(inp.value)); };
  wrap.setDisabled = (d) => { inp.disabled = !!d; wrap.classList.toggle('locked', !!d); };
  paint();
  return wrap;
}

/** Labelled slider row. */
export function control({ label, iconName, color, ...opts }) {
  const val = h('span', { class: 'value num' });
  const s = slider({ color, ...opts });
  s.bindValue(val);
  const row = h('div', { class: 'ctl', style: color ? { '--c': color } : null },
    h('div', { class: 'ctl-head' }, iconName ? icon(iconName) : null, h('span', { class: 'label' }, label), val),
    s);
  row.slider = s;
  return row;
}

export function toggle(checked, onChange) {
  const inp = h('input', { type: 'checkbox', role: 'switch' });
  inp.checked = !!checked;
  inp.addEventListener('change', () => onChange(inp.checked));
  const w = h('label', { class: 'switch' }, inp, h('span'));
  w.set = (v) => { inp.checked = !!v; };
  w.input = inp;
  return w;
}

export function toggleRow({ label, sub, iconName, color, checked, onChange }) {
  const t = toggle(checked, onChange);
  const row = h('div', { class: 'toggle-row', style: color ? { '--c': color } : null },
    iconName ? icon(iconName, 'ic') : null,
    h('div', { class: 'label' }, label, sub ? h('small', {}, sub) : null), t);
  row.toggle = t;
  return row;
}

/** Segmented control: items [{value, label, icon?}] */
export function segmented(items, value, onChange) {
  const el = h('div', { class: 'seg' });
  const btns = items.map((it) => {
    const b = h('button', { type: 'button', onClick: () => { set(it.value); onChange(it.value); } },
      it.icon ? icon(it.icon) : null, it.label);
    b.dataset.v = it.value;
    el.appendChild(b);
    return b;
  });
  const set = (v) => btns.forEach((b) => b.classList.toggle('on', b.dataset.v === String(v)));
  set(value);
  el.set = set;
  return el;
}

/** Time/number stepper with fine-adjust buttons. */
export function stepper({ value, steps = [0.01, 0.1, 1], min = 0, max = Infinity, decimals = 3, onChange }) {
  const inp = h('input', { type: 'text', inputmode: 'decimal', spellcheck: false });
  const show = (v) => { inp.value = Number(v).toFixed(decimals); };
  show(value);
  const apply = (v) => { v = clamp(v, min, typeof max === 'function' ? max() : max); show(v); onChange(v); };
  inp.addEventListener('change', () => {
    const v = parseFloat(inp.value.replace(/[۰-۹]/g, (d) => '۰۱۲۳۴۵۶۷۸۹'.indexOf(d)).replace(',', '.'));
    if (isFinite(v)) apply(v); else show(value);
  });
  const btn = (d) => h('button', { type: 'button', onClick: () => apply(parseFloat(inp.value) + d) }, (d > 0 ? '+' : '−') + Math.abs(d));
  const el = h('div', { class: 'stepper' },
    ...[...steps].reverse().map((s) => btn(-s)), inp, ...steps.map((s) => btn(s)));
  el.set = (v) => { if (document.activeElement !== inp) { value = v; show(v); } };
  return el;
}

// ---------------------------------------------------------------- feedback
export function toast(msg, kind = '', ms = 3200) {
  const root = document.getElementById('toasts');
  const t = h('div', { class: 'toast ' + kind }, msg);
  root.appendChild(t);
  while (root.children.length > 3) root.firstChild.remove();
  setTimeout(() => t.remove(), ms);
}

let sheetStack = [];
export function openSheet(title, content, { onClose } = {}) {
  const root = document.getElementById('sheet-root');
  const back = h('div', { class: 'sheet-back' });
  const sh = h('div', { class: 'sheet', role: 'dialog', 'aria-modal': 'true' }, title ? h('h3', {}, title) : null, content);
  const close = () => {
    back.remove(); sh.remove();
    sheetStack = sheetStack.filter((x) => x !== close);
    onClose && onClose();
  };
  back.addEventListener('click', close);
  root.append(back, sh);
  sheetStack.push(close);
  return close;
}
export function closeTopSheet() {
  const c = sheetStack[sheetStack.length - 1];
  if (c) { c(); return true; }
  return false;
}

export function confirmSheet(title, text, okLabel, danger = false) {
  return new Promise((res) => {
    let done = false;
    const close = openSheet(title, h('div', {},
      h('p', { class: 'muted', style: { marginTop: 0 } }, text),
      h('div', { class: 'row' },
        h('button', { class: 'btn grow' + (danger ? ' danger' : ''), onClick: () => { done = true; close(); res(true); } }, okLabel),
        h('button', { class: 'btn grow', onClick: () => close() }, 'انصراف'))), { onClose: () => { if (!done) res(false); } });
  });
}

export function busy(text) {
  const box = h('div', { class: 'loading-overlay' }, h('div', { class: 'box' }, h('div', { class: 'spinner' }), h('div', { class: 'msg' }, text)));
  document.body.appendChild(box);
  return { set: (t) => { box.querySelector('.msg').textContent = t; }, close: () => box.remove() };
}
