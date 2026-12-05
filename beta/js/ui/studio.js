// Recording studio: teleprompter + microphone takes over the project's music.
import { h, icon, iconBtn, toggleRow, segmented, stepper, toast, openSheet, control } from './dom.js';
import { Recorder, MIC_MODES, loadRecSettings, saveRecSettings, canRecord } from '../audio/recorder.js';
import { fmtTime, clamp, gainToDb } from '../core/util.js';
import { keepScreenOn } from '../platform.js';

export function openStudio(app) {
  const { store, player } = app;
  if (!canRecord()) { toast('ضبط صدا در این مرورگر در دسترس نیست (به HTTPS و مرورگر جدید نیاز است).', 'err', 6000); return; }
  const S = loadRecSettings();
  const save = () => saveRecSettings(S);
  const rec = new Recorder(player);
  let state = 'idle'; // idle | opening | countdown | recording | review
  let from = Math.max(0, player.pos);
  let lastTake = null, raf = 0, tStart = 0, scrollY = 0, scrollPaused = false, lastFrame = 0;
  let withMusic = true;

  // ---------------------------------------------------------------- teleprompter
  const text = h('div', { class: 'tp-text', dir: 'rtl' });
  const tp = h('div', { class: 'tp', onClick: () => { if (state === 'recording') { scrollPaused = !scrollPaused; tpHint.textContent = scrollPaused ? 'مکث — برای ادامه لمس کنید' : ''; } } }, text);
  const tpHint = h('div', { class: 'tp-hint' });
  const renderText = () => {
    const s = (store.project.script || '').trim();
    text.textContent = s || 'متن دکلمه را این‌جا بنویسید تا هنگام ضبط آرام بالا برود. («ویرایش متن» را بزنید)';
    text.classList.toggle('placeholder', !s);
    text.style.fontSize = S.font + 'px';
  };
  const setScroll = (y) => { scrollY = Math.max(0, y); text.style.transform = `translateY(${-scrollY}px)`; };
  const editText = () => {
    const ta = h('textarea', { class: 'input tp-edit', dir: 'rtl', rows: 10, placeholder: 'متن شعر یا دکلمه…' });
    ta.value = store.project.script || '';
    const close = openSheet('متن تله‌پرامپتر', h('div', {}, ta, h('div', { class: 'footer-space' }),
      h('button', { class: 'btn primary block', onClick: () => { store.update((p) => { p.script = ta.value; }, 'param'); renderText(); setScroll(0); close(); } }, 'ذخیره متن')));
    setTimeout(() => ta.focus(), 60);
  };

  // ---------------------------------------------------------------- controls
  const meterBar = h('i'), clipTag = h('span', { class: 'rec-clip' }, 'CLIP');
  const elapsed = h('div', { class: 'rec-time num' }, '00:00.00');
  const recBtn = h('button', { class: 'rec-btn', 'aria-label': 'ضبط', onClick: () => onRec() }, h('span'));
  const info = h('div', { class: 'rec-info' });
  const countdown = h('div', { class: 'rec-count hidden' });
  const review = h('div', { class: 'rec-review hidden' });
  const hasMusic = () => player.duration > 0;
  const musicRow = toggleRow({ label: 'پخش بقیه ترک‌ها هنگام ضبط', sub: 'با هدفون گوش کنید تا صدای موسیقی وارد میکروفون نشود', iconName: 'music', checked: true, onChange: (on) => { withMusic = on; } });
  const updInfo = () => {
    info.textContent = `شروع ضبط از ${fmtTime(from)}` + (hasMusic() ? '' : ' • پروژه هنوز صدای دیگری ندارد');
    musicRow.classList.toggle('hidden', !hasMusic());
  };

  const settings = h('details', { class: 'rec-settings' },
    h('summary', {}, icon('sliders'), 'تنظیمات میکروفون و متن'),
    h('div', { class: 'field-label' }, 'پردازش صدای سیستم (iPhone / Android)'),
    segmented(Object.entries(MIC_MODES).map(([k, m]) => ({ value: k, label: m.label })), S.mode, (v) => { S.mode = v; save(); agcRow.classList.toggle('hidden', v === 'raw'); }),
    h('p', { class: 'muted small', style: { margin: '6px 2px' } },
      '«خودکار»: حذف نویز گوشی روشن، حذف اکو خاموش (بهترین کیفیت با هدفون). «کامل»: حذف اکو هم روشن (وقتی موسیقی از بلندگو پخش می‌شود). «خام»: بدون هیچ پردازشی.'),
    (() => { const r = toggleRow({ label: 'تنظیم خودکار بلندی (AGC)', sub: 'یکنواخت می‌کند، ولی ممکن است بخش‌های آرام دکلمه را بلند کند', iconName: 'volume', checked: S.agc, onChange: (on) => { S.agc = on; save(); } }); return r; })(),
    h('div', { class: 'field-label' }, h('span', {}, 'جبران تأخیر (میلی‌ثانیه)'), h('span', { class: 'muted' }, 'اگر صدا دیرتر از موسیقی بود، عدد را بیشتر کنید')),
    stepper({ value: S.latencyMs, steps: [10, 50], min: -300, max: 500, decimals: 0, onChange: (v) => { S.latencyMs = Math.round(v); save(); } }),
    control({ label: 'سرعت اسکرول متن', iconName: 'sliders', min: 5, max: 90, step: 1, value: S.speed, format: (x) => Math.round(x) + ' px/s', onInput: (x) => { S.speed = x; }, onCommit: () => save() }),
    control({ label: 'اندازه متن', iconName: 'edit', min: 16, max: 44, step: 1, value: S.font, format: (x) => Math.round(x) + 'px', onInput: (x) => { S.font = x; text.style.fontSize = x + 'px'; }, onCommit: () => save() }));
  const agcRow = settings.querySelectorAll('.toggle-row')[0];
  if (S.mode === 'raw') agcRow.classList.add('hidden');

  const root = h('div', { class: 'studio', role: 'dialog', 'aria-label': 'استودیو ضبط' },
    h('div', { class: 'topbar' }, iconBtn('x', () => close(), { title: 'بستن' }), h('div', { class: 'title' }, 'استودیو ضبط'),
      iconBtn('edit', () => editText(), { title: 'ویرایش متن' })),
    h('div', { class: 'tp-wrap' }, tp, tpHint, countdown),
    h('div', { class: 'rec-panel' },
      h('div', { class: 'rec-meter' }, h('span', { class: 'muted small' }, 'MIC'), h('div', { class: 'bar' }, meterBar), clipTag),
      h('div', { class: 'rec-row' }, elapsed, recBtn, h('button', { class: 'btn small', onClick: () => { from = 0; setScroll(0); updInfo(); } }, icon('toStart'), 'از ابتدا')),
      info, review, musicRow, settings));
  document.body.appendChild(root);
  renderText(); updInfo();
  app.studioOpen = true;

  // ---------------------------------------------------------------- loop
  let hold = 0;
  const tick = (ts) => {
    const lvl = (hold = Math.max(rec.level(), hold * 0.93)); // peak hold, slow fall
    meterBar.style.transform = `scaleX(${clamp((gainToDb(lvl) + 60) / 60, 0, 1)})`;
    clipTag.classList.toggle('on', lvl > 0.98);
    if (state === 'recording') {
      const dt = lastFrame ? (ts - lastFrame) / 1000 : 0;
      if (!scrollPaused) setScroll(scrollY + S.speed * dt);
      elapsed.textContent = fmtTime((performance.now() - tStart) / 1000);
    }
    lastFrame = ts;
    raf = requestAnimationFrame(tick);
  };

  async function ensureMic() {
    if (rec.stream) return true;
    state = 'opening';
    try { player.readyContext(); await rec.open(S); state = 'idle'; return true; }
    catch (e) { state = 'idle'; toast(e.message, 'err', 7000); return false; }
  }

  async function onRec() {
    if (state === 'recording') return stopRec();
    if (state !== 'idle' && state !== 'review') return;
    review.classList.add('hidden');
    // the mic must live on the context that will play the music
    if (rec.stream && (player.ctx !== rec.ctx || rec.ctx.state === 'closed' || player._needFresh())) rec.close();
    if (!(await ensureMic())) return;
    player._lastStop = 0; player._stale = false;
    if (!raf) raf = requestAnimationFrame(tick);
    // 3-2-1
    state = 'countdown';
    countdown.classList.remove('hidden');
    for (const n of [3, 2, 1]) { countdown.textContent = n; await new Promise((r) => setTimeout(r, 750)); if (state !== 'countdown') return; }
    countdown.classList.add('hidden');
    keepScreenOn(true);
    let anchor;
    if (withMusic && hasMusic()) {
      await player.play(from);
      if (!player.playing) { state = 'idle'; keepScreenOn(false); return; }
      anchor = player.anchor();
    } else {
      anchor = { ctxTime: rec.ctx.currentTime, timeline: from };
    }
    rec.start(anchor);
    state = 'recording'; tStart = performance.now(); scrollPaused = false; lastFrame = 0;
    recBtn.classList.add('on'); root.classList.add('recording');
  }

  async function stopRec() {
    state = 'saving';
    recBtn.classList.remove('on'); root.classList.remove('recording');
    player.pause();
    keepScreenOn(false);
    try {
      const r = await rec.stop(S);
      if (!r) { state = 'idle'; toast('صدایی ضبط نشد.', 'err'); return; }
      lastTake = await app.addTake(r.buffer, r.start);
      state = 'review';
      showReview(r);
    } catch (e) { state = 'idle'; toast(e.message || String(e), 'err', 6000); }
  }

  function showReview(r) {
    const t = lastTake;
    review.replaceChildren(
      h('div', { style: { fontWeight: 600 } }, `«${t.name}» اضافه شد • ${fmtTime(r.buffer.duration)} • از ${fmtTime(r.start)}`),
      h('div', { class: 'row wrap', style: { marginTop: '8px' } },
        h('button', { class: 'btn small', onClick: () => player.play(Math.max(0, r.start - 0.5)) }, icon('play'), 'گوش دادن'),
        h('button', { class: 'btn small', onClick: () => player.pause() }, icon('pause')),
        h('button', { class: 'btn small danger', onClick: () => { player.pause(); store.removeTrack(t.id); lastTake = null; review.classList.add('hidden'); state = 'idle'; setScroll(0); toast('برداشت حذف شد؛ دوباره ضبط کنید.'); } }, icon('trash'), 'حذف و ضبط دوباره'),
        h('button', { class: 'btn small', onClick: () => { player.pause(); store.update((p) => { const x = p.tracks.find((y) => y.id === t.id); if (x) x.muted = true; }, 'param'); review.classList.add('hidden'); state = 'idle'; setScroll(0); toast(`«${t.name}» بی‌صدا شد؛ برداشت بعدی را ضبط کنید. بعداً با M/S مقایسه کنید.`); } }, icon('mic'), 'برداشت دیگر'),
        h('button', { class: 'btn small', onClick: () => close(true) }, icon('check'), 'تمام')));
    review.classList.remove('hidden');
  }

  let close = function (done = false) {
    if (state === 'recording') { toast('اول ضبط را متوقف کنید.'); return; }
    cancelAnimationFrame(raf); raf = 0;
    player.pause();
    rec.close();
    keepScreenOn(false);
    root.remove();
    app.studioOpen = false;
    app.studioClose = null;
    if (done && lastTake) { store.select(lastTake.id); app.show('editor'); }
  };
  app.studioClose = () => { if (state === 'recording') stopRec(); else close(); return true; };
  // leaving the app stops a take (the system may cut the microphone anyway)
  const onHide = () => { if (document.hidden && state === 'recording') stopRec(); };
  document.addEventListener('visibilitychange', onHide);
  const closeBase = close;
  close = (done) => { document.removeEventListener('visibilitychange', onHide); closeBase(done); };
  raf = requestAnimationFrame(tick);
  // open the microphone right away (we are inside the user's tap)
  ensureMic();
}
