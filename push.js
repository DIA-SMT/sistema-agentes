// Notificaciones push (Web Push): avisan al celular aunque la página esté cerrada.
// Necesita un par de claves VAPID en VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY (se generan una sola vez
// con: npx web-push generate-vapid-keys) y VAPID_SUBJECT con la dirección https del sitio.
const webpush = require('web-push');
const { q } = require('./db');

const publica = process.env.VAPID_PUBLIC_KEY || '';
const configurado = Boolean(publica && process.env.VAPID_PRIVATE_KEY && process.env.VAPID_SUBJECT);
if (configurado) webpush.setVapidDetails(process.env.VAPID_SUBJECT, publica, process.env.VAPID_PRIVATE_KEY);

// Solo se aceptan direcciones de los servicios de push de los navegadores, para que nadie
// pueda hacer que este servidor le mande pedidos a una dirección cualquiera.
const SERVICIOS = [/^fcm\.googleapis\.com$/, /\.push\.apple\.com$/, /\.notify\.windows\.com$/, /\.push\.services\.mozilla\.com$/];
function endpointValido(endpoint) {
  try {
    const u = new URL(String(endpoint));
    return u.protocol === 'https:' && String(endpoint).length < 1000 && SERVICIOS.some((r) => r.test(u.hostname));
  } catch { return false; }
}

async function suscribir(usuarioId, sub) {
  const p256dh = sub?.keys?.p256dh, auth = sub?.keys?.auth;
  if (!endpointValido(sub?.endpoint) || !/^[\w-]{20,200}$/.test(p256dh || '') || !/^[\w-]{10,100}$/.test(auth || '')) return false;
  await q(`INSERT INTO suscripciones (usuario_id, endpoint, p256dh, auth, creado) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (endpoint) DO UPDATE SET usuario_id = EXCLUDED.usuario_id, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth`,
    [usuarioId, sub.endpoint, p256dh, auth, Date.now()]);
  return true;
}

const darDeBaja = (usuarioId, endpoint) => q('DELETE FROM suscripciones WHERE usuario_id = ? AND endpoint = ?', [usuarioId, String(endpoint || '')]);

// Manda un aviso a cada dispositivo de la lista. Devuelve a cuántos llegó.
// aviso: { titulo, cuerpo, tag, url }
async function enviarA(subs, aviso) {
  if (!configurado || !subs.length) return 0;
  const datos = JSON.stringify(aviso);
  const res = await Promise.all(subs.map(async (s) => {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, datos, { TTL: 900, urgency: 'high' });
      return 1;
    } catch (e) {
      // 404 / 410: el dispositivo ya no existe o desinstaló la app. Se olvida la suscripción.
      if (e.statusCode === 404 || e.statusCode === 410) await q('DELETE FROM suscripciones WHERE id = ?', [s.id]).catch(() => {});
      else console.error('Push:', e.statusCode || '', String(e.body || e.message).slice(0, 120));
      return 0;
    }
  }));
  return res.reduce((a, b) => a + b, 0);
}

const enviarAUsuario = async (usuarioId, aviso) => enviarA(await q('SELECT * FROM suscripciones WHERE usuario_id = ?', [usuarioId]), aviso);

module.exports = { configurado, publica: configurado ? publica : null, suscribir, darDeBaja, enviarA, enviarAUsuario };
