'use strict';
// Basic offline shell. API responses are never cached (signals must be fresh).
const CACHE = 'signals-app-v46';
const SHELL = ['/', '/index.html', '/styles.css', '/icons.js', '/app.js', '/manifest.webmanifest', '/icon.svg', '/icon-192.png', '/badge-96.png', '/redesign.css', '/redesign.js', '/ads.js'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL))); self.skipWaiting(); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))); self.clients.claim(); });
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (url.pathname.startsWith('/api/')) return; // network only
  e.respondWith(fetch(e.request).catch(() => caches.match(e.request)));
});

// Web Push: payload is JSON {title, body, url, tag, kind, id} from our
// server only. Always show — including while the app is in the
// foreground — with renotify + vibration so a replaced/same-tag
// notification still alerts instead of arriving silently. Icon/badge
// are PNG: Android Chrome ignores SVG notification icons.
self.addEventListener('push', e => {
  let data = {};
  try { data = e.data ? e.data.json() : {}; } catch { data = {}; }
  const title = data.title || 'ForexWise Signals';
  const tag = data.tag || ('forexwise-' + Date.now());
  e.waitUntil((async () => {
    // Dedupe: the admin sender's phone shows a local admin copy with
    // the same tag immediately; when the real push then arrives it
    // must not alert a second time.
    try {
      const existing = await self.registration.getNotifications({ tag });
      if (existing && existing.length) return;
    } catch { /* getNotifications unsupported: show anyway */ }
    await self.registration.showNotification(title, {
      body: data.body || 'Open ForexWise Signals for the latest update.',
      icon: '/icon-192.png',
      badge: '/badge-96.png',
      tag,
      renotify: true,
      silent: false,
      vibrate: [200, 100, 200],
      timestamp: Date.now(),
      data: { url: data.url || '/', kind: data.kind || '', id: data.id || '' },
    });
  })());
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const target = (e.notification.data && e.notification.data.url) || '/';
  e.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clients) {
      if (new URL(client.url).origin === self.location.origin) {
        await client.focus();
        if ('navigate' in client) await client.navigate(target).catch(() => {});
        return;
      }
    }
    await self.clients.openWindow(target);
  })());
});
