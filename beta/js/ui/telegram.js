// Telegram bot setup + sending (sendVoice = real voice-message bubble).
import { h, icon, openSheet, toast } from './dom.js';
import { tg } from '../platform.js';

export function botSetupSheet(onReady) {
  if (!tg.available) {
    toast('ارسال با ربات فقط در نسخه اندروید (APK) فعال است. برای نسخه وب از ربات پایتونی (پوشه telegram-bot) استفاده کنید.', 'err', 6000);
    return;
  }
  const st = tg.status();
  const status = h('div', { class: 'infobox' });
  const tokenIn = h('input', { class: 'input ltr', placeholder: '123456789:AA…', autocomplete: 'off', spellcheck: false, type: 'password' });
  const verifyB = h('button', { class: 'btn small' }, 'تأیید توکن');
  const detectB = h('button', { class: 'btn small' }, 'تشخیص چت من');
  const doneB = h('button', { class: 'btn primary block', disabled: true }, icon('check'), 'آماده ارسال');
  const paint = () => {
    const s = tg.status();
    status.textContent = !s.configured ? 'ربات تنظیم نشده است.'
      : `ربات: ${s.bot}` + (s.chatId ? `  •  مقصد: ${s.chatTitle || s.chatId}` : '  •  مقصد هنوز مشخص نیست (مرحله ۳)');
    doneB.disabled = !(s.configured && s.chatId);
  };
  verifyB.onclick = async () => {
    verifyB.disabled = true; verifyB.textContent = '…';
    try { const r = await tg.setup(tokenIn.value); tokenIn.value = ''; toast('ربات تأیید شد: ' + r.bot, 'ok'); }
    catch (e) { toast(e.message, 'err', 5000); }
    verifyB.disabled = false; verifyB.textContent = 'تأیید توکن'; paint();
  };
  detectB.onclick = async () => {
    detectB.disabled = true;
    try { const r = await tg.detectChat(); toast('مقصد: ' + (r.chatTitle || r.chatId), 'ok'); }
    catch (e) { toast(e.message, 'err', 6000); }
    detectB.disabled = false; paint();
  };
  const close = openSheet('ربات تلگرام شخصی', h('div', {},
    h('ol', { class: 'small muted', style: { paddingInlineStart: '18px', margin: '0 0 10px' } },
      h('li', {}, 'در تلگرام به ‎@BotFather‎ بروید، ‎/newbot‎ را بفرستید و توکن را کپی کنید.'),
      h('li', {}, 'توکن را این‌جا وارد و تأیید کنید (فقط در حافظه امن اندروید ذخیره می‌شود).'),
      h('li', {}, 'ربات خودتان را در تلگرام باز کنید و Start بزنید (یا ربات را به گروه/کانال اضافه کنید و یک پیام بفرستید)، سپس «تشخیص چت من».'),
      h('li', {}, 'از این به بعد خروجی OGG/Opus به‌صورت حباب پیام صوتی در آن چت ارسال می‌شود و می‌توانید آن را به هر جا Forward کنید.')),
    status,
    h('div', { class: 'field-label' }, 'توکن ربات'),
    h('div', { class: 'row' }, h('div', { class: 'grow' }, tokenIn), verifyB),
    h('div', { class: 'row', style: { marginTop: '10px' } }, detectB, h('div', { class: 'grow' }),
      st.configured ? h('button', { class: 'btn small danger', onClick: () => { tg.clear(); paint(); toast('تنظیمات ربات پاک شد.'); } }, 'پاک کردن') : null),
    h('div', { class: 'footer-space' }), doneB));
  doneB.onclick = () => { close(); onReady && onReady(); };
  paint();
}

/** Send an export result through the bot; voice bubble when OGG/Opus mono. */
export async function sendViaBot(result) {
  if (!tg.available) return botSetupSheet();
  const s = tg.status();
  if (!s.configured || !s.chatId) return botSetupSheet(() => sendViaBot(result));
  const voice = result.format === 'opus';
  const mode = voice ? 'voice' : 'audio';
  toast(voice ? 'در حال ارسال پیام صوتی…' : 'در حال ارسال فایل صوتی…');
  try {
    const r = await tg.send(result, mode, '');
    toast(`ارسال شد به ${r.chatTitle || 'چت'} (${r.method})` + (voice ? '' : '\nبرای حباب پیام صوتی، خروجی OGG/Opus بگیرید.'), 'ok', 5000);
  } catch (e) { toast('ارسال ناموفق: ' + e.message, 'err', 6000); }
}
