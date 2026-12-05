// Export panel: format / quality / Telegram preset + real progress.
import { h, icon, clear, iconBtn, toggle, segmented, toast } from './dom.js';
import { FORMATS, STAGES, exportProject, normalizeSettings, estimateSize, validateProject, safeFileName } from '../export/exporter.js';
import { fmtTime, fmtBytes, AppError } from '../core/util.js';
import { isApp, deleteExport } from '../platform.js';
import { aacWebSupported } from '../export/aac-web.js';

const STAGE_LABEL = { engine: 'بارگذاری موتور', prepare: 'آماده‌سازی و بررسی پروژه', render: 'رندر میکس', encode: 'رمزگذاری', finalize: 'نهایی‌سازی و ذخیره' };
const FMT_DESC = {
  mp3: 'سازگاری با همه دستگاه‌ها و پلیرها',
  m4a: 'AAC • کیفیت خوب با حجم کمتر',
  opus: 'Opus در OGG • مخصوص پیام صوتی تلگرام',
  wav: 'بدون فشرده‌سازی • حجم زیاد',
};

export function mountExport(app, root) {
  const { store } = app;
  let job = null;
  const opusOK = true; // WebCodecs or the WebAssembly fallback
  let aacOK = isApp ? true : null;
  if (!isApp) aacWebSupported(2, 48000, 192000).then((v) => { aacOK = v; render(); });

  const S = () => store.project.export;
  // export preferences are saved with the project but are not undo steps
  const set = (fn) => { fn(store.project.export); store.emit('saved-state-dirty'); };

  const body = h('div', {});
  root.append(h('div', { class: 'topbar' }, iconBtn('back', () => app.show('editor'), { title: 'بازگشت' }),
    h('div', { class: 'title' }, 'خروجی گرفتن'), h('div', { style: { width: '42px' } })), body);

  function render() {
    if (job) return; // keep progress view stable
    clear(body);
    const s = normalizeSettings(S());
    const tg = !!S().telegramVoice;
    const v = validateProject(store.project, store.sources);

    // Telegram preset
    body.append(h('div', { class: 'card tg-card' },
      h('div', { class: 'tg' }, icon('telegram')),
      h('div', { class: 'grow' }, h('div', { style: { fontWeight: 600 } }, 'پیام صوتی تلگرام'),
        h('div', { class: 'muted small num', style: { textAlign: 'start' } }, 'OGG/Opus • Mono • 48kHz • 64kbps')),
      toggle(tg, (on) => { set((e) => { e.telegramVoice = on; if (on) e.format = 'opus'; }); render(); })));

    // formats
    body.append(h('div', { class: 'section-title' }, icon('download'), 'فرمت خروجی'));
    const grid = h('div', { class: 'fmt-grid' });
    for (const [k, f] of Object.entries(FORMATS)) {
      const unavailable = (f.needsAac && aacOK === false) || (k === 'opus' && opusOK === false);
      grid.append(h('button', {
        class: 'fmt' + (s.format === k ? ' on' : ''), disabled: unavailable || (tg && k !== 'opus'),
        onClick: () => { set((e) => { e.format = k; e.bitrate = FORMATS[k].def || e.bitrate; }); render(); },
      }, h('b', {}, f.label), h('small', {}, f.needsAac && aacOK === false ? 'این مرورگر رمزگذار AAC ندارد' : FMT_DESC[k])));
    }
    body.append(grid);

    // quality
    const f = FORMATS[s.format];
    const q = h('div', { class: 'card', style: { marginTop: '12px' } });
    if (f.bitrates) {
      q.append(h('div', { class: 'field-label' }, 'بیت‌ریت (kbps)'),
        h('div', { class: 'chips fill' }, ...f.bitrates.map((b) => h('button', {
          class: 'chip num' + (s.bitrate === b ? ' on' : ''), disabled: tg,
          onClick: () => { set((e) => { e.bitrate = b; }); render(); },
        }, String(b)))));
    }
    q.append(h('div', { class: 'field-label' }, 'نرخ نمونه'),
      f.rates.length > 1 && !tg
        ? segmented(f.rates.map((r) => ({ value: r, label: (r / 1000).toFixed(1) + ' kHz' })), s.sampleRate, (r) => { set((e) => { e.sampleRate = r; }); render(); })
        : h('div', { class: 'muted small num' }, (s.sampleRate / 1000).toFixed(1) + ' kHz' + (s.format === 'opus' ? ' (Opus همیشه 48kHz)' : '')));
    q.append(h('div', { class: 'field-label' }, 'کانال'),
      tg ? h('div', { class: 'muted small' }, 'مونو (لازمه پیام صوتی)')
        : segmented([{ value: 1, label: 'مونو' }, { value: 2, label: 'استریو' }], s.channels, (c) => { set((e) => { e.channels = c; }); render(); }));
    const nameIn = h('input', { class: 'input', dir: 'auto', placeholder: store.project.name, value: S().fileName || '', maxlength: 80 });
    nameIn.addEventListener('change', () => { set((e) => { e.fileName = nameIn.value.trim(); }); render(); });
    q.append(h('div', { class: 'field-label' }, h('span', {}, 'نام فایل'), h('span', { class: 'fname', dir: 'auto' }, safeFileName(S().fileName || store.project.name, f.ext))), nameIn);
    body.append(q);

    // summary
    body.append(h('div', { class: 'card summary', style: { marginTop: '12px' } },
      h('div', {}, h('small', {}, 'مدت'), h('b', {}, fmtTime(v.duration))),
      h('div', {}, h('small', {}, 'حجم تقریبی'), h('b', {}, '~' + fmtBytes(estimateSize(s, v.duration)))),
      h('div', {}, h('small', {}, 'کدک'), h('b', {}, { mp3: 'MP3 (LAME)', m4a: 'AAC-LC', opus: 'Opus', wav: 'PCM 16-bit' }[s.format])),
      h('div', {}, h('small', {}, 'کانال / نرخ'), h('b', {}, `${s.channels === 1 ? 'Mono' : 'Stereo'} • ${s.sampleRate / 1000}k`))));

    if (s.format === 'opus' || tg) {
      body.append(h('div', { class: 'infobox' },
        'فایل OGG/Opus مونو همان قالب پیام صوتی تلگرام است. توجه: وقتی فایل را از طریق «اشتراک‌گذاری» اندروید به تلگرام می‌فرستید، تلگرام معمولاً آن را به‌صورت فایل صوتی (Audio) نشان می‌دهد، نه حباب پیام صوتی. ارسال به‌صورت حباب صوتی (sendVoice) فقط از طریق ربات تلگرام ممکن است (فاز بعدی).'));
    } else if (s.format === 'mp3' || s.format === 'm4a') {
      body.append(h('div', { class: 'infobox' }, 'MP3 و M4A در تلگرام به‌صورت «فایل صوتی» (sendAudio) با پلیر موسیقی نمایش داده می‌شوند، نه پیام صوتی.'));
    }
    if (!v.ok) body.append(h('div', { class: 'errbox' }, v.problems.join('\n')));
    if (v.duration > 20 * 60) body.append(h('div', { class: 'warnbox' }, 'پروژه طولانی است؛ رندر به حافظه زیادی نیاز دارد و ممکن است روی گوشی‌های ضعیف ناموفق باشد.'));

    body.append(h('div', { class: 'footer-space' }),
      h('button', { class: 'btn primary block', disabled: !v.ok, onClick: run }, icon('download'), 'شروع خروجی'),
      h('div', { class: 'footer-space' }));
  }

  async function run() {
    app.player.pause();
    const stageEls = {}, pcs = {};
    const list = h('ul', { class: 'stages' }, ...STAGES.map((st) => {
      pcs[st] = h('span', { class: 'pc' });
      return (stageEls[st] = h('li', {}, h('span', { class: 'dot' }), STAGE_LABEL[st], pcs[st]));
    }));
    const bar = h('i'), detail = h('div', { class: 'muted small' });
    const cancelB = h('button', { class: 'btn block', onClick: () => { if (job) { job.cancelled = true; cancelB.disabled = true; cancelB.textContent = 'در حال لغو…'; } } }, 'لغو');
    clear(body);
    body.append(h('div', { class: 'card progress' }, h('div', { style: { fontWeight: 600 } }, 'در حال ساخت خروجی…'), h('div', { class: 'pbar' }, bar), detail, list),
      h('div', { class: 'footer-space' }), cancelB);
    job = { cancelled: false };
    const W = { engine: 0.04, prepare: 0.02, render: 0.5, encode: 0.4, finalize: 0.04 };
    let cur = null;
    const onStage = (st, p, info) => {
      if (st !== cur) {
        if (cur) { stageEls[cur].className = 'done'; stageEls[cur].querySelector('.dot').replaceChildren(icon('check')); pcs[cur].textContent = ''; }
        cur = st; stageEls[st].className = 'active';
      }
      pcs[st].textContent = Math.round(p * 100) + '%';
      if (info) detail.textContent = info;
      let total = 0;
      for (const k of STAGES) { if (k === st) { total += W[k] * p; break; } total += W[k]; }
      bar.style.width = (total * 100).toFixed(1) + '%';
    };
    try {
      const prev = app.lastResult;
      const res = await exportProject(store, store.project.export, onStage, job);
      onStage('finalize', 1);
      stageEls.finalize.className = 'done';
      if (prev && prev.url) URL.revokeObjectURL(prev.url);
      if (prev && prev.native && prev.name !== res.name) deleteExport(prev.name);
      app.lastResult = res;
      job = null;
      app.show('result');
    } catch (e) {
      const cancelled = e instanceof AppError && e.code === 'cancelled';
      if (cur && stageEls[cur]) stageEls[cur].className = cancelled ? '' : 'fail';
      job = null;
      cancelB.remove();
      console.error(e);
      body.append(
        h('div', { class: 'errbox' }, cancelled ? 'خروجی لغو شد.' : (e instanceof AppError ? e.message : 'خطای غیرمنتظره در خروجی: ' + e.message) + (e.detail ? '\n(' + e.detail + ')' : '')),
        h('div', { class: 'footer-space' }),
        h('button', { class: 'btn block', onClick: () => render() }, icon('refresh'), 'بازگشت به تنظیمات'));
      if (!cancelled) toast('خروجی ناموفق بود.', 'err');
    }
  }

  store.on('project', () => render());
  return { onShow: () => render() };
}
