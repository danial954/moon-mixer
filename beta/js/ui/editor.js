// Editor: timeline + transport + Track / Effects / Master panels.
import { h, icon, clear, iconBtn, control, toggle, toggleRow, segmented, stepper, toast, openSheet } from './dom.js';
import { Timeline } from './timeline.js';
import { fmtTime, fmtDb, gainToDb, clamp } from '../core/util.js';
import { trackSpan, segLen, segEnd, liveSegs, canLoop, normGain, segNormGain, srcDur, hasAudio, processedReady, segView as viewOfSeg } from '../audio/timing.js';
import { COMP_PRESETS, MIN_SEG, MAX_TRACKS, createSegFx } from '../core/project.js';
import { LOUDNESS_PRESETS } from '../audio/loudness.js';
import { matchLoudness, loudnessFresh } from '../export/loudness-match.js';
const DEFAULT_SEG_FX = Object.freeze(createSegFx());

const COL = { voice: '#5B8CFF', music: '#A77AFF' };
const pct = (x) => Math.round(x * 100) + '%';
const secs = (x) => x.toFixed(2) + 's';
const ms = (x) => Math.round(x * 1000) + 'ms';
const db1 = (x) => (x > 0 ? '+' : '') + x.toFixed(1) + ' dB';

export function mountEditor(app, root) {
  const { store, player } = app;
  const tl = new Timeline(store, player);
  let refreshers = [];
  let tab = 'track';

  // ---------------------------------------------------------------- header
  const title = h('div', { class: 'title', onClick: () => app.rename() });
  const undoB = iconBtn('undo', () => { store.undo(); }, { title: 'برگشت' });
  const redoB = iconBtn('redo', () => { store.redo(); }, { title: 'دوباره' });
  const syncHistory = () => { undoB.disabled = !store.canUndo(); redoB.disabled = !store.canRedo(); };
  store.on('history', syncHistory);

  // ---------------------------------------------------------------- timeline tools
  const zoomLabel = h('span', { class: 'zoom' });
  tl.onZoom = () => { zoomLabel.textContent = tl.zoomLabel(); };
  const snapB = iconBtn('magnet', () => { tl.snap = !tl.snap; snapB.classList.toggle('on', tl.snap); toast(tl.snap ? 'چسبندگی روشن' : 'چسبندگی خاموش'); }, { title: 'Snap', cls: 'on' });
  const linkB = iconBtn('link', () => { tl.link = !tl.link; linkB.classList.toggle('on', tl.link); toast(tl.link ? 'جابجایی گروهی: همه بخش‌های ترک با هم جابجا می‌شوند' : 'جابجایی تکی بخش‌ها'); }, { title: 'Link' });
  const splitHere = () => {
    const t = store.selected;
    if (!store.split(t.id, player.position)) toast('نشانگر پخش باید روی یک بخش از ترک انتخاب‌شده باشد.', 'err');
    else toast('بخش در ' + fmtTime(player.position) + ' تقسیم شد.');
  };
  const dupSeg = () => { const g = store.selectedSeg; if (g) store.duplicateSegment(store.selectedId, g.id); };
  const delSeg = () => { const g = store.selectedSeg; if (g) { store.deleteSegment(store.selectedId, g.id); toast('بخش حذف شد (برگشت‌پذیر).'); } };
  const tools = h('div', { class: 'timeline-tools' },
    iconBtn('fit', () => tl.fit(), { title: 'نمایش کل' }),
    iconBtn('zoomOut', () => tl.zoom(1 / 1.6), { title: 'کوچک‌نمایی' }),
    zoomLabel,
    iconBtn('zoomIn', () => tl.zoom(1.6), { title: 'بزرگ‌نمایی' }),
    snapB,
    linkB,
    h('div', { style: { flex: 1 } }),
    iconBtn('mic', () => app.openStudio(), { title: 'ضبط صدا', cls: 'rec-tool' }),
    iconBtn('scissors', () => splitHere(), { title: 'برش در نشانگر (Split)' }),
    iconBtn('copy', () => dupSeg(), { title: 'کپی بخش' }),
    iconBtn('trash', () => delSeg(), { title: 'حذف بخش' }),
  );

  // ---------------------------------------------------------------- transport
  const clock = h('div', { class: 'clock' });
  const playB = h('button', { class: 'play', 'aria-label': 'پخش', onClick: () => player.toggle() }, icon('play'));
  const transport = h('div', { class: 'transport' },
    h('button', { class: 't-btn', 'aria-label': 'ابتدا', onClick: () => player.seek(0) }, icon('toStart')),
    h('button', { class: 't-btn', 'aria-label': '۵ ثانیه عقب', onClick: () => player.seek(player.position - 5) }, icon('back5')),
    playB,
    h('button', { class: 't-btn', 'aria-label': '۵ ثانیه جلو', onClick: () => player.seek(player.position + 5) }, icon('fwd5')),
    h('button', { class: 't-btn', 'aria-label': 'انتها', onClick: () => player.seek(player.duration) }, icon('toEnd')));
  const setClock = (t) => { clock.innerHTML = `<b>${fmtTime(t)}</b><span>${fmtTime(player.duration)}</span>`; };

  // why might nothing be heard? (shown above the playback bar)
  const status = h('div', { class: 'dock-status hidden' });
  const updateStatus = () => {
    const p = store.project, S = store.sources, pr = store.processor;
    const withAudio = p.tracks.filter((t) => hasAudio(t, S));
    const msgs = [];
    if (p.master.muted) msgs.push('خروجی مستر قطع است (تب مستر)');
    else if (p.master.gain < 0.02) msgs.push('بلندی مستر صفر است');
    const solo = withAudio.filter((t) => t.solo);
    if (solo.length) msgs.push(`Solo روشن است روی «${solo.map((t) => t.name).join('، ')}» — بقیه ترک‌ها شنیده نمی‌شوند`);
    const muted = withAudio.filter((t) => t.muted);
    if (muted.length) msgs.push(`بی‌صدا (M): ${muted.map((t) => '«' + t.name + '»').join('، ')}`);
    const zero = withAudio.filter((t) => !t.muted && t.gain < 0.02);
    if (zero.length) msgs.push(`بلندی صفر: ${zero.map((t) => '«' + t.name + '»').join('، ')}`);
    let failedT = null;
    for (const t of p.tracks) {
      if (!t.sourceId || !store.rawSource(t)) continue;
      if (pr?.failed(t)) { failedT = t; msgs.push(`پردازش «${t.name}» ناموفق بود — نسخه پردازش‌نشده پخش می‌شود`); }
      else if (!processedReady(t, S)) msgs.push(`«${t.name}» در حال پردازش ${Math.round((pr?.pending(t) || 0) * 100)}% — فعلاً نسخه پردازش‌نشده پخش می‌شود`);
    }
    status.replaceChildren(...[...msgs.map((m) => h('div', {}, '⚠ ' + m)),
      failedT ? h('button', { class: 'btn small', onClick: () => pr.retry(failedT).catch(() => {}) }, 'تلاش دوباره') : null].filter(Boolean));
    status.classList.toggle('hidden', !msgs.length);
  };
  store.on('change', updateStatus); store.on('processing', updateStatus); store.on('restore', updateStatus);
  player.on('time', setClock);
  player.on('state', (on) => { playB.replaceChildren(icon(on ? 'pause' : 'play')); });

  // ---------------------------------------------------------------- meter
  const barL = h('i'), barR = h('i'), clip = h('span', { class: 'clip' }, 'CLIP'), gr = h('span', { class: 'gr' }, 'GR 0.0');
  const meter = h('div', { class: 'meter' },
    h('span', {}, 'L'), h('div', { class: 'bar' }, barL), clip,
    h('span', {}, 'R'), h('div', { class: 'bar' }, barR), gr);
  const lvl = (p) => clamp((gainToDb(p) + 48) / 48, 0, 1);
  player.on('meter', (m) => {
    barL.style.transform = `scaleX(${lvl(m.peakL)})`; barR.style.transform = `scaleX(${lvl(m.peakR)})`;
    clip.classList.toggle('on', m.clip);
    const r = m.reduction || 0;
    gr.textContent = 'GR ' + Math.abs(r).toFixed(1);
    gr.classList.toggle('on', r < -0.5);
  });
  player.on('state', (on) => { if (!on) { barL.style.transform = barR.style.transform = 'scaleX(0)'; } });

  // ---------------------------------------------------------------- panels
  const tabs = segmented([
    { value: 'track', label: 'ترک', icon: 'wave' },
    { value: 'fx', label: 'افکت‌ها', icon: 'sparkle' },
    { value: 'master', label: 'مستر', icon: 'master' },
  ], tab, (v) => { tab = v; renderPanel(); });
  const panel = h('div', { class: 'panel-tabs' });

  root.append(
    h('div', { class: 'topbar' }, iconBtn('back', () => app.show('home'), { title: 'بازگشت' }), title, undoB, redoB),
    h('div', { class: 'card timeline-card' }, tools, tl.el),
    meter,
    h('div', { style: { marginTop: '16px' } }, tabs),
    panel,
    h('div', { class: 'footer-space' }),
    h('button', { class: 'btn primary block', onClick: () => { player.pause(); app.show('export'); } }, icon('download'), 'خروجی گرفتن'),
    h('div', { class: 'footer-space' }));

  // fixed playback bar: always visible above the tab bar, whatever the scroll
  const dock = h('div', { class: 'dock' }, status, h('div', { class: 'dock-row' }, clock, transport));
  document.getElementById('app').insertBefore(dock, document.getElementById('tabbar'));
  updateStatus();

  // gesture helpers: slider drag == one undo step
  const bindSlider = (opts, getter, setter, kind = 'param') => {
    const c = control({ ...opts, value: getter(), onStart: () => store.begin(),
      onInput: (x) => store.update((p) => setter(p, x), kind), onCommit: () => store.commit() });
    refreshers.push(() => c.slider.set(getter()));
    return c;
  };
  const sel = () => store.selected;
  const selIn = (p) => p.tracks.find((t) => t.id === store.selectedId);

  const selSegIn = (p) => { const t = selIn(p); return t.segments.find((g) => g.id === store.selectedSeg?.id); };

  function trackPicker() {
    const canAdd = store.tracks.length < MAX_TRACKS;
    const addB = h('button', { class: 'add', onClick: () => {
      const close = openSheet('افزودن ترک', h('div', { class: 'row' },
        h('button', { class: 'btn grow', onClick: () => { close(); store.addTrack('voice'); } }, icon('mic'), 'ترک صدا'),
        h('button', { class: 'btn grow', onClick: () => { close(); store.addTrack('music'); } }, icon('music'), 'ترک موسیقی/افکت')));
    }, disabled: !canAdd, title: 'افزودن ترک' }, icon('plus'));
    return h('div', { class: 'track-pick scroll' }, ...store.tracks.map((t) => h('button', {
      class: t.id === store.selectedId ? 'on' : '', style: { '--c': COL[t.type] },
      onClick: () => store.select(t.id),
    }, h('i'), icon(t.type === 'voice' ? 'mic' : 'music'), h('span', {}, t.file ? t.name : t.name + ' (خالی)'))), addB);
  }

  function trackActions(t) {
    const i = store.tracks.indexOf(t);
    return h('div', { class: 'row wrap', style: { marginTop: '12px' } },
      t.sourceId ? h('button', { class: 'btn small', onClick: () => app.importInto(t.id) }, icon('replace'), 'جایگزینی فایل') : null,
      t.sourceId ? h('button', { class: 'btn small', onClick: () => app.removeTrackAudio(t.id) }, icon('x'), 'حذف فایل') : null,
      h('button', { class: 'btn small', disabled: i <= 0, onClick: () => store.moveTrack(t.id, -1) }, '▲ بالا'),
      h('button', { class: 'btn small', disabled: i >= store.tracks.length - 1, onClick: () => store.moveTrack(t.id, 1) }, '▼ پایین'),
      store.tracks.length > 1 ? h('button', { class: 'btn small danger', onClick: () => { if (store.removeTrack(t.id)) toast('ترک حذف شد (برگشت‌پذیر).'); } }, icon('trash'), 'حذف ترک') : null);
  }

  function trackPanel() {
    const t = sel(), raw = store.rawSource(t), src = store.source(t) || raw;
    const box = h('div', {}, trackPicker());
    if (!raw) {
      box.append(h('div', { class: 'card empty-note' },
        t.sourceId ? 'فایل منبع این ترک در دسترس نیست.' : 'این ترک هنوز فایلی ندارد.',
        h('div', { class: 'footer-space' }),
        h('button', { class: 'btn pill', onClick: () => app.importInto(t.id) }, icon('plus'), t.sourceId ? 'وارد کردن دوباره' : 'وارد کردن فایل')),
        trackActions(t));
      return box;
    }
    const mBtn = h('button', { class: 'm' + (t.muted ? ' on' : ''), onClick: () => store.update((p) => { selIn(p).muted = !selIn(p).muted; }, 'param') }, 'M');
    const sBtn = h('button', { class: 's' + (t.solo ? ' on' : ''), onClick: () => store.update((p) => { selIn(p).solo = !selIn(p).solo; }, 'param') }, 'S');
    refreshers.push(() => { mBtn.classList.toggle('on', sel().muted); sBtn.classList.toggle('on', sel().solo); });
    const vol = bindSlider({ label: 'بلندی صدا', iconName: 'volume', color: COL[t.type], min: 0, max: 2, step: 0.01, format: (x) => `${pct(x)}  (${fmtDb(gainToDb(x))})` },
      () => sel().gain, (p, x) => { selIn(p).gain = x; });
    const duckRow = t.type === 'music' ? toggleRow({ label: 'پیروی از داکینگ', sub: 'هنگام صحبت کم شود', iconName: 'duck', checked: t.duck !== false,
      onChange: (on) => store.update((p) => { selIn(p).duck = on; }) }) : null;
    if (duckRow) refreshers.push(() => duckRow.toggle.set(sel().duck !== false));
    const procNote = h('div', { class: 'infobox hidden' });
    refreshers.push(() => {
      const pend = store.processor?.pending(sel());
      procNote.classList.toggle('hidden', pend == null);
      if (pend != null) procNote.textContent = `در حال پردازش کاهش نویز / سرعت / زیر و بمی… ${Math.round(pend * 100)}%`;
    });

    box.append(h('div', { class: 'card' },
      h('div', { class: 'row' }, h('div', { class: 'grow' }, h('div', { class: 'fname', style: { fontWeight: 600 } }, t.file.name),
        h('div', { class: 'muted small num' }, `${t.file.format} • ${fmtTime(raw.buffer.duration)} • ${t.file.channels}ch • ${(t.file.sampleRate / 1000).toFixed(1)}kHz`)),
        h('div', { class: 'ms' }, mBtn, sBtn)),
      vol, duckRow, procNote));

    // ---- segments
    const segs = t.segments;
    const g0 = store.selectedSeg;
    const segChips = h('div', { class: 'chips' }, ...segs.map((g, k) => h('button', {
      class: 'chip num' + (g0 && g.id === g0.id ? ' on' : ''), onClick: () => store.select(t.id, g.id),
    }, `#${k + 1}  ${fmtTime(g.start)}`)));
    const segBox = h('div', {});
    if (g0) {
      const maxEnd = srcDur(src);
      const startS = stepper({ value: g0.start, min: 0, max: 3600, onChange: (v) => store.update((p) => { selSegIn(p).start = v; }) });
      const tsS = stepper({ value: g0.trimStart, min: 0, max: () => (store.selectedSeg?.trimEnd ?? maxEnd) - MIN_SEG, onChange: (v) => store.update((p) => { selSegIn(p).trimStart = v; }) });
      const teS = stepper({ value: g0.trimEnd, min: 0, max: maxEnd, onChange: (v) => store.update((p) => { const x = selSegIn(p); x.trimEnd = Math.max(x.trimStart + MIN_SEG, v); }) });
      const info = h('span', { class: 'num' });
      refreshers.push(() => {
        const g = store.selectedSeg; if (!g) return;
        startS.set(g.start); tsS.set(g.trimStart); teS.set(g.trimEnd);
        info.textContent = `${fmtTime(g.start)} → ${fmtTime(segEnd(g))} (${segLen(g).toFixed(2)}s)`;
      });
      segBox.append(
        h('div', { class: 'field-label' }, h('span', {}, 'شروع بخش روی تایم‌لاین (ثانیه)'), info), startS,
        h('div', { class: 'row wrap', style: { marginTop: '8px' } },
          h('button', { class: 'btn small', onClick: () => store.update((p) => { selSegIn(p).start = 0; }) }, icon('refresh'), 'به ۰'),
          h('button', { class: 'btn small', onClick: () => store.update((p) => { selSegIn(p).start = Math.max(0, player.position); }) }, 'به نشانگر'),
          h('button', { class: 'btn small', onClick: () => store.update((p) => { const x = selSegIn(p); x.trimStart = 0; x.trimEnd = maxEnd; }) }, 'حذف برش')),
        h('div', { class: 'field-label' }, 'شروع برش در فایل (ثانیه)'), tsS,
        h('div', { class: 'field-label' }, h('span', {}, 'پایان برش در فایل (ثانیه)'), h('span', { class: 'num' }, 'max ' + maxEnd.toFixed(2))), teS);
    }
    // whole-track offset
    const first = () => Math.min(...sel().segments.map((g) => g.start));
    const trackS = stepper({ value: segs.length ? first() : 0, min: 0, max: 3600, onChange: (v) => store.update((p) => {
      const tr = selIn(p); const f = Math.min(...tr.segments.map((g) => g.start)); for (const g of tr.segments) g.start += v - f;
    }) });
    refreshers.push(() => { if (sel().segments.length) trackS.set(first()); });
    box.append(h('div', { class: 'section-title' }, icon('scissors'), `بخش‌ها (${segs.length})`, h('span', { class: 'spacer' }),
      h('button', { class: 'link', onClick: splitHere }, 'Split در نشانگر')),
    h('div', { class: 'card' },
      segs.length ? segChips : h('div', { class: 'muted small' }, 'همه بخش‌ها حذف شده‌اند.'),
      h('div', { class: 'row wrap', style: { marginTop: '10px' } },
        h('button', { class: 'btn small', onClick: splitHere }, icon('scissors'), 'تقسیم'),
        h('button', { class: 'btn small', disabled: !g0, onClick: dupSeg }, icon('copy'), 'کپی'),
        h('button', { class: 'btn small danger', disabled: !g0, onClick: delSeg }, icon('trash'), 'حذف بخش'),
        !segs.length ? h('button', { class: 'btn small', onClick: () => store.update((p) => { selIn(p).segments = [{ id: Math.random().toString(36).slice(2), start: 0, trimStart: 0, trimEnd: srcDur(src) }]; }) }, 'بازگرداندن کل فایل') : null),
      segBox,
      segs.length > 1 ? h('div', {}, h('div', { class: 'field-label' }, 'جابجایی کل ترک (شروع اولین بخش)'), trackS) : null));

    if (t.type !== 'voice') {
      const countS = stepper({ value: t.loop.count, steps: [1], min: 1, max: 999, decimals: 0, onChange: (v) => store.update((p) => { selIn(p).loop.count = Math.round(v); }) });
      const countRow = h('div', {}, h('div', { class: 'field-label' }, 'تعداد تکرار'), countS);
      const loopSeg = segmented([
        { value: 'off', label: 'بدون تکرار' },
        { value: 'voice', label: 'تا پایان صدا' },
        { value: 'count', label: 'تعداد مشخص' },
      ], t.loop.mode, (v) => store.update((p) => { selIn(p).loop.mode = v; }));
      refreshers.push(() => { loopSeg.set(sel().loop.mode); countRow.classList.toggle('hidden', sel().loop.mode !== 'count'); countS.set(sel().loop.count); });
      const ok = canLoop(t);
      box.append(h('div', { class: 'section-title' }, icon('loop'), 'تکرار موسیقی'),
        h('div', { class: 'card' + (ok ? '' : ' fx-body off'), inert: !ok }, loopSeg, countRow,
          h('p', { class: 'muted small', style: { margin: '8px 2px 0' } }, ok
            ? 'محدوده برش‌خورده تکرار می‌شود. «تا پایان صدا» موسیقی را در پایان آخرین بخش صدا قطع می‌کند (با فید خروجی).'
            : 'تکرار فقط برای ترکی با یک بخش فعال است (برای چند بخش از «کپی» استفاده کنید).')));
    }
    box.append(trackActions(t));
    return box;
  }

  function fxCard(iconName, label, sub, enabled, onToggle, body, color) {
    const b = h('div', { class: 'fx-body' + (enabled === false ? ' off' : '') }, body);
    const lock = (off) => { b.classList.toggle('off', off); b.inert = off; }; // disabled effect: controls are locked
    if (enabled === false) lock(true);
    const tg = onToggle ? toggle(enabled, (on) => { lock(!on); onToggle(on); }) : null;
    const el = h('div', { class: 'card fx-card' },
      h('div', { class: 'fx-head' }, h('div', { class: 'ic', style: { '--c': color } }, icon(iconName)),
        h('div', { class: 'label' }, label, sub ? h('small', {}, sub) : null), tg), b);
    el.setOn = (on) => { tg && tg.set(on); lock(!on); };
    return el;
  }

  // effects scope: whole track or only the selected segment (kept between renders)
  let fxScope = 'track';

  function fxPanel() {
    const t = sel(), src = store.source(t) || store.rawSource(t);
    const box = h('div', {}, trackPicker());
    if (!src) { box.append(h('div', { class: 'card empty-note' }, 'ابتدا برای این ترک فایل وارد کنید.')); return box; }

    const scope = segmented([
      { value: 'track', label: 'کل ترک', icon: 'wave' },
      { value: 'segment', label: 'بخش انتخاب‌شده', icon: 'scissors' },
    ], fxScope, (v) => { fxScope = v; renderPanel(); });
    box.append(h('div', { class: 'fx-scope' }, scope));
    const segMode = fxScope === 'segment';
    const segs = t.segments;
    const g0 = store.selectedSeg;
    if (segMode) {
      if (!g0) { box.append(h('div', { class: 'card empty-note' }, 'این ترک بخشی ندارد.')); return box; }
      box.append(h('div', { class: 'chips', style: { margin: '10px 0 2px' } }, ...segs.map((g, k) => h('button', {
        class: 'chip num' + (g.id === g0.id ? ' on' : ''), onClick: () => store.select(t.id, g.id),
      }, `#${k + 1}${g.fx ? ' • FX' : ''}`))),
      h('p', { class: 'muted small', style: { margin: '4px 2px 0' } }, 'افکت‌های بخش فقط روی همین بخش اعمال می‌شوند، قبل از افکت‌های کل ترک. بخش را روی تایم‌لاین هم می‌توانید انتخاب کنید.'));
    }

    // target of the effect controls: the track, or the selected segment's fx
    const segIn = (p) => { const x = selIn(p).segments.find((g) => g.id === g0.id); if (!x.fx) x.fx = createSegFx(); return x.fx; };
    const segView = () => { const x = sel().segments.find((g) => g.id === g0?.id); return (x && x.fx) || DEFAULT_SEG_FX; };
    const T = segMode ? segView : sel;
    const Tin = segMode ? segIn : selIn;
    const hz = (x) => x >= 1000 ? (x / 1000).toFixed(1) + ' kHz' : Math.round(x) + ' Hz';
    const fx = (key, iconName, label, sub, body, color, kind = 'structure') => {
      const card = fxCard(iconName, label, sub, T()[key].enabled, (on) => store.update((p) => { Tin(p)[key].enabled = on; }, kind), body, color);
      refreshers.push(() => card.setOn(T()[key].enabled));
      return card;
    };
    const section = (ic, title) => h('div', { class: 'section-title' }, icon(ic), title);

    if (!segMode) {
      // ---- fades (track only)
      const maxFade = () => { const sp = trackSpan(sel(), store.project, store.sources); return Math.max(0.1, Math.min(30, (sp.end - sp.start) / 2)); };
      const fadeMax = Math.round(maxFade() * 100) / 100;
      const curve = segmented([
        { value: 'linear', label: 'خطی' }, { value: 'equalPower', label: 'Equal Power' }, { value: 'smooth', label: 'نرم (S)' },
      ], t.fadeCurve, (v) => store.update((p) => { selIn(p).fadeCurve = v; }));
      refreshers.push(() => curve.set(sel().fadeCurve));
      const fadeCard = fxCard('fade', 'فید ورود / خروج', 'پیش‌فرض ۱ ثانیه ورود و ۲ ثانیه خروج • روی تایم‌لاین با منحنی سفید', !!t.fadeOn,
        (on) => store.update((p) => { const x = selIn(p); x.fadeOn = on; if (on && !(x.fadeIn > 0) && !(x.fadeOut > 0)) { x.fadeIn = 1; x.fadeOut = 2; } }), h('div', {},
        bindSlider({ label: 'فید ورود', color: '#49E7F5', min: 0, max: fadeMax, step: 0.05, format: secs }, () => sel().fadeIn, (p, x) => { selIn(p).fadeIn = x; }, 'structure'),
        bindSlider({ label: 'فید خروج', color: '#EC76D9', min: 0, max: fadeMax, step: 0.05, format: secs }, () => sel().fadeOut, (p, x) => { selIn(p).fadeOut = x; }, 'structure'),
        h('div', { class: 'field-label' }, 'منحنی'), curve), '#49E7F5');
      refreshers.push(() => fadeCard.setOn(!!sel().fadeOn));
      box.append(fadeCard);

      // ---- global: ducking
      const d = store.project.ducking;
      const duck = fxCard('duck', 'داکینگ موسیقی', 'کم شدن خودکار موسیقی هنگام صحبت (بر اساس سطح صدای ترک گوینده)', d.enabled,
        (on) => store.update((p) => { p.ducking.enabled = on; }), h('div', {},
          h('div', { class: 'grid2' },
            bindSlider({ label: 'میزان کاهش', min: -36, max: 0, step: 1, format: db1, color: '#FFC861' }, () => store.project.ducking.amount, (p, x) => { p.ducking.amount = x; }, 'structure'),
            bindSlider({ label: 'آستانه تشخیص صدا', min: -70, max: -10, step: 1, format: (x) => x + ' dBFS', color: '#FFC861' }, () => store.project.ducking.threshold, (p, x) => { p.ducking.threshold = x; }, 'structure'),
            bindSlider({ label: 'Attack', min: 0.01, max: 1, step: 0.01, format: ms, color: '#FFC861' }, () => store.project.ducking.attack, (p, x) => { p.ducking.attack = x; }, 'structure'),
            bindSlider({ label: 'Release', min: 0.05, max: 3, step: 0.05, format: ms, color: '#FFC861' }, () => store.project.ducking.release, (p, x) => { p.ducking.release = x; }, 'structure'),
            bindSlider({ label: 'Hold (مکث قبل از بازگشت)', min: 0, max: 2, step: 0.05, format: ms, color: '#FFC861' }, () => store.project.ducking.hold, (p, x) => { p.ducking.hold = x; }, 'structure')),
          h('p', { class: 'muted small', style: { margin: '4px 2px 0' } }, 'منحنی زرد روی ترک موسیقی، بلندی واقعی موسیقی پس از داکینگ است. داکینگ با کمی پیش‌دستی (Look-ahead) قبل از شروع صحبت آغاز می‌شود.')), '#FFC861');
      refreshers.push(() => duck.setOn(store.project.ducking.enabled));
      box.append(section('duck', 'سراسری'), duck);
    } else {
      // ---- segment volume + actions
      const gainC = bindSlider({ label: 'بلندی این بخش', iconName: 'volume', color: COL[t.type], min: 0, max: 2, step: 0.01, format: (x) => `${pct(x)}  (${fmtDb(gainToDb(x))})` },
        () => segView().gain, (p, x) => { segIn(p).gain = x; });
      box.append(h('div', { class: 'card', style: { marginTop: '10px' } }, gainC,
        h('div', { class: 'row wrap', style: { marginTop: '6px' } },
          h('button', { class: 'btn small', onClick: () => {
            if (!store.selectedSeg?.fx) { toast('این بخش هنوز افکتی ندارد.'); return; }
            store.copySegFxToAll(t.id, g0.id); toast('افکت‌های این بخش روی همه بخش‌های ترک کپی شد.');
          } }, icon('copy'), 'کپی به همه بخش‌ها'),
          h('button', { class: 'btn small danger', onClick: () => { store.clearSegFx(t.id, g0.id); renderPanel(); } }, icon('trash'), 'پاک کردن افکت‌های بخش'))));
    }

    // ---- space & stereo
    box.append(section('sparkle', 'فضا و استریو'),
      fx('reverb', 'sparkle', 'ریورب', 'فضای اتاق / سالن (دنباله ریورب به انتهای خروجی اضافه می‌شود)', h('div', { class: 'grid2' },
        bindSlider({ label: 'مقدار (Mix)', min: 0, max: 1, step: 0.01, format: pct }, () => T().reverb.mix, (p, x) => { Tin(p).reverb.mix = x; }),
        bindSlider({ label: 'طول (Decay)', min: 0.3, max: 6, step: 0.1, format: secs }, () => T().reverb.decay, (p, x) => { Tin(p).reverb.decay = x; }, 'structure'),
        bindSlider({ label: 'Pre-delay', min: 0, max: 0.2, step: 0.005, format: ms }, () => T().reverb.predelay, (p, x) => { Tin(p).reverb.predelay = x; }, 'structure')), '#EC76D9'),
      fx('delay', 'loop', 'دیلی (اکو)', 'تکرار صدا با فاصله زمانی', h('div', { class: 'grid2' },
        bindSlider({ label: 'زمان', min: 0.02, max: 1.5, step: 0.01, format: ms }, () => T().delay.time, (p, x) => { Tin(p).delay.time = x; }),
        bindSlider({ label: 'فیدبک', min: 0, max: 0.9, step: 0.01, format: pct }, () => T().delay.feedback, (p, x) => { Tin(p).delay.feedback = x; }),
        bindSlider({ label: 'مقدار (Mix)', min: 0, max: 1, step: 0.01, format: pct }, () => T().delay.mix, (p, x) => { Tin(p).delay.mix = x; })), '#EC76D9'),
      fx('width', 'master', 'پهنای استریو', '۰ = مونو • ۱ = اصلی • ۲ = خیلی پهن (روی خروجی مونو اثری ندارد)', h('div', {},
        bindSlider({ label: 'پهنا', min: 0, max: 2, step: 0.05, format: (x) => x.toFixed(2) }, () => T().width.amount, (p, x) => { Tin(p).width.amount = x; })), '#5B8CFF'));

    // ---- tone: EQ + compressor
    const eq = fx('eq', 'eq', 'اکولایزر ۳ باند', 'Low 120Hz • Mid 1kHz • High 6kHz', h('div', {},
      bindSlider({ label: 'Low', color: '#5B8CFF', min: -12, max: 12, step: 0.5, format: db1 }, () => T().eq.low, (p, x) => { Tin(p).eq.low = x; }),
      bindSlider({ label: 'Mid', color: '#A77AFF', min: -12, max: 12, step: 0.5, format: db1 }, () => T().eq.mid, (p, x) => { Tin(p).eq.mid = x; }),
      bindSlider({ label: 'High', color: '#EC76D9', min: -12, max: 12, step: 0.5, format: db1 }, () => T().eq.high, (p, x) => { Tin(p).eq.high = x; })), '#5B8CFF', 'param');
    const presets = h('div', { class: 'chips' }, ...Object.entries({ voice: 'صدا', podcast: 'پادکست', soft: 'ملایم', strong: 'قوی' }).map(([k, label]) =>
      h('button', { class: 'chip', 'data-k': k, onClick: () => store.update((p) => { Object.assign(Tin(p).comp, COMP_PRESETS[k], { preset: k }); }, 'param') }, label)));
    refreshers.push(() => presets.querySelectorAll('.chip').forEach((c) => c.classList.toggle('on', c.dataset.k === T().comp.preset)));
    const custom = (p) => { Tin(p).comp.preset = 'custom'; };
    const comp = fx('comp', 'comp', 'کمپرسور', 'یکنواخت کردن بلندی صدا', h('div', {}, presets,
      h('div', { class: 'grid2' },
        bindSlider({ label: 'Threshold', min: -60, max: 0, step: 1, format: db1 }, () => T().comp.threshold, (p, x) => { Tin(p).comp.threshold = x; custom(p); }),
        bindSlider({ label: 'Ratio', min: 1, max: 20, step: 0.5, format: (x) => x.toFixed(1) + ':1' }, () => T().comp.ratio, (p, x) => { Tin(p).comp.ratio = x; custom(p); }),
        bindSlider({ label: 'Attack', min: 0.001, max: 0.2, step: 0.001, format: ms }, () => T().comp.attack, (p, x) => { Tin(p).comp.attack = x; custom(p); }),
        bindSlider({ label: 'Release', min: 0.02, max: 1, step: 0.01, format: ms }, () => T().comp.release, (p, x) => { Tin(p).comp.release = x; custom(p); }),
        bindSlider({ label: 'Makeup', min: 0, max: 18, step: 0.5, format: db1 }, () => T().comp.makeup, (p, x) => { Tin(p).comp.makeup = x; custom(p); }))), '#A77AFF');
    box.append(section('eq', 'رنگ صدا'), eq, comp);

    // ---- cleanup
    const normInfo = h('div', { class: 'muted small num', style: { margin: '2px' } });
    refreshers.push(() => {
      const on = T().normalize.enabled;
      const g = !on ? 1 : segMode ? segNormGain(sel().segments.find((x) => x.id === g0.id) || {}, sel(), store.sources) : normGain(sel(), store.sources);
      normInfo.textContent = on ? `gain ${fmtDb(gainToDb(g))}` : '';
    });
    box.append(section('sparkle', 'پاک‌سازی'),
      fx('normalize', 'volume', 'نرمال‌سازی پیک', segMode ? 'بلندترین نقطه این بخش به سطح هدف می‌رسد' : 'بلندترین نقطه بخش‌های فعال به سطح هدف می‌رسد', h('div', {},
        bindSlider({ label: 'سطح هدف', min: -24, max: 0, step: 0.5, format: (x) => x.toFixed(1) + ' dBFS', color: '#5BE3A4' }, () => T().normalize.target, (p, x) => { Tin(p).normalize.target = x; }), normInfo), '#5BE3A4', 'param'),
      fx('hp', 'wave', 'فیلتر حذف بم (High-pass)', 'حذف صدای باد، لرزش و بم اضافی', h('div', {},
        bindSlider({ label: 'فرکانس قطع', min: 20, max: 500, step: 5, format: hz }, () => T().hp.freq, (p, x) => { Tin(p).hp.freq = x; })), '#49E7F5'),
      fx('deess', 'wave', 'دی‌اسر (نرم کردن «س» و «ش»)', 'فقط بخش زیر صدا را وقتی تیز می‌شود کم می‌کند؛ بقیه صدا دست نمی‌خورد', h('div', { class: 'grid2' },
        bindSlider({ label: 'فرکانس', min: 3000, max: 10000, step: 100, format: hz, color: '#EC76D9' }, () => T().deess.freq, (p, x) => { Tin(p).deess.freq = x; }),
        bindSlider({ label: 'آستانه', min: -50, max: -5, step: 1, format: db1, color: '#EC76D9' }, () => T().deess.threshold, (p, x) => { Tin(p).deess.threshold = x; }),
        bindSlider({ label: 'حداکثر کاهش', min: 2, max: 24, step: 1, format: db1, color: '#EC76D9' }, () => T().deess.range, (p, x) => { Tin(p).deess.range = x; })), '#EC76D9'),
      fx('lp', 'wave', 'فیلتر حذف زیر (Low-pass)', 'نرم کردن هیس و صدای تیز', h('div', {},
        bindSlider({ label: 'فرکانس قطع', min: 2000, max: 20000, step: 100, format: hz }, () => T().lp.freq, (p, x) => { Tin(p).lp.freq = x; })), '#49E7F5'),
      fx('hum', 'limiter', 'حذف هوم برق', 'فیلتر ناچ روی فرکانس برق و ۳ هارمونیک', (() => {
        const sg = segmented([{ value: 50, label: '50 Hz (ایران)' }, { value: 60, label: '60 Hz' }], T().hum.freq, (v) => store.update((p) => { Tin(p).hum.freq = v; }));
        refreshers.push(() => sg.set(T().hum.freq));
        return sg;
      })(), '#FFC861'),
      fx('gate', 'duck', 'نویز گیت', 'بستن صدا در سکوت‌ها (حذف نویز واقعی نیست؛ برای آن «کاهش نویز» در پردازش آفلاین را ببینید)', h('div', { class: 'grid2' },
        bindSlider({ label: 'آستانه', min: -80, max: -10, step: 1, format: db1 }, () => T().gate.threshold, (p, x) => { Tin(p).gate.threshold = x; }),
        bindSlider({ label: 'میزان کاهش', min: -80, max: 0, step: 1, format: db1 }, () => T().gate.range, (p, x) => { Tin(p).gate.range = x; }),
        bindSlider({ label: 'Attack', min: 0.001, max: 0.1, step: 0.001, format: ms }, () => T().gate.attack, (p, x) => { Tin(p).gate.attack = x; }),
        bindSlider({ label: 'Hold', min: 0, max: 1, step: 0.01, format: ms }, () => T().gate.hold, (p, x) => { Tin(p).gate.hold = x; }),
        bindSlider({ label: 'Release', min: 0.02, max: 1.5, step: 0.01, format: ms }, () => T().gate.release, (p, x) => { Tin(p).gate.release = x; })), '#A77AFF'));

    // ---- offline processing: whole track, or the selected segment's own copy
    {
      const procTimer = { t: 0 };
      const commitProc = (fn) => { clearTimeout(procTimer.t); procTimer.t = setTimeout(() => store.update(fn), 0); };
      const segNow = () => sel().segments.find((g) => g.id === g0?.id);
      // P(): settings shown; Pin(p): the object to change inside an update
      const P = () => (segMode ? { ...sel().process, ...(segNow()?.fx?.proc || {}) } : sel().process);
      const Pin = (p) => {
        if (!segMode) return selIn(p).process;
        const x = segIn(p); // creates fx if missing
        if (!x.proc) x.proc = JSON.parse(JSON.stringify({ denoise: selIn(p).process.denoise, breath: selIn(p).process.breath, smooth: selIn(p).process.smooth, pitch: selIn(p).process.pitch }));
        return x.proc;
      };
      const own = () => !!segNow()?.fx?.proc;
      const procState = h('div', { class: 'muted small', style: { margin: '6px 2px 0' } });
      refreshers.push(() => {
        const pend = store.processor?.pending(sel());
        const src = store.source(segMode ? viewOfSeg(sel(), segNow()) : sel());
        const nb = src && !src.preview && src.meta?.info?.breaths;
        procState.textContent = (pend != null ? `در حال پردازش… ${Math.round(pend * 100)}% — تا آن موقع نسخه پردازش‌نشده پخش می‌شود`
          : processedReady(sel(), store.sources) ? 'آماده ✓ (پیش‌نمایش و خروجی از نسخه پردازش‌شده استفاده می‌کنند)' : 'در انتظار پردازش…') +
          (P().breath.enabled && nb != null && pend == null ? (nb ? ` • ${nb} نفس پیدا و آرام شد` : ' • نفس واضحی پیدا نشد') : '');
      });
      const procCard = (key, iconName, label, sub, body, color) => {
        const c = fxCard(iconName, label, sub, P()[key].enabled, (on) => commitProc((p) => { Pin(p)[key].enabled = on; }), body, color);
        refreshers.push(() => c.setOn(P()[key].enabled));
        return c;
      };
      const ctl = (key, field, o) => {
        const c = control({ ...o, value: P()[key][field], onCommit: (x) => commitProc((p) => { Pin(p)[key][field] = x; }) });
        refreshers.push(() => c.slider.set(P()[key][field]));
        return c;
      };
      const dnCard = procCard('denoise', 'duck', 'کاهش نویز (طیفی)', 'پروفایل نویز از ساکت‌ترین بخش‌های فایل گرفته و از کل صدا کم می‌شود',
        ctl('denoise', 'strength', { label: 'شدت', min: 0.1, max: 1, step: 0.05, format: pct, color: '#5BE3A4' }), '#5BE3A4');
      const brCard = procCard('breath', 'wave', 'کاهش صدای نفس', 'نفس‌های بین جمله‌ها پیدا و آرام می‌شوند (حذف کامل نه، تا طبیعی بماند)',
        ctl('breath', 'reduce', { label: 'میزان کاهش', min: 6, max: 40, step: 1, format: (x) => '-' + Math.round(x) + ' dB', color: '#49E7F5' }), '#49E7F5');
      const smCard = procCard('smooth', 'sliders', 'نرم کردن زیر و بمی', 'لرزش و ناصافی زیر و بمی صدا را کم می‌کند؛ ملودی و حالت دکلمه می‌ماند (اتوتیون نیست)',
        ctl('smooth', 'strength', { label: 'شدت', min: 0.1, max: 1, step: 0.05, format: pct, color: '#A77AFF' }), '#A77AFF');
      const pitchC = control({ label: 'زیر و بمی (نیم‌پرده)', min: -12, max: 12, step: 1, value: P().pitch, format: (x) => (x > 0 ? '+' : '') + x + ' st', color: '#A77AFF',
        onCommit: (x) => commitProc((p) => { Pin(p).pitch = Math.round(x); }) });
      refreshers.push(() => pitchC.slider.set(P().pitch));
      box.append(section('wave', 'پردازش آفلاین'));
      if (segMode) {
        const ownRow = toggleRow({ label: 'پردازش جداگانه برای این بخش', sub: 'خاموش: همان تنظیمات کل ترک. سرعت فقط برای کل ترک است.', iconName: 'scissors', checked: own(),
          onChange: (on) => store.update((p) => { const x = segIn(p); x.proc = on ? JSON.parse(JSON.stringify({ denoise: selIn(p).process.denoise, breath: selIn(p).process.breath, smooth: selIn(p).process.smooth, pitch: selIn(p).process.pitch })) : null; }) });
        const body = h('div', {}, dnCard, brCard, smCard, fxCard('sliders', 'زیر و بمی', 'فقط برای این بخش', undefined, null, pitchC, '#A77AFF'));
        const paintOwn = () => { ownRow.toggle.set(own()); body.classList.toggle('proc-locked', !own()); body.inert = !own(); };
        refreshers.push(paintOwn); paintOwn();
        box.append(h('div', { class: 'card' }, ownRow), body, procState);
      } else {
        const t = sel(), pr = t.process;
        const speedC = control({ label: 'سرعت (بدون تغییر زیر و بمی)', min: 0.5, max: 2, step: 0.05, value: pr.speed, format: (x) => x.toFixed(2) + '×', color: '#49E7F5',
          onCommit: (x) => store.setSpeed(t.id, Math.round(x * 100) / 100) });
        refreshers.push(() => speedC.slider.set(sel().process.speed));
        box.append(dnCard, brCard, smCard,
          fxCard('sliders', 'سرعت و زیر و بمی', 'WSOLA (حفظ زیر و بمی) + نمونه‌برداری مجدد', undefined, null, h('div', {}, speedC, pitchC,
            h('div', { class: 'row', style: { marginTop: '6px' } },
              h('button', { class: 'btn small', onClick: () => { store.setSpeed(t.id, 1); commitProc((p) => { selIn(p).process.pitch = 0; }); } }, icon('refresh'), 'بازنشانی'))), '#49E7F5'),
          procState);
      }
    }
    return box;
  }

  function masterPanel() {
    const m = store.project.master;
    const box = h('div', {});
    // ---- LUFS loudness target
    const lo = m.loudness;
    const ltr = (x) => '\u2066' + x + '\u2069'; // keep '-16 LUFS' left-to-right inside Persian text
    const loState = h('div', { class: 'muted small', style: { margin: '6px 2px' } });
    const loBtn = h('button', { class: 'btn small' }, icon('volume'), 'اندازه‌گیری و تنظیم');
    const loPresets = segmented(LOUDNESS_PRESETS.map((x) => ({ value: x.value, label: x.label })), lo.target, (v) => { store.update((p) => { p.master.loudness.target = v; }, 'param'); loSlider.slider.set(v); });
    const loSlider = bindSlider({ label: 'هدف بلندی', min: -30, max: -9, step: 0.5, format: (x) => x.toFixed(1) + ' LUFS', color: '#5BE3A4' },
      () => store.project.master.loudness.target, (p, x) => { p.master.loudness.target = x; });
    const paintLo = () => {
      const L = store.project.master.loudness;
      loPresets.set(L.target);
      if (!L.enabled) { loState.textContent = 'خاموش — بلندی خروجی همان چیزی است که میکس کرده‌اید.'; return; }
      if (L.measured == null) loState.textContent = 'هنوز اندازه‌گیری نشده — هنگام خروجی خودکار انجام می‌شود، یا «اندازه‌گیری» را بزنید.';
      else loState.textContent = `بلندی اندازه‌گیری‌شده: ${ltr(L.measured + ' LUFS')} • تنظیم مستر: ${ltr(fmtDb(gainToDb(L.gain)))}` +
        (loudnessFresh(store.project) ? ' ✓' : ' • بعد از تغییرات قدیمی شده؛ هنگام خروجی دوباره اندازه‌گیری می‌شود');
    };
    refreshers.push(paintLo);
    loBtn.onclick = async () => {
      loBtn.disabled = true;
      try {
        player.pause();
        await store.processor?.ensureAll();
        await matchLoudness(store, { onProgress: (p) => { loBtn.textContent = `در حال اندازه‌گیری… ${Math.round(p * 100)}%`; } });
        toast(`بلندی روی ${ltr(store.project.master.loudness.measured + ' LUFS')} تنظیم شد.`, 'ok');
      } catch (e) { toast(e.message, 'err'); }
      loBtn.disabled = false; loBtn.replaceChildren(icon('volume'), 'اندازه‌گیری و تنظیم'); paintLo();
    };
    const loCard = fxCard('volume', 'بلندی استاندارد (LUFS)', 'بلندی شنیداری کل میکس به هدف می‌رسد؛ در پیش‌نمایش و خروجی یکسان', lo.enabled,
      (on) => store.update((p) => { p.master.loudness.enabled = on; }, 'param'), h('div', {},
        loPresets, loSlider, h('div', { class: 'row wrap' }, loBtn), loState,
        h('p', { class: 'muted small', style: { margin: '2px' } }, 'اندازه‌گیری طبق استاندارد EBU R128 / ITU-R BS.1770. لیمیتر روشن بماند تا پیک‌ها از سقف خروجی بالاتر نروند (سقف بر اساس نمونه است، نه True Peak).')), '#5BE3A4');
    refreshers.push(() => loCard.setOn(store.project.master.loudness.enabled));
    const mute = toggleRow({ label: 'قطع خروجی (Master Mute)', iconName: 'volume', checked: m.muted, onChange: (on) => store.update((p) => { p.master.muted = on; }, 'param') });
    refreshers.push(() => mute.toggle.set(store.project.master.muted));
    box.append(h('div', { class: 'card' },
      bindSlider({ label: 'بلندی مستر', iconName: 'master', color: '#49E7F5', min: 0, max: 2, step: 0.01, format: (x) => `${pct(x)}  (${fmtDb(gainToDb(x))})` },
        () => store.project.master.gain, (p, x) => { p.master.gain = x; }),
      mute), h('div', { class: 'footer-space' }), loCard);
    const lim = fxCard('limiter', 'لیمیتر (محافظ کلیپ)', 'Look-ahead 5ms • بدون افزایش خودکار بلندی', m.limiter.enabled,
      (on) => store.update((p) => { p.master.limiter.enabled = on; }), h('div', {},
        bindSlider({ label: 'سقف خروجی (Ceiling)', min: -12, max: 0, step: 0.1, format: db1, color: '#EC76D9' }, () => store.project.master.limiter.ceiling, (p, x) => { p.master.limiter.ceiling = x; }),
        bindSlider({ label: 'Release', min: 0.01, max: 1, step: 0.01, format: ms, color: '#EC76D9' }, () => store.project.master.limiter.release, (p, x) => { p.master.limiter.release = x; }),
        h('p', { class: 'muted small', style: { margin: '4px 2px 0' } }, 'وقتی لیمیتر کار می‌کند نشانگر GR زرد می‌شود و میزان کاهش (dB) را نشان می‌دهد؛ تغییری بدون اطلاع شما اعمال نمی‌شود. اگر لیمیتر خاموش باشد و سیگنال از 0dBFS بگذرد، نشانگر CLIP قرمز می‌شود.')), '#EC76D9');
    refreshers.push(() => lim.setOn(store.project.master.limiter.enabled));
    box.append(h('div', { class: 'footer-space' }), lim);
    return box;
  }

  let renderedKey = '';
  const panelKey = () => tab + '|' + store.selectedId + '|' + (store.selected?.sourceId || '') + '|' + !!store.source(store.selected) + (tab === 'fx' && fxScope === 'segment' ? '|' + (store.selectedSeg?.id || '') : '');
  function renderPanel() {
    renderedKey = panelKey();
    refreshers = [];
    clear(panel);
    panel.append(tab === 'track' ? trackPanel() : tab === 'fx' ? fxPanel() : masterPanel());
    refresh();
  }
  function refresh() {
    title.textContent = store.project.name;
    refreshers.forEach((f) => f());
    setClock(player.position);
    syncHistory();
  }

  store.on('change', () => {
    if (panelKey() !== renderedKey) renderPanel(); // track gained/lost audio
    else if (app.screen === 'editor') refresh();
  });
  store.on('select', () => renderPanel());
  store.on('restore', () => renderPanel());
  renderPanel();

  return {
    tl, // exposed for tests / diagnostics
    onShow() { tl.resize(); renderPanel(); tl.onZoom(); },
  };
}

