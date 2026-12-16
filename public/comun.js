// Utilidades compartidas entre la app del agente y el panel.
async function api(url, metodo = 'GET', cuerpo) {
  const r = await fetch(url, {
    method: metodo,
    headers: { 'Content-Type': 'application/json' },
    body: metodo === 'GET' ? undefined : JSON.stringify(cuerpo || {}),
  });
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
};
const estadoDe = (t) => (t.fuera ? 'fuera' : t.estado);
const chip = (clave) => { const [txt, color] = ESTADOS[clave] || [clave, '#64748b']; return `<span class="chip" style="--c:${color}">${txt}</span>`; };

function distanciaM(lat1, lng1, lat2, lng2) {
  const r = Math.PI / 180;
  const a = Math.sin((lat2 - lat1) * r / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin((lng2 - lng1) * r / 2) ** 2;
  return Math.round(2 * 6371000 * Math.asin(Math.sqrt(a)));
}

async function salir() {
  await api('/api/logout', 'POST').catch(() => {});
  location.href = '/';
}

const CAPA_MAPA = ['https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; OpenStreetMap' }];
const CENTRO_SMT = [-26.8303, -65.2038];
