/* IRCA Filing service worker — cache the app shell, never cache API calls. */
var CACHE = 'irca-filing-v6';
var SHELL = ['./', './index.html', './irca-upgrade.js', './manifest.json', './icon.svg'];

self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(CACHE).then(function (c) { return c.addAll(SHELL); })
    .then(function () { return self.skipWaiting(); }));
});

self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k !== CACHE; })
      .map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});

self.addEventListener('fetch', function (e) {
  var url = new URL(e.request.url);
  // Never cache the Apps Script backend or Google Sheets/Drive calls.
  if (url.hostname.indexOf('script.google') > -1 ||
      url.hostname.indexOf('googleapis.com') > -1 ||
      url.hostname.indexOf('drive.google.com') > -1 ||
      url.hostname.indexOf('docs.google.com') > -1) {
    return;
  }
  if (e.request.method !== 'GET') return;
  e.respondWith(
    caches.match(e.request).then(function (hit) {
      return hit || fetch(e.request).then(function (res) {
        var copy = res.clone();
        caches.open(CACHE).then(function (c) { c.put(e.request, copy); });
        return res;
      });
    })
  );
});
