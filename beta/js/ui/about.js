// About / feature status (implemented vs partial vs planned) / storage tools.
import { h, icon, clear, toast, confirmSheet } from './dom.js';
import { fmtBytes } from '../core/util.js';
import { isApp, nativeInfo, clearNativeCache } from '../platform.js';
import * as db from '../storage/db.js';
import { CHANNEL } from '../channel.js';
import { botSetupSheet } from './telegram.js';

const STATUS = [
  ['done', 'ورود فایل (MP3, M4A, AAC, WAV, OGG/Opus, FLAC)، اعتبارسنجی و پیام خطای فایل خراب'],
  ['done', 'شکل موج، تایم‌لاین مشترک، زوم/پن/پینچ، Snap، جابجایی و برش با لمس'],
  ['done', 'تنظیم دقیق موقعیت و برش با عدد (۰.۰۱ ثانیه)'],
  ['done', 'پخش همگام با ساعت مشترک، Seek، پرش ۵ ثانیه، ابتدا/انتها'],
  ['done', 'بلندی هر ترک ۰ تا ۲۰۰٪ (لحظه‌ای)، Mute/Solo، بلندی و Mute مستر'],
  ['done', 'فید ورود/خروج با ۳ منحنی، نمایش روی تایم‌لاین'],
  ['done', 'داکینگ موسیقی بر اساس سطح صدای گوینده با Look-ahead، Hold و Release'],
  ['done', 'تکرار موسیقی: تا پایان صدا / تعداد مشخص'],
  ['done', 'اکولایزر ۳ باند و کمپرسور با پریست'],
  ['done', 'لیمیتر Look-ahead (AudioWorklet)، پیک‌متر، هشدار کلیپ و نمایش GR'],
  ['done', 'Undo / Redo برای همه ویرایش‌ها'],
  ['done', 'ذخیره خودکار پروژه + فایل‌ها، فهرست پروژه‌های اخیر، بازیابی فایل گم‌شده'],
  ['done', 'خروجی WAV، MP3 (با هدر LAME بدون تأخیر)، OGG/Opus (پیام صوتی تلگرام)'],
  ['done', 'یک مسیر پردازش مشترک برای پیش‌نمایش و خروجی'],
  [isApp ? 'part' : 'plan', 'خروجی M4A/AAC با MediaCodec اندروید' + (isApp ? '' : ' (فقط در APK)')],
  ['done', 'ذخیره در Download و اشتراک‌گذاری با تلگرام (اپ اندروید)'],
  ['done', 'تقسیم (Split)، چند بخش در هر ترک، کپی/حذف بخش، جابجایی تکی یا گروهی'],
  ['done', 'افکت جداگانه برای هر بخش (بلندی، ریورب، دیلی، EQ، کمپرسور، فیلترها، گیت، نرمال‌سازی) + کپی به همه بخش‌ها'],
  ['done', 'نوار اسکرول افقی زیر تایم‌لاین، نوار پخش ثابت، تایم‌لاین با ارتفاع محدود'],
  ['done', 'پخش بدون قطعی حین پردازش، حافظه کنترل‌شده برای برگشت (Undo)'],
  ['done', 'استودیو ضبط: ضبط با میکروفون روی موسیقی، تله‌پرامپتر، شمارش معکوس، چند برداشت'],
  [isApp ? 'part' : 'part', 'هم‌ترازی ضبط با موسیقی (جبران خودکار تأخیر + تنظیم دستی) — نیازمند تست روی گوشی'],
  ['done', 'تا ۸ ترک (صدا یا موسیقی)، جابجایی ترتیب و حذف ترک'],
  ['done', 'نرمال‌سازی پیک، فیلتر High/Low-pass، حذف هوم برق، نویز گیت'],
  ['done', 'ریورب، دیلی، پهنای استریو (با دنباله در خروجی)'],
  ['done', 'کاهش نویز طیفی، تغییر سرعت بدون تغییر زیر و بمی، تغییر زیر و بمی (آفلاین)'],
  [isApp ? 'part' : 'plan', 'ربات تلگرام شخصی: ارسال حباب پیام صوتی واقعی (sendVoice)' + (isApp ? '' : ' (فقط در APK)')],
  ['done', 'ربات پایتونی Termux برای میکس داخل تلگرام (پوشه telegram-bot)'],
  ['part', 'اجرای آفلاین: APK آفلاین است (جز ارسال با ربات)؛ نسخه وب PWA با Service Worker'],
  ['done', 'نسخه آیفون (PWA): Opus و رمزگشای OGG با WebAssembly، M4A با WebCodecs در صورت پشتیبانی'],
  ['done', 'دی‌اسر (نرم کردن «س» و «ش»)، کاهش صدای نفس، نرم کردن زیر و بمی (بدون اتوتیون)'],
  ['done', 'پردازش آفلاین جداگانه برای هر بخش (کاهش نویز، نفس، نرم کردن، زیر و بمی)'],
  ['done', 'بلندی استاندارد LUFS (EBU R128) با اندازه‌گیری خودکار هنگام خروجی'],
  ['plan', 'رابط انگلیسی'],
];
const TAG = { done: 'انجام شده', part: 'بخشی/نیازمند تست', plan: 'برنامه آینده' };

export function mountAbout(app, root) {
  const body = h('div', {});
  root.append(h('div', { class: 'topbar' }, h('div', { style: { width: '42px' } }), h('div', { class: 'title' }, 'درباره'), h('div', { style: { width: '42px' } })), body);

  async function render() {
    clear(body);
    const info = nativeInfo();
    const est = await db.storageEstimate();
    body.append(h('div', { class: 'hero' },
      h('h1', { class: 'ltr' }, CHANNEL.name),
      h('p', { class: 'num' }, 'v' + CHANNEL.version + ' • ' + (isApp ? `Android ${info ? 'API ' + info.sdk + ' • ' + info.device : ''}` : 'Web / PWA'))));

    body.append(h('div', { class: 'section-title' }, icon('check'), 'وضعیت قابلیت‌ها'),
      h('div', { class: 'card' }, h('ul', { class: 'status-list' }, ...STATUS.map(([s, t]) => h('li', {}, h('span', { class: 'tag ' + s }, TAG[s]), h('span', {}, t))))));

    body.append(h('div', { class: 'section-title' }, icon('bot'), 'ربات تلگرام'),
      h('div', { class: 'card' },
        h('p', { class: 'muted small', style: { marginTop: 0 } }, 'با ربات شخصی خودتان، خروجی OGG/Opus به‌صورت حباب پیام صوتی واقعی ارسال می‌شود. توکن فقط در حافظه امن اندروید ذخیره می‌شود.'),
        h('button', { class: 'btn small', onClick: () => botSetupSheet() }, icon('bot'), isApp ? 'تنظیم ربات' : 'فقط در نسخه اندروید')));

    body.append(h('div', { class: 'section-title' }, icon('folder'), 'حافظه'),
      h('div', { class: 'card' },
        h('div', { class: 'muted small num' }, est ? `${fmtBytes(est.usage)} used / ${fmtBytes(est.quota)} quota` : 'نامشخص'),
        h('div', { class: 'footer-space' }),
        h('div', { class: 'row wrap' },
          h('button', { class: 'btn small', onClick: async () => { const n = await db.gcBlobs(new Set([...app.store.sources.keys()])); toast(`${n} فایل بی‌استفاده حذف شد.`); render(); } }, 'پاک‌سازی فایل‌های بی‌استفاده'),
          isApp ? h('button', { class: 'btn small', onClick: async () => {
            if (await confirmSheet('پاک کردن کش', 'فایل‌های موقت خروجی حذف می‌شوند (فایل‌های ذخیره‌شده در Download باقی می‌مانند).', 'پاک کن')) { clearNativeCache(); toast('کش پاک شد.'); }
          } }, 'پاک کردن کش خروجی') : null)));

    body.append(h('div', { class: 'section-title' }, icon('info'), 'حریم خصوصی و مجوزها'),
      h('div', { class: 'card small muted' },
        h('p', { style: { marginTop: 0 } }, 'همه پردازش‌ها روی خود گوشی انجام می‌شود. اینترنت فقط وقتی استفاده می‌شود که خودتان دکمه «ارسال با ربات» را بزنید؛ در آن صورت فایل مستقیم به سرور تلگرام می‌رود.'),
        h('p', {}, 'رمزگذار MP3: LAME (lamejs، مجوز LGPL — lame.sourceforge.net) • فونت Vazirmatn (SIL OFL) • Opus از طریق WebCodecs موتور Chromium.'),
        h('p', { style: { marginBottom: 0 } }, 'دیباگ: در اپ اندروید از کامپیوتر به chrome://inspect بروید.')));
  }
  return { onShow: render };
}
