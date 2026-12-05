// Service worker (browser/PWA mode only; the APK serves files from assets).
// beta: own cache prefix; never touch the stable app's caches on the same origin
const PREFIX = 'moon-beta-';
const CACHE = PREFIX + 'v4';
const SHELL = [
  './', './index.html', './css/app.css', './manifest.webmanifest', './icons/icon.svg', './icons/icon-192.png', './icons/icon-512.png', './icons/icon-maskable-512.png', './icons/apple-touch-icon.png',
  './fonts/Vazirmatn-Regular.woff2', './fonts/Vazirmatn-Medium.woff2', './fonts/Vazirmatn-Bold.woff2',
  './vendor/lame.min.js', './vendor/mp4-muxer.js', './vendor/opus/encoderWorker.min.js', './vendor/decoders/ogg-opus-decoder.min.js', './vendor/decoders/ogg-vorbis-decoder.min.js',
  './js/main.js', './js/channel.js', './js/platform.js', './js/core/util.js', './js/core/project.js',
  './js/audio/timing.js', './js/audio/decode.js', './js/audio/graph.js', './js/audio/player.js', './js/audio/render.js', './js/audio/limiter-worklet.js', './js/audio/recorder.js', './js/audio/dsp-worker.js', './js/audio/processor.js', './js/audio/loudness.js', './js/export/loudness-match.js',
  './js/export/exporter.js', './js/export/pcm.js', './js/export/wav.js', './js/export/mp3.js', './js/export/mp3-worker.js', './js/export/opus.js', './js/export/aac.js', './js/export/aac-web.js', './js/export/opus-wasm.js',
  './js/storage/db.js',
  './js/ui/dom.js', './js/ui/icons.js', './js/ui/timeline.js', './js/ui/home.js', './js/ui/editor.js', './js/ui/export.js', './js/ui/result.js', './js/ui/about.js', './js/ui/studio.js', './js/ui/telegram.js',
];
self.addEventListener('install', (e) => e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())));
self.addEventListener('activate', (e) => e.waitUntil(
  caches.keys().then((ks) => Promise.all(ks.filter((k) => k.startsWith(PREFIX) && k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())));
// network-first (so edits show up during development), cache fallback offline
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(fetch(e.request).then((r) => {
    if (r.ok) { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
    return r;
  }).catch(() => caches.match(e.request, { ignoreSearch: true })));
});
