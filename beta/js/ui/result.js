// Export result: play, save, share (Telegram), mix another.
import { h, icon, clear, iconBtn, slider, toast } from './dom.js';
import { fmtTime, fmtBytes, gainToDb } from '../core/util.js';
import { isApp, resultBlob, saveResult, shareResult } from '../platform.js';
import { sendViaBot } from './telegram.js';

export function mountResult(app, root) {
  const audio = new Audio();
  audio.preload = 'auto';
  let url = null, forName = null;
  const body = h('div', {});
  root.append(h('div', { class: 'topbar' }, iconBtn('back', () => app.show('export'), { title: 'بازگشت' }), h('div', { class: 'title' }), h('div', { style: { width: '42px' } })), body);

  async function load(r) {
    if (forName === r.name + r.size) return;
    forName = r.name + r.size;
    audio.pause();
    if (url) URL.revokeObjectURL(url);
    url = null;
    try {
      const blob = await resultBlob(r);
      url = URL.createObjectURL(blob);
      audio.src = url;
    } catch (e) { toast('پیش‌نمایش فایل خروجی ممکن نشد.', 'err'); }
  }

  function render() {
    const r = app.lastResult;
    clear(body);
    if (!r) return;
    load(r);
    const conf = h('div', { class: 'confetti' }, ...Array.from({ length: 16 }, (_, i) => h('i', { style: {
      left: (8 + Math.random() * 84) + '%', top: (Math.random() * 40) + '%', background: ['#49E7F5', '#5B8CFF', '#A77AFF', '#EC76D9', '#FFC861'][i % 5],
      animationDelay: (Math.random() * 0.6) + 's', transform: `rotate(${Math.random() * 180}deg)` } })));
    const check = icon('check'); check.setAttribute('stroke-width', '3');
    body.append(h('div', { class: 'success' }, conf, h('div', { class: 'ring' }, check),
      h('h2', {}, 'میکس شما آماده است!'),
      h('p', { class: 'muted', style: { margin: 0 } }, 'فایل را چطور می‌خواهید؟')));

    const peakDb = gainToDb(r.peak);
    body.append(h('div', { class: 'card summary', style: { margin: '14px 0' } },
      h('div', {}, h('small', {}, 'فایل'), h('b', { class: 'fname', dir: 'auto', style: { fontSize: '13px' } }, r.name)),
      h('div', {}, h('small', {}, 'حجم'), h('b', {}, fmtBytes(r.size))),
      h('div', {}, h('small', {}, 'مدت'), h('b', {}, fmtTime(r.duration))),
      h('div', {}, h('small', {}, 'فرمت'), h('b', {}, `${r.label} • ${r.channels === 1 ? 'Mono' : 'Stereo'}${r.bitrate ? ' • ' + r.bitrate + 'k' : ''}`)),
      r.lufs != null && isFinite(r.lufs) ? h('div', {}, h('small', {}, 'بلندی (LUFS)'), h('b', { dir: 'ltr' }, r.lufs + ' LUFS')) : null,
      h('div', {}, h('small', {}, 'پیک خروجی'), h('b', { style: { color: peakDb > -0.1 ? 'var(--danger)' : 'inherit' } }, isFinite(peakDb) ? peakDb.toFixed(1) + ' dBFS' : '-∞')),
      h('div', {}, h('small', {}, 'محل ذخیره'), h('b', { style: { fontSize: '12px', overflowWrap: 'anywhere' } }, isApp ? (r.location || (r.saveError ? 'خطا' : '—')) : 'مرورگر'))));
    if (r.saveError) body.append(h('div', { class: 'errbox' }, 'ذخیره در Download ناموفق بود: ' + r.saveError));
    if (peakDb > -0.1) body.append(h('div', { class: 'warnbox' }, 'پیک خروجی به 0dBFS رسیده است؛ ممکن است کلیپینگ شنیده شود. لیمیتر مستر را روشن کنید یا بلندی را کم کنید.'));

    const action = (ic, label, sub, fn) => h('button', { class: 'action-row', onClick: fn },
      h('div', { class: 'ic' }, icon(ic)), h('div', { class: 'label' }, label, sub ? h('small', {}, sub) : null));
    body.append(
      action('bot', 'ارسال به‌صورت پیام صوتی (ربات شخصی)', r.format === 'opus' ? 'حباب پیام صوتی واقعی (sendVoice) — قابل Forward' : 'این فرمت به‌صورت فایل صوتی می‌رود؛ برای حباب، OGG/Opus بگیرید', () => sendViaBot(r)),
      action('telegram', 'باز کردن در تلگرام', 'اشتراک فایل از طریق اندروید (معمولاً به‌صورت فایل صوتی)', async () => {
        try { const x = await shareResult(r, true); if (isApp && !x.telegramFound) toast('تلگرام پیدا نشد؛ برنامه را از فهرست انتخاب کنید.'); } catch (e) { toast(e.message, 'err'); }
      }),
      action('share', 'اشتراک‌گذاری…', 'سایر برنامه‌ها', async () => { try { await shareResult(r, false); } catch (e) { toast(e.message, 'err'); } }),
      action('save', isApp ? 'ذخیره دوباره در Download' : 'دانلود فایل', isApp ? (r.location || '') : '', () => {
        try { const loc = saveResult(r); toast('ذخیره شد: ' + loc, 'ok'); render(); } catch (e) { toast(e.message, 'err'); }
      }));

    // player
    const pp = h('button', { class: 'pp', 'aria-label': 'پخش', onClick: () => (audio.paused ? audio.play().catch((e) => toast('پخش ممکن نشد: ' + e.message, 'err')) : audio.pause()) }, icon('play'));
    const time = h('div', { class: 'num muted small', style: { textAlign: 'center' } }, '00:00.00 / ' + fmtTime(r.duration));
    const seek = slider({ min: 0, max: Math.max(0.01, r.duration), step: 0.01, value: 0, onInput: (v) => { audio.currentTime = v; } });
    audio.ontimeupdate = () => { seek.set(audio.currentTime); time.textContent = fmtTime(audio.currentTime) + ' / ' + fmtTime(r.duration); };
    audio.onplay = () => pp.replaceChildren(icon('pause'));
    audio.onpause = audio.onended = () => pp.replaceChildren(icon('play'));
    body.append(h('div', { class: 'card player-card' }, pp, h('div', { class: 'grow' }, seek, time)));

    body.append(h('div', { class: 'footer-space' }),
      h('button', { class: 'btn primary block', onClick: () => { audio.pause(); app.show('editor'); } }, icon('refresh'), 'میکس دیگر'),
      h('div', { class: 'row', style: { marginTop: '10px' } },
        h('button', { class: 'btn grow', onClick: () => { audio.pause(); app.newProject(); } }, icon('plus'), 'پروژه جدید')),
      h('div', { class: 'footer-space' }));
  }

  return { onShow: render, onHide: () => audio.pause() };
}
