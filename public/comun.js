// Utilidades compartidas entre la app del agente y el panel.
// Si no hay señal (o el servidor no responde) el error lleva sinRed = true.
async function api(url, metodo = 'GET', cuerpo, espera = 100) {
  let r;
  try {
    r = await fetch(url, {
      method: metodo,
      headers: { 'Content-Type': 'application/json' },
      body: metodo === 'GET' ? undefined : JSON.stringify(cuerpo || {}),
      signal: AbortSignal.timeout(espera * 1000),
    });
  } catch { throw Object.assign(new Error('No hay conexión con el servidor.'), { sinRed: true }); }
  if ([502, 503, 504].includes(r.status) && !(r.headers.get('content-type') || '').includes('json')) throw Object.assign(new Error('El servidor no responde.'), { sinRed: true });
  if (r.status === 401) { location.href = '/'; throw new Error('Sesión vencida.'); }
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(d.error || 'No se pudo completar la operación.'), d);
  return d;
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const $ = (sel, raiz = document) => raiz.querySelector(sel);
const p2 = (n) => String(n).padStart(2, '0');
const hora = (ms) => { if (!ms) return '—'; const d = new Date(ms); return `${p2(d.getHours())}:${p2(d.getMinutes())}`; };
const fechaCorta = (ms) => { const d = new Date(ms); return `${p2(d.getDate())}/${p2(d.getMonth() + 1)}`; };
const hoyISO = () => { const d = new Date(); return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`; };
const metros = (m) => (m == null ? '—' : m >= 1000 ? (m / 1000).toFixed(1).replace('.', ',') + ' km' : Math.round(m) + ' m');

function hace(ms, ahora = Date.now()) {
  const min = Math.max(0, Math.round((ahora - ms) / 60000));
  if (min < 1) return 'recién';
  if (min < 60) return `hace ${min} min`;
  const h = Math.floor(min / 60);
  return h < 24 ? `hace ${h} h ${min % 60} min` : `el ${fechaCorta(ms)} ${hora(ms)}`;
}

const ESTADOS = {
  en_puesto: ['En puesto', '#15803d'],
  fuera: ['Fuera del puesto', '#7c3aed'],
  confirmacion_vencida: ['Sin confirmar', '#d97706'],
  ausente: ['Ausente', '#dc2626'],
  por_iniciar: ['Por iniciar', '#2563eb'],
  programado: ['Programado', '#64748b'],
  sin_salida: ['Sin fichar salida', '#a16207'],
  finalizado: ['Finalizado', '#475569'],
  no_se_presento: ['No se presentó', '#991b1b'],
  cerrado_auto: ['Cerrado por alejarse', '#be185d'],
};
const estadoDe = (t) => (t.fuera ? 'fuera' : t.estado);
const chip = (clave) => { const [txt, color] = ESTADOS[clave] || [clave, '#64748b']; return `<span class="chip" style="--c:${color}">${txt}</span>`; };

function distanciaM(lat1, lng1, lat2, lng2) {
  const r = Math.PI / 180;
  const a = Math.sin((lat2 - lat1) * r / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin((lng2 - lng1) * r / 2) ** 2;
  return Math.round(2 * 6371000 * Math.asin(Math.sqrt(a)));
}

// ---------- notificaciones push ----------
const ES_IPHONE = /iPhone|iPad|iPod/.test(navigator.userAgent);
const ES_APP = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const swListo = 'serviceWorker' in navigator ? navigator.serviceWorker.register('/sw.js').catch(() => null) : Promise.resolve(null);

// 'activo' | 'inactivo' | 'bloqueado' | 'instalar' (iPhone: primero hay que instalar la app) | 'nodisp'
async function pushEstado(clave) {
  if (!clave) return 'nodisp';
  if (!('PushManager' in window) || !('Notification' in window)) return ES_IPHONE && !ES_APP ? 'instalar' : 'nodisp';
  if (Notification.permission === 'denied') return 'bloqueado';
  const reg = await swListo;
  if (!reg) return 'nodisp';
  const sub = await reg.pushManager.getSubscription();
  if (!sub || Notification.permission !== 'granted') return 'inactivo';
  // Se vuelve a informar al servidor: así el dispositivo queda a nombre de quien tiene la sesión abierta.
  await api('/api/push/suscribir', 'POST', sub.toJSON()).catch(() => {});
  return 'activo';
}

// Hay que llamarla desde un toque o clic: el navegador pide el permiso en ese momento.
async function pushActivar(clave) {
  if (await Notification.requestPermission() !== 'granted') throw new Error('No diste permiso para las notificaciones.');
  const reg = await swListo;
  if (!reg) throw new Error('Este navegador no permite notificaciones.');
  const relleno = '='.repeat((4 - clave.length % 4) % 4);
  const bytes = Uint8Array.from(atob((clave + relleno).replace(/-/g, '+').replace(/_/g, '/')), (x) => x.charCodeAt(0));
  const sub = await reg.pushManager.getSubscription() || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes });
  await api('/api/push/suscribir', 'POST', sub.toJSON());
}

async function pushDesactivar() {
  const reg = await swListo;
  const sub = await reg?.pushManager?.getSubscription();
  if (!sub) return;
  await api('/api/push/baja', 'POST', { endpoint: sub.endpoint }).catch(() => {});
  await sub.unsubscribe().catch(() => {});
}

// ---------- mi contraseña ----------
function abrirMiCuenta() {
  let dlg = document.querySelector('#dlg-clave');
  if (!dlg) { dlg = document.createElement('dialog'); dlg.id = 'dlg-clave'; document.body.append(dlg); }
  dlg.innerHTML = `<form><h3>Cambiar mi contraseña</h3>
    <label>Contraseña actual</label><input type="password" name="actual" required autocomplete="current-password">
    <label>Contraseña nueva</label><input type="password" name="nueva" required minlength="8" autocomplete="new-password">
    <p class="ayuda">Mínimo 8 caracteres.</p>
    <label>Repetir la contraseña nueva</label><input type="password" name="otra" required minlength="8" autocomplete="new-password">
    <p class="err"></p>
    <div class="acciones"><button type="button" data-x>Cancelar</button><button class="pri">Cambiar</button></div></form>`;
  const form = dlg.querySelector('form'), err = form.querySelector('.err');
  dlg.querySelector('[data-x]').onclick = () => dlg.close();
  form.onsubmit = async (e) => {
    e.preventDefault();
    const el = form.elements;
    if (el.nueva.value !== el.otra.value) { err.textContent = 'Las dos contraseñas nuevas no coinciden.'; return; }
    try {
      await api('/api/yo/clave', 'POST', { actual: el.actual.value, nueva: el.nueva.value });
      dlg.innerHTML = '<h3>Contraseña cambiada</h3><p>Desde ahora ingresás con la nueva.</p><div class="acciones"><button class="pri">Listo</button></div>';
      dlg.querySelector('button').onclick = () => dlg.close();
    } catch (x) { err.textContent = x.message; }
  };
  dlg.showModal();
}

async function salir() {
  try { await api('/api/yo'); } catch (e) { if (e.sinRed) { alert('Para salir hace falta conexión. Probá de nuevo cuando tengas señal.'); return; } }
  const quedan = typeof colaLeer === 'function' ? (await colaLeer().catch(() => [])).filter((x) => x.tipo !== 'posicion').length : 0;
  if (quedan && !confirm(`Hay ${quedan} registro(s) sin enviar. Se van a mandar cuando vuelvas a ingresar en este celular. ¿Salir igual?`)) return;
  localStorage.removeItem('transito-yo'); localStorage.removeItem('transito-turnos'); localStorage.removeItem('transito-agenda');
  await pushDesactivar().catch(() => {}); // este dispositivo deja de recibir avisos de esta persona
  await api('/api/logout', 'POST').catch(() => {});
  location.href = '/';
}

// Leaflet se baja recién cuando hace falta mostrar un mapa (ahorra datos en el celular).
let leafletListo = null;
function cargarLeaflet() {
  if (window.L) return Promise.resolve();
  leafletListo ??= new Promise((ok, mal) => {
    document.head.append(Object.assign(document.createElement('link'), { rel: 'stylesheet', href: 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css' }));
    document.head.append(Object.assign(document.createElement('script'), { src: 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js', onload: ok, onerror: () => { leafletListo = null; mal(new Error('No se pudo cargar el mapa.')); } }));
  });
  return leafletListo;
}

const CAPA_MAPA = ['https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; OpenStreetMap' }];
const CENTRO_SMT = [-26.8303, -65.2038];
