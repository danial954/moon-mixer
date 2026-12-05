// App controller: wires store, player, screens, persistence and platform.
import { ProjectStore, createProject, migrateProject } from './core/project.js';
import { uid, debounce, fmtBytes, AppError } from './core/util.js';
import { Player } from './audio/player.js';
import { Processor } from './audio/processor.js';
import { decodeFile, checkFile, analyse, PEAK_RATE, RMS_RATE } from './audio/decode.js';
import { bufferToWavFile } from './audio/recorder.js';
import { openStudio } from './ui/studio.js';
import { projectDuration } from './audio/timing.js';
import * as db from './storage/db.js';
import { isApp } from './platform.js';
import { h, icon, toast, openSheet, closeTopSheet, confirmSheet, busy } from './ui/dom.js';
import { mountHome } from './ui/home.js';
import { mountEditor } from './ui/editor.js';
import { mountExport } from './ui/export.js';
import { mountResult } from './ui/result.js';
import { mountAbout } from './ui/about.js';

const TABS = [
  { id: 'home', label: 'خانه', icon: 'home' },
  { id: 'editor', label: 'ویرایشگر', icon: 'sliders' },
  { id: 'export', label: 'خروجی', icon: 'download' },
  { id: 'about', label: 'درباره', icon: 'info' },
];
const BACK = { editor: 'home', export: 'editor', result: 'export', about: 'home' };

class App {
  constructor() {
    this.store = new ProjectStore();
    this.player = new Player(this.store);
    this.processor = new Processor(this.store);
    this.store.processor = this.processor;
    this.screen = 'home';
    this.screens = {};
    this.lastResult = null;
    this.fileInput = document.getElementById('file-input');
    this.savedState = 'new';
  }

  async start() {
    this.player.on('error', (m) => toast(m, 'err'));
    this.player.on('notice', (m) => toast(m));
    if (location.search.includes('recovered')) setTimeout(() => toast('برنامه به دلیل کمبود حافظه دوباره بارگذاری شد؛ آخرین ذخیره پروژه بازیابی شد.', 'err', 7000), 800);
    this.processor.on('error', (k, m) => toast(m, 'err', 5000));
    this._buildTabbar();
    this.screens.home = mountHome(this, document.getElementById('screen-home'));
    this.screens.editor = mountEditor(this, document.getElementById('screen-editor'));
    this.screens.export = mountExport(this, document.getElementById('screen-export'));
    this.screens.result = mountResult(this, document.getElementById('screen-result'));
    this.screens.about = mountAbout(this, document.getElementById('screen-about'));

    const autosave = debounce(() => this.save(), 1200);
    this.store.on('saved-state-dirty', () => { this.savedState = 'dirty'; this.emitSaved(); autosave(); });
    document.addEventListener('visibilitychange', () => { if (document.hidden) { autosave.cancel(); this.save(); this.player.onPause(); } });

    db.requestPersist();
    // reopen the most recent project
    try {
      const list = await db.listProjects();
      if (list.length) await this.openProject(list[0].id, { quiet: true });
    } catch (e) { console.warn('restore failed', e); }
    this.show('home');
  }

  // ------------------------------------------------------------ navigation
  _buildTabbar() {
    const bar = document.getElementById('tabbar');
    this.tabBtns = {};
    for (const t of TABS) {
      const b = h('button', { type: 'button', onClick: () => this.show(t.id) }, icon(t.icon), t.label);
      this.tabBtns[t.id] = b;
      bar.appendChild(b);
    }
  }

  show(id) {
    if (!this.screens[id]) return;
    if (id === 'result' && !this.lastResult) id = 'export';
    if (this.screen !== id) this.screens[this.screen]?.onHide?.();
    this.screen = id;
    document.body.dataset.screen = id;
    document.querySelectorAll('.screen').forEach((s) => s.classList.toggle('active', s.id === 'screen-' + id));
    const tab = id === 'result' ? 'export' : id;
    Object.entries(this.tabBtns).forEach(([k, b]) => b.classList.toggle('on', k === tab));
    this.screens[id].onShow && this.screens[id].onShow();
  }

  onBack() {
    if (closeTopSheet()) return true;
    if (this.studioClose) return this.studioClose();
    if (this.screen !== 'home') { this.show(BACK[this.screen] || 'home'); return true; }
    return false;
  }
  onPause() { this.player.onPause(); }

  // ------------------------------------------------------------ import
  pickFile() {
    return new Promise((res) => {
      const inp = this.fileInput;
      inp.value = '';
      const done = () => { inp.removeEventListener('change', done); res(inp.files && inp.files[0] ? inp.files[0] : null); };
      inp.addEventListener('change', done);
      inp.click();
    });
  }

  /** Import a file into the track of `type` (or a specific track id). */
  async importInto(target, file = null) {
    const t = this.store.track(target) || this.store.trackOfType(target);
    if (!t) return;
    // replacing a working file restarts the track's edits: say so first
    if (t.sourceId && this.store.rawSource(t) &&
        !(await confirmSheet('جایگزینی فایل', `فایل جدید جایگزین «${t.name}» می‌شود و برش‌ها، بخش‌ها و پردازش‌های این ترک از نو شروع می‌شوند. (با «برگشت» قابل بازگشت است)`, 'جایگزین کن')))
      return;
    file = file || (await this.pickFile());
    if (!file) return;
    let info;
    try { info = checkFile(file); } catch (e) { toast(e.message, 'err'); return; }
    if (info.big && !(await confirmSheet('فایل بزرگ', `حجم فایل ${fmbt(file.size)} است. رمزگشایی آن ممکن است حافظه زیادی مصرف کند و روی گوشی‌های ضعیف باعث کندی شود. ادامه می‌دهید؟`, 'ادامه')))
      return;
    const b = busy('در حال خواندن فایل…');
    try {
      const src = await decodeFile(file, (st) => b.set({ reading: 'در حال خواندن فایل…', decoding: 'در حال رمزگشایی صدا…', analysing: 'در حال ساخت شکل موج…' }[st]));
      const decodedMB = (src.buffer.length * src.buffer.numberOfChannels * 4) / 1048576;
      const sid = uid();
      const relink = !!(t.sourceId && !this.store.sources.has(t.sourceId));
      this.player.pause();
      this.store.attachSource(t.id, sid, src, { keepEdits: relink });
      this.store.select(t.id);
      try { await db.putBlob(sid, file); } catch (e) { toast('ذخیره فایل در حافظه برنامه ممکن نشد؛ پروژه بدون این فایل ذخیره می‌شود.', 'err'); }
      await this.save();
      db.gcBlobs(new Set([...this.store.sources.keys()])).catch(() => {});
      toast(`«${src.meta.name}» وارد شد • ${src.meta.format} • ${src.buffer.duration.toFixed(1)}s` + (decodedMB > 250 ? `\nهشدار: ${decodedMB.toFixed(0)}MB حافظه مصرف شد.` : ''), 'ok');
    } catch (e) {
      console.error(e);
      toast(e instanceof AppError ? e.message : 'خطا در وارد کردن فایل: ' + e.message, 'err', 5000);
    } finally { b.close(); }
  }

  /** Recording studio (teleprompter + microphone). */
  openStudio() { this.player.pause(); openStudio(this); }

  /**
   * Add a recorded take: stored as a WAV with the project, placed on an empty
   * voice track (or a new one) at the timeline position where it was sung.
   * One undo step.
   */
  async addTake(buffer, start) {
    const n = this.store.tracks.filter((t) => t.file?.recorded).length + 1;
    const file = bufferToWavFile(buffer, `take-${n}.wav`);
    const { peaks, rms } = await analyse(buffer);
    const src = { buffer, peaks, peakRate: PEAK_RATE, rms, rmsRate: RMS_RATE,
      meta: { name: file.name, size: file.size, mime: 'audio/wav', format: 'WAV', duration: buffer.duration, sampleRate: buffer.sampleRate, channels: 1, recorded: true } };
    let t = this.store.tracks.find((x) => x.type === 'voice' && !x.sourceId);
    this.store.begin();
    if (!t) t = this.store.addTrack('voice');
    if (!t) { this.store.commit(); throw new AppError('حداکثر ۸ ترک مجاز است؛ یک ترک را حذف کنید.', 'tracks'); }
    const sid = uid();
    this.store.attachSource(t.id, sid, src);
    this.store.update((p) => { const tr = p.tracks.find((x) => x.id === t.id); tr.name = 'ضبط ' + n; tr.segments[0].start = start; });
    this.store.commit();
    try { await db.putBlob(sid, file); } catch (e) { toast('ذخیره ضبط در حافظه برنامه ممکن نشد.', 'err'); }
    await this.save();
    return this.store.track(t.id);
  }

  async removeTrackAudio(id) {
    const t = this.store.track(id);
    if (!t || !t.sourceId) return;
    this.player.pause();
    this.store.removeSource(id);
    toast('فایل حذف شد (با «برگشت» قابل بازگشت است).');
  }

  /** Called by Android when audio is shared into the app. */
  async onIncomingFile(name) {
    try {
      const r = await fetch('/__in/' + encodeURIComponent(name));
      if (!r.ok) throw new Error('not found');
      const blob = await r.blob();
      const file = new File([blob], name, { type: blob.type });
      const close = openSheet('فایل دریافت شد', h('div', {},
        h('p', { class: 'muted', style: { marginTop: 0 } }, `«${name}» به کدام ترک اضافه شود؟`),
        h('div', { class: 'row' },
          h('button', { class: 'btn grow', onClick: () => { close(); this.importInto('voice', file); } }, icon('mic'), 'صدا'),
          h('button', { class: 'btn grow', onClick: () => { close(); this.importInto('music', file); } }, icon('music'), 'موسیقی'))));
    } catch (e) { toast('فایل اشتراک‌گذاری‌شده خوانده نشد.', 'err'); }
  }

  // ------------------------------------------------------------ projects
  async save() {
    const p = this.store.project;
    const hasAny = p.tracks.some((t) => t.sourceId);
    if (!hasAny && this.savedState === 'new') return;
    try {
      await db.saveProject(p, projectDuration(p, this.store.sources, false));
      this.savedState = 'saved';
    } catch (e) { this.savedState = 'error'; console.warn(e); }
    this.emitSaved();
  }
  emitSaved() { this.screens.home && this.screens.home.onSaved && this.screens.home.onSaved(this.savedState); }

  async newProject() {
    this.player.pause();
    await this.save();
    const n = (await db.listProjects()).length + 1;
    this.store.load(createProject('پروژه ' + n));
    this.savedState = 'new';
    this.lastResult = null;
    this.emitSaved();
    this.show('home');
    toast('پروژه جدید ساخته شد.');
  }

  async openProject(id, { quiet = false } = {}) {
    this.player.pause();
    if (!quiet) await this.save();
    const raw = await db.loadProject(id);
    if (!raw) { toast('پروژه پیدا نشد.', 'err'); return; }
    const p = migrateProject(raw);
    const sources = new Map();
    const b = quiet ? null : busy('در حال باز کردن پروژه…');
    const missing = [];
    try {
      for (const t of p.tracks) {
        if (!t.sourceId) continue;
        const blob = await db.getBlob(t.sourceId).catch(() => null);
        if (!blob) { missing.push(t.name); continue; }
        try {
          const file = blob instanceof File ? blob : new File([blob], t.file?.name || 'audio', { type: blob.type });
          sources.set(t.sourceId, await decodeFile(file, () => {}));
        } catch (e) { missing.push(t.name); }
      }
    } finally { b && b.close(); }
    this.store.load(p, sources);
    this.savedState = 'saved';
    this.emitSaved();
    if (missing.length) toast(`فایل منبع این ترک‌ها پیدا نشد: ${missing.join('، ')}\nلطفاً دوباره وارد کنید.`, 'err', 6000);
    else if (!quiet) toast(`«${p.name}» باز شد.`, 'ok');
  }

  async deleteProject(id) {
    if (!(await confirmSheet('حذف پروژه', 'این پروژه و فایل‌های ذخیره‌شده آن از حافظه برنامه حذف می‌شود.', 'حذف', true))) return false;
    await db.deleteProject(id);
    if (id === this.store.project.id) { this.store.load(createProject()); this.savedState = 'new'; }
    toast('پروژه حذف شد.');
    return true;
  }

  rename() {
    const inp = h('input', { class: 'input', value: this.store.project.name, maxlength: 60 });
    const close = openSheet('نام پروژه', h('div', {}, inp, h('div', { class: 'footer-space' }),
      h('button', { class: 'btn primary block', onClick: () => {
        const v = inp.value.trim();
        if (v) this.store.update((p) => { p.name = v; }, 'param');
        close();
      } }, 'ذخیره')));
    setTimeout(() => inp.focus(), 50);
  }
}
const fmbt = fmtBytes;

window.addEventListener('error', (e) => {
  if (String(e.message).includes('ResizeObserver')) return; // benign browser notice
  console.error(e.error || e.message); toast('خطای غیرمنتظره: ' + (e.message || ''), 'err'); });
window.addEventListener('unhandledrejection', (e) => {
  const r = e.reason; console.error(r);
  toast(r instanceof AppError ? r.message : 'خطا: ' + (r && r.message || r), 'err');
});

// iOS Safari ignores user-scalable=no: block page pinch-zoom (the timeline has its own)
document.addEventListener('gesturestart', (e) => e.preventDefault(), { passive: false });
document.addEventListener('dblclick', (e) => e.preventDefault(), { passive: false });

const app = new App();
window.App = app;
app.start();

// PWA (browser mode only)
if (!isApp && 'serviceWorker' in navigator && location.protocol.startsWith('http') && !location.search.includes('nosw')) {
  navigator.serviceWorker.register('./sw.js').catch((e) => console.warn('SW', e));
}
