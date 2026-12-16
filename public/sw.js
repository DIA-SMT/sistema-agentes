// Service worker mínimo: permite instalar el sistema como app en el celular.
// No guarda nada en caché: todo se pide siempre al servidor.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});
