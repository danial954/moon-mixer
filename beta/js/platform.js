// Platform layer: Android app (window.AndroidBridge) vs. plain browser/PWA.
import { AppError } from './core/util.js';

export const bridge = window.AndroidBridge || null;
export const isApp = !!bridge;
export const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
export const isStandalone = window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true;

function call(fn, ...args) {
  let r;
  try { r = JSON.parse(bridge[fn](...args)); } catch (e) { throw new AppError('خطای ارتباط با اندروید', 'native', String(e)); }
  if (!r.ok) throw new AppError('خطای سیستم اندروید: ' + (r.error || fn), 'native', r.error);
  return r;
}

export function nativeInfo() {
  if (!isApp) return null;
  try { return call('info'); } catch (_) { return null; }
}

const CHUNK = 384 * 1024; // bytes per bridge call (base64 ~512 KB)

function toBase64(u8) {
  return new Promise((res, rej) => {
    const fr = new FileReader();
    fr.onload = () => { const s = fr.result; res(s.slice(s.indexOf(',') + 1)); };
    fr.onerror = () => rej(fr.error);
    fr.readAsDataURL(new Blob([u8]));
  });
}

/** Collects bytes in memory and produces a Blob (browser mode). */
class BlobSink {
  constructor(name, mime) { this.name = name; this.mime = mime; this.parts = []; this.size = 0; }
  async write(u8) { this.parts.push(u8); this.size += u8.byteLength; }
  async close() {
    const blob = new Blob(this.parts, { type: this.mime });
    this.parts = [];
    return { name: this.name, mime: this.mime, size: blob.size, blob, native: false };
  }
  abort() { this.parts = []; }
}

/** Streams bytes to a native session (file or AAC encoder) in chunks. */
class NativeSink {
  constructor(name, mime, id) { this.name = name; this.mime = mime; this.id = id; }
  async write(u8) {
    for (let o = 0; o < u8.byteLength; o += CHUNK) {
      const part = u8.subarray(o, Math.min(u8.byteLength, o + CHUNK));
      call('write', this.id, await toBase64(part));
    }
  }
  async close() {
    const r = call('close', this.id);
    return { name: r.name, mime: this.mime, size: r.size, native: true };
  }
  abort() { try { bridge.abort(this.id); } catch (_) {} }
}

export function openSink(name, mime) {
  if (!isApp) return new BlobSink(name, mime);
  return new NativeSink(name, mime, call('openFile', name).id);
}

/** PCM16 in -> M4A out, Android MediaCodec. */
export function openAacSink(name, sampleRate, channels, bitrate) {
  if (!isApp) throw new AppError('خروجی M4A فقط در نسخه اندروید (APK) در دسترس است.', 'unsupported');
  return new NativeSink(name, 'audio/mp4', call('openAacEncoder', name, sampleRate, channels, bitrate * 1000).id);
}

/** Blob of an exported file (for the in-app player). */
export async function resultBlob(result) {
  if (result.blob) return result.blob;
  const r = await fetch('/__out/' + encodeURIComponent(result.name));
  if (!r.ok) throw new AppError('فایل خروجی پیدا نشد.', 'missing');
  return await r.blob();
}

/** Save to the phone: Download/MoonAudioMixer (app) or browser download. */
export function saveResult(result) {
  if (isApp) {
    const r = call('saveToDownloads', result.name, result.mime);
    result.uri = r.uri; result.location = r.location;
    return r.location;
  }
  if (isIOS) {
    // iOS has no Downloads folder: the Share sheet offers "Save to Files"
    const file = new File([result.blob], result.name, { type: result.mime });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      navigator.share({ files: [file], title: result.name }).catch(() => {});
      return 'Files (Share → Save to Files)';
    }
  }
  const url = URL.createObjectURL(result.blob);
  const a = document.createElement('a');
  a.href = url; a.download = result.name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  return 'Downloads';
}

export async function shareResult(result, telegram = false) {
  if (isApp) {
    if (!result.uri) saveResult(result);
    return call('share', result.uri, result.mime, telegram);
  }
  const file = new File([result.blob], result.name, { type: result.mime });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    await navigator.share({ files: [file], title: result.name });
    return { ok: true };
  }
  saveResult(result);
  throw new AppError('مرورگر از اشتراک‌گذاری فایل پشتیبانی نمی‌کند؛ فایل دانلود شد.', 'no-share');
}

export function deleteExport(name) { if (isApp) try { bridge.deleteExport(name); } catch (_) {} }
export function clearNativeCache() { if (isApp) try { bridge.clearCache(); } catch (_) {} }
let wakeLock = null;
export function keepScreenOn(on) {
  if (isApp) { try { bridge.keepScreenOn(on); } catch (_) {} return; }
  // browsers / iOS 16.4+: Screen Wake Lock API
  if (on && navigator.wakeLock && !wakeLock) navigator.wakeLock.request('screen').then((l) => { wakeLock = l; }).catch(() => {});
  if (!on && wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
}

// ------------------------------------------------------------- async bridge
const pending = new Map();
let seq = 0;
window.__onNative = (id, json) => {
  const p = pending.get(id);
  if (!p) return;
  pending.delete(id);
  let r;
  try { r = JSON.parse(json); } catch (e) { p.rej(new AppError('پاسخ نامعتبر از اندروید')); return; }
  if (r.ok) p.res(r); else p.rej(new AppError(r.error || 'خطا', 'native', r.error));
};
function callAsync(fn, ...args) {
  return new Promise((res, rej) => {
    const id = 'cb' + (++seq);
    pending.set(id, { res, rej });
    try {
      const r = JSON.parse(bridge[fn](id, ...args));
      if (!r.ok) { pending.delete(id); rej(new AppError(r.error || 'خطا', 'native')); }
    } catch (e) { pending.delete(id); rej(new AppError('خطای ارتباط با اندروید', 'native', String(e))); }
  });
}

/** Your own Telegram bot (token stays in Android, never in JS). */
export const tg = {
  available: isApp && typeof bridge.tgStatus === 'function',
  status: () => JSON.parse(bridge.tgStatus()),
  setup: (token) => callAsync('tgSetup', token),
  detectChat: () => callAsync('tgDetectChat'),
  send: (result, mode, caption = '') => callAsync('tgSend', result.name, mode, caption, Math.round(result.duration || 0), result.mime),
  clear: () => JSON.parse(bridge.tgClear()),
};
