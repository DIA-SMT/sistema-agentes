// Service worker: permite instalar el sistema como app y muestra las notificaciones push.
// No guarda nada en caché: todo se pide siempre al servidor.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});

self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data.json(); } catch {}
  e.waitUntil(self.registration.showNotification(d.titulo || 'Tránsito SMT', {
    body: d.cuerpo || '',
    tag: d.tag || 'aviso',
    renotify: true,
    requireInteraction: true,
    icon: '/marca/icono-512.png',
    badge: '/marca/icono-512.png',
    vibrate: [300, 150, 300, 150, 300],
    data: { url: d.url || '/' },
  }));
});

// Al tocar el aviso: se trae al frente la app si ya está abierta, o se abre.
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = e.notification.data?.url || '/';
  e.waitUntil((async () => {
    const abiertas = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const una = abiertas.find((c) => new URL(c.url).pathname === url) || abiertas[0];
    if (una) { await una.focus(); return; }
    await self.clients.openWindow(url);
  })());
});
