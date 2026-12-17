/* "עובד רקע" (Service Worker):
   שומר עותק של קובצי האפליקציה בטלפון, כדי שתיפתח גם בלי אינטרנט.
   את הנתונים עצמם (מ-GitHub) הוא לא שומר – זה נעשה בקוד הראשי.
   כשמעדכנים את האפליקציה: להעלות את המספר בשורה הבאה. */
const VERSION = 'dinner-v15';
const FILES = ['./', 'index.html', 'style.css', 'app.js', 'manifest.json', 'banner.jpg', 'icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== VERSION && k !== 'dinner-photos').map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  // בקשות ל-GitHub ולאתרים אחרים – תמיד ישר לרשת
  if (url.origin !== location.origin || e.request.method !== 'GET') return;
  // קובצי האפליקציה: קודם מנסים את הרשת (גרסה עדכנית), ואם אין אינטרנט – מהעותק השמור
  e.respondWith(
    fetch(e.request, { cache: 'no-cache' }).then(res => {
      const copy = res.clone();
      caches.open(VERSION).then(c => c.put(e.request, copy));
      return res;
    }).catch(() => caches.match(e.request).then(r => r || caches.match('./')))
  );
});
