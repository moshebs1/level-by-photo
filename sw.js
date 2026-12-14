/* Offline support: cache the app shell, serve it cache-first. Bump VERSION on release. */
var VERSION = 'level-v12';
var FILES = ['./', 'index.html', 'styles.css', 'app.js', 'cv.js', 'worker.js', 'manifest.webmanifest',
  'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-512-maskable.png'];
self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(VERSION).then(function (c) { return c.addAll(FILES); }).then(function () { return self.skipWaiting(); }));
});
self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return /^level-v[0-9]+$/.test(k) && k !== VERSION; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});
self.addEventListener('fetch', function (e) {
  if (e.request.method !== 'GET') return;
  e.respondWith(caches.match(e.request, { cacheName: VERSION, ignoreSearch: true }).then(function (hit) { return hit || fetch(e.request); }));
});
