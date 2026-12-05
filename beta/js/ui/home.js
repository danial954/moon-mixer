// Home / project dashboard + track import + quick settings.
import { h, icon, clear, iconBtn, control, toggleRow, openSheet, toast } from './dom.js';
import { drawMini } from './timeline.js';
import { fmtTime, fmtBytes } from '../core/util.js';
import { projectDuration, hasAudio } from '../audio/timing.js';
import * as db from '../storage/db.js';
import { CHANNEL } from '../channel.js';
import { isIOS, isStandalone, isApp } from '../platform.js';

const TYPE = {
  voice: { icon: 'mic', c: 'var(--voice)', grad: ['#49E7F5', '#5B8CFF'], empty: 'افزودن صدا', hint: 'ضبط صدا، گفتار، پادکست' },
  music: { icon: 'music', c: 'var(--music)', grad: ['#A77AFF', '#EC76D9'], empty: 'افزودن موسیقی پس‌زمینه', hint: 'موسیقی، صدای محیط، افکت' },
};

export function mountHome(app, root) {
  const { store, player } = app;
  const statusEl = h('span', { class: 'muted small' });
  const projName = h('div', { class: 'name' });
  const projMeta = h('div', { class: 'meta num' });
  const tracksBox = h('div', { class: 'stack' });
  const recentBox = h('div', { class: 'stack' });

  const menu = () => {
    const close = openSheet('پروژه', h('div', {},
      h('button', { class: 'menu-item', onClick: () => { close(); app.newProject(); } }, icon('plus'), 'پروژه جدید'),
      h('button', { class: 'menu-item', onClick: () => { close(); app.rename(); } }, icon('edit'), 'تغییر نام پروژه'),
      h('button', { class: 'menu-item', onClick: () => { close(); app.save().then(() => toast('ذخیره شد.', 'ok')); } }, icon('save'), 'ذخیره اکنون'),
      h('button', { class: 'menu-item danger', onClick: async () => { close(); if (await app.deleteProject(store.project.id)) refreshRecent(); } }, icon('trash'), 'حذف این پروژه')));
  };

  root.append(...[
    h('div', { class: 'topbar' }, h('div', { style: { width: '42px' } }), h('div', { class: 'title' }), iconBtn('more', menu, { title: 'منو' })),
    h('div', { class: 'hero' },
      h('img', { class: 'hero-icon', src: 'icons/icon.svg', alt: '', width: 84, height: 84 }),
      h('h1', { class: 'ltr' }, 'Moon Audio Mixer', CHANNEL.beta ? h('span', { class: 'beta-chip' }, 'BETA') : null),
      h('p', {}, 'میکس • ویرایش • خروجی')),
    isIOS && !isStandalone && !isApp ? h('div', { class: 'infobox', style: { marginBottom: '12px' } },
      'نصب روی آیفون: دکمه Share (مربع با فلش) را در Safari بزنید و «Add to Home Screen» را انتخاب کنید. نسخه نصب‌شده تمام‌صفحه و آفلاین اجرا می‌شود و پروژه‌ها پایدارتر ذخیره می‌شوند.') : null,
    h('div', { class: 'card proj current', onClick: () => app.rename() },
      h('div', { class: 'ic' }, icon('folder')),
      h('div', { class: 'info' }, projName, projMeta),
      statusEl),
    h('div', { class: 'footer-space' }),
    tracksBox,
    h('div', { class: 'row center', style: { marginTop: '14px' } },
      h('button', { class: 'btn pill', onClick: () => addFiles() }, icon('plus'), 'افزودن فایل'),
      h('button', { class: 'btn pill rec-pill', onClick: () => app.openStudio() }, icon('mic'), 'ضبط صدا')),
  ].filter(Boolean)); // native append() would print null as text;

  // quick settings
  const v = control({ label: 'صدای گوینده', iconName: 'mic', color: '#5B8CFF', min: 0, max: 2, step: 0.01, value: 1,
    format: (x) => Math.round(x * 100) + '%', onStart: () => store.begin(),
    onInput: (x) => store.update((p) => { const t = p.tracks.find((t) => t.type === 'voice'); if (t) t.gain = x; }, 'param'), onCommit: () => store.commit() });
  const m = control({ label: 'صدای موسیقی', iconName: 'music', color: '#A77AFF', min: 0, max: 2, step: 0.01, value: 0.3,
    format: (x) => Math.round(x * 100) + '%', onStart: () => store.begin(),
    onInput: (x) => store.update((p) => { const t = p.tracks.find((t) => t.type === 'music'); if (t) t.gain = x; }, 'param'), onCommit: () => store.commit() });
  const duck = toggleRow({ label: 'داکینگ خودکار', sub: 'کم شدن موسیقی هنگام صحبت', iconName: 'duck', color: '#A77AFF', checked: false,
    onChange: (on) => store.update((p) => { p.ducking.enabled = on; }) });
  const fade = toggleRow({ label: 'فید ورود / خروج موسیقی', sub: '۱ ثانیه ورود، ۲ ثانیه خروج', iconName: 'fade', color: '#EC76D9', checked: false,
    onChange: (on) => store.update((p) => { for (const t of p.tracks.filter((x) => x.type === 'music')) { t.fadeOn = on; if (on && !(t.fadeIn > 0) && !(t.fadeOut > 0)) { t.fadeIn = 1; t.fadeOut = 2; } } }) });
  root.append(
    h('div', { class: 'section-title' }, icon('sparkle'), 'تنظیمات سریع'),
    h('div', { class: 'card' }, v, m, duck, fade),
    h('div', { class: 'footer-space' }),
    h('button', { class: 'btn primary block', onClick: () => app.show('editor') }, icon('wave'), 'میکس و ویرایش'),
    h('div', { class: 'section-title' }, icon('folder'), 'پروژه‌های اخیر', h('span', { class: 'spacer' }),
      h('button', { class: 'link', onClick: () => app.newProject() }, '+ جدید')),
    recentBox,
    h('div', { class: 'footer-space' }));

  function addFiles() {
    const empty = store.tracks.find((t) => !t.sourceId);
    if (empty) { app.importInto(empty.id); return; }
    const full = store.tracks.length >= 8;
    const close = openSheet('افزودن فایل', h('div', {},
      h('p', { class: 'muted', style: { marginTop: 0 } }, full ? 'همه ترک‌ها پر هستند (حداکثر ۸). فایل جدید جایگزین کدام شود؟' : 'همه ترک‌ها پر هستند. ترک جدید بسازیم؟'),
      full ? null : h('div', { class: 'row' },
        h('button', { class: 'btn grow', onClick: () => { close(); const t = store.addTrack('voice'); app.importInto(t.id); } }, icon('mic'), 'ترک صدای جدید'),
        h('button', { class: 'btn grow', onClick: () => { close(); const t = store.addTrack('music'); app.importInto(t.id); } }, icon('music'), 'ترک موسیقی جدید')),
      h('div', { class: 'footer-space' }),
      h('div', { class: 'muted small' }, 'یا جایگزینی:'),
      ...store.tracks.map((t) => h('button', { class: 'menu-item', onClick: () => { close(); app.importInto(t.id); } }, icon(t.type === 'voice' ? 'mic' : 'music'), t.name))));
  }

  function trackCard(t) {
    const T = TYPE[t.type];
    const src = store.source(t);
    if (!t.sourceId) {
      return h('div', { class: 'card track-card empty', style: { '--c': T.c }, role: 'button', onClick: () => app.importInto(t.id) },
        h('div', { class: 'track-icon' }, icon(T.icon)),
        h('div', { class: 'info' }, h('div', { class: 'name' }, T.empty), h('div', { class: 'meta' }, T.hint + ' • MP3, M4A, WAV, OGG, FLAC')),
        h('div', { class: 'icon-btn glass' }, icon('plus')));
    }
    const mini = h('canvas', { class: 'mini' });
    const playing = player.playing && player.only === t.id;
    const raw = store.rawSource(t);
    const pend = store.processor?.pending(t), failed = store.processor?.failed(t);
    const status = !raw ? h('div', { class: 'badge-missing' }, '⚠ فایل منبع پیدا نشد — برای بازیابی همان فایل را دوباره وارد کنید (برش‌ها و تنظیمات حفظ می‌شوند)')
      : failed ? h('div', { class: 'badge-missing' }, '⚠ پردازش ناموفق بود — نسخه پردازش‌نشده پخش می‌شود')
      : pend != null || (src && src.preview) ? h('div', { class: 'badge-proc' }, `در حال پردازش… ${Math.round((pend || 0) * 100)}% — تا آن موقع نسخه پردازش‌نشده پخش می‌شود`)
      : null;
    const card = h('div', { class: 'card track-card', style: { '--c': T.c } },
      h('div', { class: 'track-icon', onClick: () => { store.select(t.id); app.show('editor'); } }, icon(T.icon)),
      h('div', { class: 'info', onClick: () => { store.select(t.id); app.show('editor'); } },
        h('div', { class: 'name fname', dir: 'auto' }, t.file?.name || t.name),
        status,
        src
          ? h('div', { class: 'meta num' }, `${fmtTime(t.segments.reduce((a, g) => a + Math.max(0, g.trimEnd - g.trimStart), 0))}${t.segments.length > 1 ? ' • ' + t.segments.length + ' seg' : ''} • ${t.file?.format || ''} • ${fmtBytes(t.file?.size)}`)
          : null,
        src ? mini : null),
      h('div', { class: 'actions' },
        src ? iconBtn(playing ? 'pause' : 'play', () => { playing ? player.pause() : player.playTrack(t.id); }, { title: 'پخش این ترک', cls: 'glass' }) : null,
        iconBtn('replace', () => app.importInto(t.id), { title: 'جایگزینی' }),
        iconBtn('x', () => app.removeTrackAudio(t.id), { title: 'حذف' })));
    if (src) requestAnimationFrame(() => drawMini(mini, src, t, T.grad));
    return card;
  }

  function refreshTracks() {
    clear(tracksBox);
    store.tracks.forEach((t) => tracksBox.appendChild(trackCard(t)));
  }

  function refreshHeader() {
    const p = store.project;
    projName.textContent = p.name;
    const d = projectDuration(p, store.sources, false);
    const n = p.tracks.filter((t) => hasAudio(t, store.sources)).length;
    projMeta.textContent = `${fmtTime(d)} • ${n} track${n === 1 ? '' : 's'}`;
    const vt = p.tracks.find((t) => t.type === 'voice'), mt = p.tracks.find((t) => t.type === 'music');
    if (vt) v.slider.set(vt.gain); if (mt) m.slider.set(mt.gain);
    duck.toggle.set(p.ducking.enabled);
    fade.toggle.set(!!mt && !!mt.fadeOn);
  }

  async function refreshRecent() {
    clear(recentBox);
    let list = [];
    try { list = await db.listProjects(); } catch (_) {}
    if (!list.length) { recentBox.appendChild(h('div', { class: 'empty-note' }, 'هنوز پروژه‌ای ذخیره نشده است.')); return; }
    for (const r of list.slice(0, 12)) {
      const cur = r.id === store.project.id;
      recentBox.appendChild(h('div', { class: 'card proj' + (cur ? ' current' : '') },
        h('div', { class: 'ic', onClick: () => !cur && app.openProject(r.id) }, icon('music')),
        h('div', { class: 'info', onClick: () => !cur && app.openProject(r.id) },
          h('div', { class: 'name' }, r.name + (cur ? ' (باز)' : '')),
          h('div', { class: 'meta num muted small' }, `${fmtTime(r.duration)} • ${r.tracks} tracks • ${new Date(r.updated).toLocaleString('fa-IR', { dateStyle: 'short', timeStyle: 'short' })}`)),
        iconBtn('trash', async () => { if (await app.deleteProject(r.id)) refreshRecent(); }, { title: 'حذف' })));
    }
  }

  const SAVED = { saved: 'ذخیره شد ✓', dirty: 'در حال ذخیره…', error: 'خطای ذخیره', new: '' };
  let recentTimer, procTimer;
  store.on('change', (kind) => { if (app.screen === 'home') { refreshHeader(); if (kind !== 'param') refreshTracks(); } });
  store.on('project', () => { refreshTracks(); refreshHeader(); refreshRecent(); });
  player.on('state', () => app.screen === 'home' && refreshTracks());
  store.on('processing', () => { if (app.screen === 'home') { clearTimeout(procTimer); procTimer = setTimeout(refreshTracks, 250); } });

  return {
    onShow() { refreshTracks(); refreshHeader(); refreshRecent(); },
    onSaved(state) {
      statusEl.textContent = SAVED[state] || '';
      if (state === 'saved') { clearTimeout(recentTimer); recentTimer = setTimeout(() => app.screen === 'home' && refreshRecent(), 300); }
    },
  };
}
