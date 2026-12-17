// Service worker: permite abrir la app sin conexión, muestra las notificaciones push
// y manda lo que quedó pendiente cuando vuelve la señal.
importScripts('/cola.js');

const APP = 'transito-app-1', EXTERNOS = 'transito-externos-1', MAPAS = 'transito-mapas-1';
const MAX_MAPAS = 400; // recuadros de mapa guardados
// Lo que necesita el agente para trabajar sin señal.
const BASE = ['/', '/agente.html', '/estilos.css', '/comun.js', '/reglas.js', '/cola.js', '/agente.js', '/manifest.webmanifest', '/marca/smt-isotipo.png', '/marca/smt-vertical.png'];

self.addEventListener('install', (e) => {
  self.skipWaiting();
  e.waitUntil(caches.open(APP).then((c) => Promise.allSettled(BASE.map((u) => c.add(u)))));
});
self.addEventListener('activate', (e) => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (![APP, EXTERNOS, MAPAS].includes(k)) await caches.delete(k);
  await self.clients.claim();
})()));

// Archivos propios: primero el servidor (así siempre se ve la última versión). Si no contesta en unos
// segundos se usa la copia guardada, y por un rato se usa directamente la copia para no esperar de nuevo.
let sinRedHasta = 0;
async function propio(req) {
  const c = await caches.open(APP), copia = await c.match(req, { ignoreSearch: true });
  if (copia && Date.now() < sinRedHasta) return copia;
  try {
    const r = await Promise.race([fetch(req), new Promise((_, mal) => setTimeout(() => mal(new Error('demora')), copia ? 4000 : 45000))]);
    if (r.ok) c.put(req, r.clone());
    return r.status >= 500 && copia ? copia : r;
  } catch (e) {
    sinRedHasta = Date.now() + 15000;
    if (copia) return copia;
    throw e;
  }
}

// Letras, librería del mapa y recuadros del mapa no cambian: si ya están guardados no se gastan datos.
async function guardado(req, nombre) {
  const c = await caches.open(nombre), copia = await c.match(req.url);
  if (copia) return copia;
  const r = await fetch(req.url, { mode: 'cors', credentials: 'omit' });
  if (r.ok) {
    await c.put(req.url, r.clone());
    if (nombre === MAPAS) { const ks = await c.keys(); for (const k of ks.slice(0, Math.max(0, ks.length - MAX_MAPAS))) await c.delete(k); }
  }
  return r;
}

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  const u = new URL(e.request.url);
  if (u.origin === location.origin) {
    if (u.pathname.startsWith('/api/') || u.pathname.startsWith('/fotos/') || u.pathname === '/sw.js') return;
    e.respondWith(propio(e.request));
  } else if (['unpkg.com', 'fonts.googleapis.com', 'fonts.gstatic.com'].includes(u.hostname)) e.respondWith(guardado(e.request, EXTERNOS));
  else if (u.hostname.endsWith('tile.openstreetmap.org')) e.respondWith(guardado(e.request, MAPAS));
});

// Android avisa cuando vuelve la conexión, aunque la app esté cerrada.
self.addEventListener('sync', (e) => {
  if (e.tag === 'cola') e.waitUntil(colaEnviar().then((r) => { if (r.estado === 'sinred') throw new Error('Sigue sin conexión'); }));
});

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

// Al tocar el aviso: se trae al frente la app si ya está abierta (y se le dice qué mostrar), o se abre.
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const destino = new URL(e.notification.data?.url || '/', location.origin);
  e.waitUntil((async () => {
    const abiertas = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const una = abiertas.find((c) => new URL(c.url).pathname === destino.pathname);
    if (una) { await una.focus(); una.postMessage({ ir: destino.hash }); return; }
    await self.clients.openWindow(destino.href);
  })());
});
