// Servidor del sistema de control de agentes de tránsito (SMT).
process.env.TZ = process.env.TZ || 'America/Argentina/Tucuman';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { q, q1, prepararBase, enSupabase } = require('./db');
const auth = require('./auth');
const { prepararFotos, guardarFoto, leerFoto, enStorage } = require('./fotos');
const asistente = require('./asistente');
const push = require('./push');
const sugerencias = require('./sugerencias');
const Reglas = require('./public/reglas');

const PORT = Number(process.env.PORT) || 3300;
const MIN = 60_000;
const DIA = 86_400_000;

// Reglas de fichaje (en minutos / metros). Se pueden ajustar acá.
const CFG = {
  confirmarCada: 60,     // cada cuánto debe confirmar presencia
  gracia: 10,            // tolerancia antes de marcar ausente / confirmación vencida
  anticipo: 15,          // cuánto antes del inicio puede fichar entrada
  ventanaConfirmar: 10,  // cuánto antes del vencimiento se habilita confirmar
  margenSalida: 30,      // pasado el fin del turno sin salida => "sin fichar salida"
  margenGps: 30,         // metros extra que se perdonan por imprecisión del GPS
  margenFuera: 50,       // metros fuera del radio para alertar "fuera del puesto"
  posVigente: 15,        // minutos durante los cuales una posición se considera actual
  margenAlejado: 10,     // minutos para volver después de avisarle que se alejó; si no vuelve, se cierra el turno
  confirmarAlejado: 20,  // segundos que tiene que seguir afuera antes de avisarle (descarta saltos del GPS)
  precisionMaxima: 150,  // con una precisión peor que esta (metros) no se decide si está adentro o afuera
};

const TIPOS_INCIDENTE = ['Accidente', 'Semáforo fuera de servicio', 'Corte de calle', 'Vehículo mal estacionado',
  'Congestión', 'Obstrucción en calzada', 'Agresión al agente', 'Otro'];

// ---------- utilidades ----------
class HttpError extends Error {
  constructor(status, msg, extra) { super(msg); this.status = status; this.extra = extra; }
}
const mal = (msg, extra) => new HttpError(400, msg, extra);

function fechaLocal(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
const diaSemana = (fecha) => new Date(`${fecha}T12:00:00`).getDay();

function distancia(lat1, lng1, lat2, lng2) {
  const r = Math.PI / 180, R = 6371000;
  const a = Math.sin((lat2 - lat1) * r / 2) ** 2 +
    Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin((lng2 - lng1) * r / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(a)));
}

const esHora = (s) => /^([01]\d|2[0-3]):[0-5]\d$/.test(s || '');
const esFecha = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '') && !isNaN(new Date(`${s}T12:00:00`));
function coord(body) {
  const lat = Number(body.lat), lng = Number(body.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    throw mal('No se recibió una ubicación válida. Activá el GPS y permití el acceso a la ubicación.');
  }
  const precision = Number.isFinite(Number(body.precision)) ? Math.round(Number(body.precision)) : null;
  return { lat, lng, precision };
}
const texto = (v, max = 200) => (v == null ? '' : String(v).trim().slice(0, max));
const entero = (v) => { const n = Number(v); return Number.isInteger(n) ? n : 0; };
const inactivo = (v) => v === false || v === 0 || v === '0';

// ---------- ajustes que el administrador cambia desde el panel ----------
// alejamiento: 'avisar' (para el piloto: se avisa, pero el turno sigue) o 'cerrar' (si no vuelve a tiempo, se da por terminado).
const AJUSTES = { alejamiento: 'avisar' };
const cierraAlejado = () => AJUSTES.alejamiento === 'cerrar';
const cfgPublica = () => ({ ...CFG, cierraAlejado: cierraAlejado() });

async function leerAjustes() {
  try { for (const f of await q('SELECT clave, valor FROM ajustes')) if (f.clave in AJUSTES) AJUSTES[f.clave] = f.valor; }
  catch (e) { console.error('Ajustes:', e.message); }
}

async function guardarAjustes({ body }) {
  if (!['avisar', 'cerrar'].includes(body.alejamiento)) throw mal('Opción inválida.');
  if (body.alejamiento === 'cerrar' && !cierraAlejado()) {
    // A quien ya estaba afuera, los minutos para volver se le cuentan desde ahora y se le avisa.
    const ahora = Date.now();
    const afuera = await q('UPDATE alejamientos SET avisado = ? WHERE hasta IS NULL AND avisado IS NOT NULL RETURNING agente_id', [ahora]);
    for (const a of afuera) push.enviarAUsuario(a.agente_id, { titulo: 'Volvé a tu puesto', cuerpo: `Tenés hasta las ${horaLocal(ahora + CFG.margenAlejado * MIN)}. Si no volvés, se da por terminado tu turno.`, tag: 'turno', url: '/agente.html' }).catch(() => {});
  }
  await q('INSERT INTO ajustes (clave, valor) VALUES (?, ?) ON CONFLICT (clave) DO UPDATE SET valor = EXCLUDED.valor', ['alejamiento', body.alejamiento]);
  AJUSTES.alejamiento = body.alejamiento;
  return { ...AJUSTES };
}

// ---------- turnos ----------
const SQL_TURNOS = `
  SELECT a.id, a.agente_id, a.puesto_id, a.hora_inicio, a.hora_fin, a.fecha AS fecha_puntual, a.dias, a.notas,
         u.nombre AS agente, u.legajo, u.telefono,
         p.nombre AS puesto, p.direccion, p.lat, p.lng, p.radio, p.tipo
  FROM asignaciones a
  JOIN usuarios u ON u.id = a.agente_id
  JOIN puestos p ON p.id = a.puesto_id
  WHERE a.activo = 1 AND u.activo = 1 AND p.activo = 1
    AND (a.fecha = ? OR (a.fecha IS NULL AND position(? in a.dias) > 0))`;

const FICHAJES = ['entrada', 'confirmacion', 'salida'];
const EN_CURSO = ['en_puesto', 'confirmacion_vencida'];
const DEMORA = 3 * MIN; // si un registro llega más tarde que esto, se considera hecho sin conexión
const limiteAlejado = (a) => a.avisado + CFG.margenAlejado * MIN;

// Arma el turno tal como estaba en el momento "ahora" (lo que pasó después no se tiene en cuenta).
function armarTurno(row, fecha, ahora, todosFichajes, todosAlejamientos = []) {
  const inicio = new Date(`${fecha}T${row.hora_inicio}:00`).getTime();
  let fin = new Date(`${fecha}T${row.hora_fin}:00`).getTime();
  if (fin <= inicio) fin += DIA; // turno que cruza la medianoche

  const fichajes = todosFichajes.filter((f) => f.ts <= ahora);
  const alejamientos = todosAlejamientos.filter((a) => a.avisado && a.avisado <= ahora);
  const validos = fichajes.filter((f) => f.dentro);
  const entrada = validos.find((f) => f.tipo === 'entrada');
  const salida = fichajes.find((f) => f.tipo === 'salida');
  const cierre = fichajes.findLast((f) => f.tipo === 'cierre');
  const reapertura = fichajes.findLast((f) => f.tipo === 'reapertura');
  const confirmaciones = validos.filter((f) => f.tipo === 'confirmacion').map((f) => f.ts);
  const fallidos = fichajes.filter((f) => !f.dentro && (f.tipo === 'entrada' || f.tipo === 'confirmacion'));
  const abierto = alejamientos.find((a) => !a.hasta);

  const hechos = { inicio, fin, entrada: entrada?.ts ?? null, confirmaciones, salida: salida?.ts ?? null, cierre: cierre?.ts ?? null, reapertura: reapertura?.ts ?? null };
  const r = Reglas.estadoTurno(hechos, ahora, CFG);
  let control = null;
  try { control = entrada?.control ? JSON.parse(entrada.control) : null; } catch {}

  return {
    asignacion_id: row.id, fecha, ...hechos, ...r,
    hora_inicio: row.hora_inicio, hora_fin: row.hora_fin, notas: row.notas,
    fijo: !row.fecha_puntual,
    agente: { id: row.agente_id, nombre: row.agente, legajo: row.legajo, telefono: row.telefono },
    puesto: { id: row.puesto_id, nombre: row.puesto, direccion: row.direccion, lat: row.lat, lng: row.lng, radio: row.radio, tipo: row.tipo },
    notaReapertura: reapertura?.nota || null,
    alejado: abierto && EN_CURSO.includes(r.estado) ? { id: abierto.id, desde: abierto.desde, avisado: abierto.avisado, limite: cierraAlejado() ? limiteAlejado(abierto) : null, distancia: abierto.distancia } : null,
    alejamientos: alejamientos.map((a) => ({ desde: a.desde, hasta: a.hasta, resultado: a.resultado, distancia: a.distancia })),
    control,
    sinConexion: fichajes.filter((f) => f.recibido && f.recibido - f.ts > DEMORA).map((f) => ({ tipo: f.tipo, ts: f.ts, recibido: f.recibido })),
    intentosFuera: fallidos.length,
    intentos: fallidos.map((f) => ({ tipo: f.tipo, ts: f.ts, distancia: f.distancia })),
  };
}

// Todo lo necesario para armar los turnos de un día (de todos los agentes o de uno).
async function leerDia(fecha, agenteId) {
  const dia = String(diaSemana(fecha)), uno = agenteId ? ' AND agente_id = ?' : '', par = agenteId ? [fecha, agenteId] : [fecha];
  const [filas, fichajes, alejamientos] = await Promise.all([
    q(SQL_TURNOS + (agenteId ? ' AND a.agente_id = ?' : ''), agenteId ? [fecha, dia, agenteId] : [fecha, dia]),
    q(`SELECT * FROM fichajes WHERE fecha = ?${uno} ORDER BY ts`, par),
    q(`SELECT * FROM alejamientos WHERE fecha = ?${uno} ORDER BY desde`, par),
  ]);
  return { fecha, filas, fichajes, alejamientos };
}

function armarDia({ fecha, filas, fichajes, alejamientos }, ahora) {
  const f = Map.groupBy(fichajes, (x) => x.asignacion_id), a = Map.groupBy(alejamientos, (x) => x.asignacion_id);
  return filas.map((r) => armarTurno(r, fecha, ahora, f.get(r.id) || [], a.get(r.id) || []));
}
const turnosDeFecha = async (fecha, ahora, agenteId) => armarDia(await leerDia(fecha, agenteId), ahora);

// Turnos de hoy + los de ayer que cruzan la medianoche y siguen abiertos.
async function turnosVigentes(ahora, agenteId) {
  const hoy = fechaLocal(ahora), ayer = fechaLocal(ahora - DIA);
  const [deAyer, deHoy] = await Promise.all([turnosDeFecha(ayer, ahora, agenteId), turnosDeFecha(hoy, ahora, agenteId)]);
  const medianoche = new Date(`${hoy}T00:00:00`).getTime();
  return [...deAyer.filter((t) => t.fin > medianoche && t.fin > ahora - 2 * 60 * MIN), ...deHoy].sort((a, b) => a.inicio - b.inicio);
}

// Última posición de cada agente en las últimas 24 h.
async function ultimasPosiciones(ahora) {
  const filas = await q(`SELECT DISTINCT ON (agente_id) agente_id, lat, lng, "precision", ts
    FROM posiciones WHERE ts > ? ORDER BY agente_id, ts DESC`, [ahora - DIA]);
  return new Map(filas.map((p) => [p.agente_id, p]));
}

function conPosicion(t, ahora, posiciones) {
  const p = posiciones.get(t.agente.id);
  if (!p) return { ...t, pos: null, fuera: false };
  const dist = distancia(p.lat, p.lng, t.puesto.lat, t.puesto.lng);
  const vigente = ahora - p.ts <= CFG.posVigente * MIN;
  const activo = EN_CURSO.includes(t.estado);
  return { ...t, pos: { lat: p.lat, lng: p.lng, precision: p.precision, ts: p.ts, dist, vigente }, fuera: activo && vigente && Reglas.lecturaPerimetro(dist, p.precision, t.puesto.radio, CFG) === 'fuera' };
}

// Guarda varias posiciones juntas. Si una ya estaba (reenvío por mala señal) no la repite.
async function guardarPosiciones(agenteId, lista) {
  if (!lista.length) return;
  await q(`INSERT INTO posiciones (agente_id, ts, lat, lng, "precision")
    SELECT DISTINCT ON (x.ts) ?::int, x.ts, x.lat, x.lng, x.pre FROM unnest(?::float8[], ?::float8[], ?::float8[], ?::float8[]) AS x(ts, lat, lng, pre)
    WHERE NOT EXISTS (SELECT 1 FROM posiciones p WHERE p.agente_id = ?::int AND p.ts = x.ts)`,
    [agenteId, lista.map((p) => p.ts), lista.map((p) => p.lat), lista.map((p) => p.lng), lista.map((p) => p.precision), agenteId]);
}

// ---------- sesiones ----------
// La contraseña la verifica Supabase Auth. Acá se controla que esa cuenta esté autorizada.
const intentos = new Map(); // email -> { n, hasta }

// Emails que se autorizan solos como administrador en su primer ingreso (para arrancar el sistema).
const ADMINS_INICIALES = (process.env.ADMIN_EMAIL || '').toLowerCase().split(',').map((e) => e.trim()).filter(Boolean);

async function login({ body, res, req }) {
  const email = texto(body.email, 120).toLowerCase();
  const password = String(body.password || '');
  if (!auth.esEmail(email) || !password) throw mal('Ingresá tu email y tu contraseña.');
  const reg = intentos.get(email);
  if (reg && reg.hasta > Date.now()) throw new HttpError(429, 'Demasiados intentos. Probá de nuevo en unos minutos.');

  let cuenta;
  try { cuenta = await auth.ingresar(email, password); } catch (e) {
    if (e.status === 401) {
      const n = (reg?.n || 0) + 1;
      intentos.set(email, { n, hasta: n >= 5 ? Date.now() + 5 * MIN : 0 });
    }
    throw e;
  }
  intentos.delete(email);

  let u = await q1('SELECT * FROM usuarios WHERE auth_id = ?', [cuenta.id]);
  if (!u && ADMINS_INICIALES.includes(email)) {
    u = await q1("INSERT INTO usuarios (legajo, nombre, rol, auth_id, email) VALUES (?, 'Administrador', 'admin', ?, ?) RETURNING *",
      ['ADM-' + cuenta.id.slice(0, 8), cuenta.id, email]);
  }
  if (!u) throw new HttpError(403, 'Tu cuenta existe, pero todavía no fue autorizada para usar el sistema. Pedile a un administrador que te habilite.');
  if (!u.activo) throw new HttpError(403, 'Tu usuario está desactivado. Consultá con un administrador.');

  const token = crypto.randomBytes(32).toString('hex');
  const dias = 30;
  await q('INSERT INTO sesiones (token, usuario_id, vence) VALUES (?, ?, ?)', [token, u.id, Date.now() + dias * DIA]);
  const seguro = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `sid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${dias * 86400}${seguro}`);
  return { id: u.id, nombre: u.nombre, rol: u.rol };
}

async function usuarioDe(req) {
  const m = /(?:^|;\s*)sid=([a-f0-9]{64})/.exec(req.headers.cookie || '');
  if (!m) return null;
  return q1(`SELECT u.id, u.legajo, u.nombre, u.rol, s.token FROM sesiones s
    JOIN usuarios u ON u.id = s.usuario_id WHERE s.token = ? AND s.vence > ? AND u.activo = 1`, [m[1], Date.now()]);
}

// ---------- agenda del agente ----------
// Sus turnos de hoy y los próximos días, y lo que hizo en los últimos días.
const DIAS_AGENDA = 14, DIAS_HISTORIAL = 30;
async function agendaAgente({ yo }) {
  const ahora = Date.now(), hoy = fechaLocal(ahora);
  const mediodia = new Date(`${hoy}T12:00:00`).getTime();
  const desde = fechaLocal(mediodia - DIAS_HISTORIAL * DIA), hasta = fechaLocal(mediodia + DIAS_AGENDA * DIA);
  const [asignaciones, fichajes] = await Promise.all([
    q(`SELECT a.id, a.agente_id, a.puesto_id, a.hora_inicio, a.hora_fin, a.fecha AS fecha_puntual, a.dias, a.notas, a.activo, a.creado,
         u.nombre AS agente, u.legajo, u.telefono,
         p.nombre AS puesto, p.direccion, p.lat, p.lng, p.radio, p.tipo, p.activo AS puesto_activo
       FROM asignaciones a JOIN usuarios u ON u.id = a.agente_id JOIN puestos p ON p.id = a.puesto_id
       WHERE a.agente_id = ? AND (a.fecha IS NULL OR (a.fecha >= ? AND a.fecha <= ?))`, [yo.id, desde, hasta]),
    q('SELECT * FROM fichajes WHERE agente_id = ? AND fecha >= ? ORDER BY ts', [yo.id, desde]),
  ]);
  const proximos = [], anteriores = [];
  for (let i = -DIAS_HISTORIAL; i <= DIAS_AGENDA; i++) {
    const fecha = fechaLocal(mediodia + i * DIA), dia = String(diaSemana(fecha));
    for (const a of asignaciones) {
      if (!(a.fecha_puntual === fecha || (!a.fecha_puntual && (a.dias || '').includes(dia)))) continue;
      const suyos = fichajes.filter((f) => f.asignacion_id === a.id && f.fecha === fecha);
      const t = armarTurno(a, fecha, ahora, suyos);
      // Un turno sin fichajes solo cuenta si la asignación sigue vigente y ya existía cuando empezaba.
      const vigente = a.activo && a.puesto_activo && (i >= 0 || (a.creado || Infinity) <= t.inicio);
      if (!suyos.length && !vigente) continue;
      (i >= 0 ? proximos : anteriores).push({
        fecha, hora_inicio: t.hora_inicio, hora_fin: t.hora_fin, inicio: t.inicio, estado: t.estado, fijo: t.fijo, notas: t.notas,
        puesto: { nombre: t.puesto.nombre, direccion: t.puesto.direccion, lat: t.puesto.lat, lng: t.puesto.lng },
        entrada: t.entrada, salida: t.salida, confirmaciones: t.confirmaciones.length,
      });
    }
  }
  proximos.sort((a, b) => a.inicio - b.inicio);
  anteriores.sort((a, b) => b.inicio - a.inicio);
  return { hoy, diasAgenda: DIAS_AGENDA, diasHistorial: DIAS_HISTORIAL, proximos, anteriores };
}

// ---------- notificaciones push ----------
const horaLocal = (ms) => new Date(ms).toTimeString().slice(0, 5);

async function avisarMandos(aviso) {
  if (!push.configurado) return 0;
  return push.enviarA(await q(`SELECT s.* FROM suscripciones s JOIN usuarios u ON u.id = s.usuario_id
    WHERE u.activo = 1 AND u.rol IN ('admin', 'supervisor')`), aviso);
}

// Qué hay que avisar por un turno en este momento: [clave única, aviso al agente, aviso a quienes supervisan].
function avisosDeTurno(t, ahora) {
  const base = `${t.asignacion_id}|${t.fecha}`, quien = t.agente.nombre, lugar = t.puesto.nombre;
  if (t.alejado && !t.alejado.limite) { // solo se avisa: un recordatorio si sigue afuera
    const pasaron = Math.floor((ahora - t.alejado.avisado) / MIN);
    return pasaron >= CFG.margenAlejado ? [`alejado|${t.alejado.id}|sigue`, { titulo: 'Seguís lejos de tu puesto', cuerpo: `Volvé a ${lugar}. Hace ${pasaron} minutos que te alejaste.` },
      { titulo: `${quien}: sigue fuera del puesto`, cuerpo: `${lugar}. Se alejó hace ${pasaron} minutos y todavía no volvió.` }] : null;
  }
  if (t.alejado) {
    const faltan = Math.ceil((t.alejado.limite - ahora) / MIN);
    return faltan > 0 && faltan <= CFG.margenAlejado / 2
      ? [`alejado|${t.alejado.id}`, { titulo: `Te ${faltan === 1 ? 'queda 1 minuto' : `quedan ${faltan} minutos`} para volver`, cuerpo: `Volvé a ${lugar} antes de las ${horaLocal(t.alejado.limite)} o se da por terminado tu turno.` }, null] : null;
  }
  if (t.estado === 'por_iniciar') return [`${base}|inicio`, { titulo: `Tu turno empieza a las ${horaLocal(t.inicio)}`, cuerpo: `${lugar}. Ya podés fichar la entrada.` }, null];
  if (t.estado === 'ausente') return [`${base}|ausente`, { titulo: 'Todavía no fichaste la entrada', cuerpo: `Tu turno en ${lugar} empezó a las ${horaLocal(t.inicio)}.` },
    { titulo: `${quien}: ausente`, cuerpo: `${lugar}. Debía ingresar a las ${horaLocal(t.inicio)}.` }];
  if (t.estado === 'confirmacion_vencida') return [`${base}|vencida|${t.proxima}`, { titulo: 'Se venció la confirmación de presencia', cuerpo: `Confirmá ahora desde ${lugar}.` },
    { titulo: `${quien}: sin confirmar`, cuerpo: `${lugar}. Debía confirmar a las ${horaLocal(t.proxima)}.${t.control?.datos === false ? ' Avisó al empezar que no tiene datos: puede llegar más tarde.' : ''}` }];
  if (t.estado === 'sin_salida') return [`${base}|salida`, { titulo: 'Falta fichar la salida', cuerpo: `Tu turno en ${lugar} terminó a las ${horaLocal(t.fin)}.` },
    { titulo: `${quien}: sin fichar salida`, cuerpo: `${lugar}. El turno terminó a las ${horaLocal(t.fin)}.` }];
  if (t.puedeConfirmar) return [`${base}|confirmar|${t.proxima}`, { titulo: `Confirmá que estás en ${lugar}`, cuerpo: `Tenés hasta las ${horaLocal(t.proxima + CFG.gracia * MIN)}. Hacelo desde el puesto.` }, null];
  return null;
}

// Corre cada medio minuto en el servidor publicado. Cada aviso se manda una sola vez (tabla avisos_push).
let revisando = false;
async function revisarAvisos() {
  if (revisando) return;
  revisando = true;
  try {
    const subs = await q('SELECT s.*, u.rol FROM suscripciones s JOIN usuarios u ON u.id = s.usuario_id WHERE u.activo = 1');
    if (!subs.length) return;
    const ahora = Date.now();
    const mandos = subs.filter((s) => s.rol !== 'agente');
    for (const t of await turnosVigentes(ahora)) {
      const a = avisosDeTurno(t, ahora);
      if (!a) continue;
      const [clave, alAgente, alMando] = a;
      const suyos = subs.filter((s) => s.usuario_id === t.agente.id);
      if (!suyos.length && !(alMando && mandos.length)) continue;
      const nuevo = await q('INSERT INTO avisos_push (clave, ts) VALUES (?, ?) ON CONFLICT (clave) DO NOTHING RETURNING clave', [clave, ahora]);
      if (!nuevo.length) continue; // ya se había avisado
      await push.enviarA(suyos, { ...alAgente, tag: 'turno', url: '/agente.html' });
      if (alMando) await push.enviarA(mandos, { ...alMando, tag: clave, url: '/panel.html' });
    }
  } catch (e) { console.error('Avisos push:', e.message || e.code || String(e)); } finally { revisando = false; }
}

async function suscribirPush({ body, yo }) {
  if (!push.configurado) throw new HttpError(503, 'Las notificaciones no están configuradas en el servidor.');
  if (!await push.suscribir(yo.id, body)) throw mal('No se pudo registrar este dispositivo.');
  return { ok: true };
}

async function probarPush({ yo }) {
  if (!push.configurado) throw new HttpError(503, 'Las notificaciones no están configuradas en el servidor.');
  const n = await push.enviarAUsuario(yo.id, { titulo: 'Aviso de prueba', cuerpo: 'Así te van a llegar los avisos de Tránsito SMT.', tag: 'prueba', url: yo.rol === 'agente' ? '/agente.html' : '/panel.html' });
  if (!n) throw mal('No hay ningún dispositivo con avisos activados para tu usuario.');
  return { enviados: n };
}

// ---------- agente: fichajes y posiciones ----------
// Los turnos de un agente, leídos una sola vez aunque haya que procesar muchos registros juntos.
function contextoAgente(agenteId) {
  const dias = new Map();
  const dia = (fecha) => { if (!dias.has(fecha)) dias.set(fecha, leerDia(fecha, agenteId)); return dias.get(fecha); };
  return {
    dia,
    olvidar: () => dias.clear(), // después de escribir, para volver a leer
    turno: async (asignacionId, fecha, ts) => armarDia(await dia(fecha), ts).find((t) => t.asignacion_id === asignacionId),
    enCurso: async (ts) => [...armarDia(await dia(fechaLocal(ts - DIA)), ts), ...armarDia(await dia(fechaLocal(ts)), ts)]
      .filter((t) => EN_CURSO.includes(t.estado) && ts <= t.fin),
  };
}

// Sigue si el agente está dentro del perímetro de su puesto. p: { lat, lng, precision }, ts: cuándo estuvo ahí.
async function seguirPerimetro(ctx, t, p, ts) {
  const suyos = (await ctx.dia(t.fecha)).alejamientos.filter((x) => x.asignacion_id === t.asignacion_id);
  const a = suyos.find((x) => !x.hasta);
  if (a?.avisado && cierraAlejado() && ts > limiteAlejado(a)) { await cerrarPorAlejarse(t, a); ctx.olvidar(); return; }

  const dist = distancia(p.lat, p.lng, t.puesto.lat, t.puesto.lng);
  const lectura = Reglas.lecturaPerimetro(dist, p.precision, t.puesto.radio, CFG);
  if (!lectura || (a && ts <= a.ultimo)) return;

  const pasado = !a && suyos.find((x) => x.hasta && x.desde <= ts && ts <= x.hasta);
  if (pasado) {
    // Llegó tarde una posición que muestra que había vuelto a tiempo (estaba sin señal): se reabre el turno.
    if (lectura === 'dentro' && pasado.resultado === 'cerrado' && ts >= pasado.avisado) { await reabrirPorVolver(t, pasado, ts); ctx.olvidar(); }
    return;
  }
  if (lectura === 'dentro') {
    if (!a) return;
    await q('UPDATE alejamientos SET hasta = ?, resultado = ? WHERE id = ? AND hasta IS NULL', [ts, a.avisado ? 'volvio' : 'descartado', a.id]);
    ctx.olvidar();
    return;
  }
  if (!a) {
    await q('INSERT INTO alejamientos (asignacion_id, fecha, agente_id, desde, ultimo, distancia, lat, lng) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [t.asignacion_id, t.fecha, t.agente.id, ts, ts, dist, p.lat, p.lng]);
    ctx.olvidar();
    return;
  }
  // Una lectura suelta no alcanza: se avisa recién cuando otra, un rato después, confirma que sigue afuera.
  const desde = !a.avisado && ts - a.ultimo > 5 * MIN ? ts : a.desde;
  const avisar = !a.avisado && ts - desde >= CFG.confirmarAlejado * 1000;
  const fila = await q1('UPDATE alejamientos SET desde = ?, ultimo = ?, avisado = ?, distancia = GREATEST(distancia, ?), lat = ?, lng = ? WHERE id = ? AND hasta IS NULL RETURNING *',
    [desde, ts, avisar ? ts : a.avisado, dist, p.lat, p.lng, a.id]);
  if (!fila) { ctx.olvidar(); return; }
  Object.assign(a, fila);
  if (avisar && limiteAlejado(a) > Date.now()) avisarAlejado(t, a, dist);
}

const enMetros = (m) => (m >= 1000 ? `${(m / 1000).toFixed(1).replace('.', ',')} km` : `${m} m`);
function avisarAlejado(t, a, dist) {
  const tope = horaLocal(limiteAlejado(a)), cierra = cierraAlejado();
  Promise.all([
    push.enviarAUsuario(t.agente.id, { titulo: 'Te alejaste de tu puesto', cuerpo: `Estás a ${enMetros(dist)} de ${t.puesto.nombre}. ${cierra ? `Volvé antes de las ${tope} o se da por terminado tu turno.` : 'Volvé a tu puesto.'}`, tag: 'turno', url: '/agente.html' }),
    avisarMandos({ titulo: `${t.agente.nombre}: se alejó del puesto`, cuerpo: `Está a ${enMetros(dist)} de ${t.puesto.nombre}.${cierra ? ` Si no vuelve antes de las ${tope}, el turno se cierra.` : ''}`, tag: `alejado|${a.id}`, url: '/panel.html' }),
  ]).catch((e) => console.error('Aviso de alejamiento:', e.message));
}

// No volvió a tiempo: el turno queda terminado en el momento en que se cumplió el plazo.
async function cerrarPorAlejarse(t, a) {
  const limite = limiteAlejado(a);
  if (limite >= t.fin) { // el horario terminó antes que el plazo
    await q("UPDATE alejamientos SET hasta = ?, resultado = 'fin_turno' WHERE id = ? AND hasta IS NULL", [t.fin, a.id]);
    return;
  }
  const hecho = await q1(`WITH c AS (UPDATE alejamientos SET hasta = ?, resultado = 'cerrado' WHERE id = ? AND hasta IS NULL RETURNING *)
    INSERT INTO fichajes (asignacion_id, fecha, agente_id, tipo, ts, lat, lng, distancia, dentro, nota)
    SELECT asignacion_id, fecha, agente_id, 'cierre', hasta, lat, lng, distancia, 0, ?::text FROM c RETURNING id`,
    [limite, a.id, `Más de ${CFG.margenAlejado} minutos fuera del perímetro del puesto`]);
  if (!hecho) return; // ya lo había cerrado otro proceso
  Promise.all([
    push.enviarAUsuario(t.agente.id, { titulo: 'Tu turno se dio por terminado', cuerpo: `Estuviste más de ${CFG.margenAlejado} minutos lejos de ${t.puesto.nombre}. Si fue un error, hablá con tu supervisor.`, tag: 'turno', url: '/agente.html' }),
    avisarMandos({ titulo: `${t.agente.nombre}: turno cerrado por alejarse`, cuerpo: `${t.puesto.nombre}. No volvió antes de las ${horaLocal(limite)}. Se puede reabrir desde el panel.`, tag: `alejado|${a.id}`, url: '/panel.html' }),
  ]).catch((e) => console.error('Aviso de cierre:', e.message));
}

async function reabrirPorVolver(t, a, ts) {
  await q("INSERT INTO fichajes (asignacion_id, fecha, agente_id, tipo, ts, dentro, nota) VALUES (?, ?, ?, 'reapertura', ?, 1, ?)",
    [t.asignacion_id, t.fecha, t.agente.id, a.hasta + 1, `Reabierto por el sistema: había vuelto a las ${horaLocal(ts)}, sin conexión`]);
  await q("UPDATE alejamientos SET hasta = ?, resultado = 'volvio' WHERE id = ?", [ts, a.id]);
  avisarMandos({ titulo: `${t.agente.nombre}: turno reabierto`, cuerpo: `Había vuelto a ${t.puesto.nombre} a las ${horaLocal(ts)}, pero estaba sin conexión.`, tag: `alejado|${a.id}`, url: '/panel.html' }).catch(() => {});
}

// Corre cada medio minuto: cierra los turnos de quienes no volvieron aunque ya no manden su posición.
async function revisarPerimetros() {
  const ahora = Date.now();
  if (!cierraAlejado()) {
    // Solo se avisa: el alejamiento queda abierto hasta que vuelva o hasta que termine el turno.
    for (const a of await q('SELECT * FROM alejamientos WHERE hasta IS NULL AND ultimo < ?', [ahora - 30 * MIN])) {
      const t = (await turnosDeFecha(a.fecha, ahora, a.agente_id)).find((x) => x.asignacion_id === a.asignacion_id);
      if (!a.avisado) await q("UPDATE alejamientos SET hasta = ultimo, resultado = 'descartado' WHERE id = ? AND hasta IS NULL", [a.id]);
      else if (!t || !EN_CURSO.includes(t.estado) || ahora > t.fin) {
        await q("UPDATE alejamientos SET hasta = ?, resultado = 'fin_turno' WHERE id = ? AND hasta IS NULL", [t ? Math.max(a.ultimo, Math.min(t.salida || t.fin, ahora)) : a.ultimo, a.id]);
      }
    }
    return;
  }
  for (const a of await q('SELECT * FROM alejamientos WHERE hasta IS NULL AND (avisado < ? OR ultimo < ?)', [ahora - CFG.margenAlejado * MIN, ahora - 30 * MIN])) {
    const t = (await turnosDeFecha(a.fecha, a.avisado ? limiteAlejado(a) : a.ultimo, a.agente_id)).find((x) => x.asignacion_id === a.asignacion_id);
    if (a.avisado && t && EN_CURSO.includes(t.estado)) await cerrarPorAlejarse(t, a);
    else await q('UPDATE alejamientos SET hasta = ultimo, resultado = ? WHERE id = ? AND hasta IS NULL', [a.avisado ? 'fin_turno' : 'descartado', a.id]);
  }
}

// Quien supervisa puede volver a abrir un turno que el sistema cerró.
async function reabrirTurno({ body, yo }) {
  if (!esFecha(body.fecha)) throw mal('Fecha inválida.');
  const ahora = Date.now();
  const t = (await turnosDeFecha(body.fecha, ahora)).find((x) => x.asignacion_id === entero(body.asignacion_id));
  if (!t) throw new HttpError(404, 'Turno inexistente.');
  if (t.estado !== 'cerrado_auto') throw mal('Ese turno no está cerrado por alejarse.');
  if (ahora > t.fin) throw mal('El horario de ese turno ya terminó.');
  await q("INSERT INTO fichajes (asignacion_id, fecha, agente_id, tipo, ts, dentro, nota) VALUES (?, ?, ?, 'reapertura', ?, 1, ?)",
    [t.asignacion_id, t.fecha, t.agente.id, ahora, `Reabierto por ${yo.nombre}`]);
  push.enviarAUsuario(t.agente.id, { titulo: 'Tu turno se volvió a abrir', cuerpo: `Seguís de turno en ${t.puesto.nombre} hasta las ${horaLocal(t.fin)}.`, tag: 'turno', url: '/agente.html' }).catch(() => {});
  return { ok: true };
}

// Respuestas del checklist que hace el agente antes de empezar.
function leerControl(c) {
  if (!c || typeof c !== 'object') return null;
  const nivel = c.nivel == null ? NaN : Number(c.nivel);
  return JSON.stringify({ datos: !!c.datos, bateria: !!c.bateria, avisos: !!c.avisos, nivel: Number.isFinite(nivel) ? Math.min(100, Math.max(0, Math.round(nivel))) : null });
}

// Registra un fichaje que ocurrió en el momento ts (puede haber llegado después, si no había señal).
async function registrarFichaje(ctx, yo, datos, ts, { uid = null, recibido = null } = {}) {
  const { tipo } = datos;
  if (!FICHAJES.includes(tipo)) throw mal('Tipo de fichaje inválido.');
  if (!esFecha(datos.fecha)) throw mal('Fecha inválida.');
  const p = coord(datos);
  if (uid && await q1('SELECT 1 AS x FROM fichajes WHERE uid = ?', [uid])) return { ok: true, repetido: true };

  const t = await ctx.turno(entero(datos.asignacion_id), datos.fecha, ts);
  if (!t) throw new HttpError(404, 'No tenés ese turno asignado.');
  const e = t.estado;
  if (e === 'cerrado_auto') throw mal('El turno se dio por terminado porque te alejaste del puesto. Hablá con tu supervisor.');
  if (tipo === 'entrada') {
    if (e === 'programado') throw mal(`Todavía no podés fichar. Se habilita ${CFG.anticipo} minutos antes del inicio.`);
    if (e === 'no_se_presento') throw mal('El turno ya terminó.');
    if (e !== 'por_iniciar' && e !== 'ausente') throw mal('Ya fichaste la entrada de este turno.');
  } else if (tipo === 'confirmacion') {
    if (!EN_CURSO.includes(e)) throw mal('No hay un turno en curso para confirmar.');
    if (!t.puedeConfirmar) throw mal('Todavía no corresponde confirmar presencia.');
  } else if (!EN_CURSO.includes(e) && e !== 'sin_salida') {
    throw mal('No hay un turno en curso para fichar la salida.');
  }

  const dist = distancia(p.lat, p.lng, t.puesto.lat, t.puesto.lng);
  const dentro = Reglas.dentroParaFichar(dist, p.precision, t.puesto.radio, CFG) ? 1 : 0;
  await q(`INSERT INTO fichajes (asignacion_id, fecha, agente_id, tipo, ts, lat, lng, "precision", distancia, dentro, uid, recibido, control)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (uid) DO NOTHING`,
    [t.asignacion_id, t.fecha, yo.id, tipo, ts, p.lat, p.lng, p.precision, dist, dentro, uid, recibido, tipo === 'entrada' ? leerControl(datos.control) : null]);
  if (tipo === 'salida') {
    await q("UPDATE alejamientos SET hasta = ?, resultado = CASE WHEN avisado IS NULL THEN 'descartado' ELSE 'fin_turno' END WHERE asignacion_id = ? AND fecha = ? AND hasta IS NULL",
      [ts, t.asignacion_id, t.fecha]);
  }
  ctx.olvidar();
  if (tipo === 'confirmacion' && ts <= t.fin) await seguirPerimetro(ctx, t, p, ts);

  if (!dentro && tipo !== 'salida') {
    throw new HttpError(422, `Estás a ${enMetros(dist)} de ${t.puesto.nombre}. Tenés que estar a menos de ${t.puesto.radio} m para fichar.`, { distancia: dist });
  }
  return { ok: true, distancia: dist, dentro: !!dentro };
}

async function registrarPosicion(ctx, p, ts) {
  for (const t of await ctx.enCurso(ts)) await seguirPerimetro(ctx, t, p, ts);
}

// Hora declarada por el celular para algo que pasó sin señal. Nunca en el futuro ni de hace más de 36 horas.
function momento(ts, recibido) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) throw mal('Falta la hora del registro.');
  if (n < recibido - 36 * 60 * MIN) throw mal('El registro es demasiado viejo: avisale a tu supervisor.');
  return Math.min(Math.round(n), recibido);
}

// Recibe en orden lo que la app fue guardando: fichajes, posiciones e incidentes.
// Los rechazos se informan uno por uno. Si falla la base, la app reintenta todo y no se duplica nada.
async function sincronizar({ body, yo }) {
  if (entero(body.usuario) !== yo.id) throw new HttpError(409, 'Estos registros son de otra persona.');
  const items = (Array.isArray(body.items) ? body.items : []).slice(0, 200);
  const recibido = Date.now(), ctx = contextoAgente(yo.id), resultados = [], posiciones = [];
  for (const it of items) {
    const r = { uid: String(it?.uid || '').slice(0, 60), tipo: String(it?.tipo || '').slice(0, 20) };
    resultados.push(r);
    try {
      if (!/^[\w-]{8,60}$/.test(r.uid)) throw mal('Registro inválido.');
      const ts = momento(it.ts, recibido), datos = it.datos && typeof it.datos === 'object' ? it.datos : {};
      r.ts = ts;
      if (r.tipo === 'posicion') {
        const p = coord(datos);
        posiciones.push({ ts, ...p });
        await registrarPosicion(ctx, p, ts);
      } else if (r.tipo === 'fichaje') {
        r.fichaje = datos.tipo;
        posiciones.push({ ts, ...coord(datos) });
        await registrarFichaje(ctx, yo, datos, ts, { uid: r.uid, recibido });
      } else if (r.tipo === 'incidente') {
        r.id = (await registrarIncidente(yo, datos, ts, { uid: r.uid, recibido })).id;
      } else if (r.tipo === 'mensaje') {
        r.id = (await registrarMensaje(yo, datos, ts, { uid: r.uid, recibido })).id;
      } else throw mal('Registro inválido.');
      r.ok = true;
    } catch (e) {
      if (!e.status || e.status >= 500) throw e;
      r.ok = false; r.error = e.message;
    }
  }
  await guardarPosiciones(yo.id, posiciones);
  return { resultados, ...await turnosAgente(yo) };
}

// Turnos de hoy y, si se piden, también los de los próximos dos días (la app los guarda para cuando no haya señal).
async function turnosAgente(yo, conProximos) {
  const ahora = Date.now();
  const [turnos, ...despues] = await Promise.all([turnosVigentes(ahora, yo.id), ...(conProximos ? [1, 2].map((n) => turnosDeFecha(fechaLocal(ahora + n * DIA), ahora, yo.id)) : [])]);
  return { ahora, turnos, cierraAlejado: cierraAlejado(), ...(conProximos ? { despues: despues.flat() } : {}) };
}

// Los usan las apps que quedaron abiertas con una versión anterior.
async function fichar({ body, yo }) {
  const ahora = Date.now(), p = coord(body);
  await guardarPosiciones(yo.id, [{ ts: ahora, ...p }]);
  return registrarFichaje(contextoAgente(yo.id), yo, body, ahora);
}
async function guardarPosicion({ body, yo }) {
  const ahora = Date.now(), p = coord(body);
  await guardarPosiciones(yo.id, [{ ts: ahora, ...p }]);
  await registrarPosicion(contextoAgente(yo.id), p, ahora);
  return { ok: true };
}

// Por dónde anduvo un agente en el día (para verlo en el mapa).
async function recorrido({ params, query }) {
  const fecha = esFecha(query.fecha) ? query.fecha : fechaLocal(Date.now());
  const desde = new Date(`${fecha}T00:00:00`).getTime();
  const puntos = await q(`SELECT ts, lat, lng FROM posiciones WHERE agente_id = ? AND ts >= ? AND ts < ? AND COALESCE("precision", 0) <= ? ORDER BY ts`,
    [params.id, desde, desde + DIA, CFG.precisionMaxima]);
  return { fecha, puntos: puntos.map((p) => [p.ts, p.lat, p.lng]) };
}

// ---------- incidentes ----------
async function registrarIncidente(yo, datos, ts, { uid = null, recibido = null } = {}) {
  if (!TIPOS_INCIDENTE.includes(datos.tipo)) throw mal('Elegí el tipo de incidente.');
  if (uid) { const ya = await q1('SELECT id FROM incidentes WHERE uid = ?', [uid]); if (ya) return ya; }
  const p = datos.lat != null && datos.lng != null ? coord(datos) : { lat: null, lng: null, precision: null };
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(datos.foto || '');
  const foto = m ? await guardarFoto(Buffer.from(m[1], 'base64')) : null;
  const r = await q1(`INSERT INTO incidentes (agente_id, ts, tipo, descripcion, lat, lng, "precision", foto, uid, recibido) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (uid) DO NOTHING RETURNING id`, [yo.id, ts, datos.tipo, texto(datos.descripcion, 1000), p.lat, p.lng, p.precision, foto, uid, recibido]);
  if (!r) return q1('SELECT id FROM incidentes WHERE uid = ?', [uid]);
  const [{ cerca }] = await conCercania([p]);
  const donde = cerca ? ` ${cerca.dist < 60 ? 'En' : `A ${enMetros(cerca.dist)} de`} ${cerca.nombre}.` : p.lat == null ? ' Llegó sin ubicación.' : '';
  const tarde = recibido && recibido - ts > DEMORA ? ` Pasó a las ${horaLocal(ts)} (no tenía conexión).` : '';
  avisarMandos({ titulo: `Nuevo incidente: ${datos.tipo}`, cuerpo: `Reportó ${yo.nombre}.${donde}${tarde} Tocá para verlo en el mapa.`, tag: `inc-${r.id}`, url: `/panel.html#incidente-${r.id}` }).catch(() => {});
  return { id: r.id };
}
const crearIncidente = ({ body, yo }) => registrarIncidente(yo, body, Date.now());

// A cada incidente con ubicación le agrega el puesto más cercano, para ubicarse rápido.
async function conCercania(incidentes) {
  if (!incidentes.some((i) => i.lat != null)) return incidentes.map((i) => ({ ...i, cerca: null }));
  const puestos = await q('SELECT id, nombre, lat, lng FROM puestos WHERE activo = 1');
  return incidentes.map((i) => {
    let cerca = null;
    if (i.lat != null) for (const p of puestos) {
      const dist = distancia(i.lat, i.lng, p.lat, p.lng);
      if (dist <= 2000 && (!cerca || dist < cerca.dist)) cerca = { id: p.id, nombre: p.nombre, dist };
    }
    return { ...i, cerca };
  });
}

const SQL_INCIDENTES = `SELECT i.*, u.nombre AS agente, u.legajo, u.telefono, a.nombre AS atendio
  FROM incidentes i JOIN usuarios u ON u.id = i.agente_id LEFT JOIN usuarios a ON a.id = i.atendido_por`;
const incidentesPendientes = async () => conCercania(await q(SQL_INCIDENTES + " WHERE i.estado != 'resuelto' ORDER BY i.ts DESC"));

async function listarIncidentes({ query, yo }) {
  if (yo.rol === 'agente') return q(SQL_INCIDENTES + ' WHERE i.agente_id = ? ORDER BY i.ts DESC LIMIT 20', [yo.id]);
  if (query.estado === 'pendientes') return incidentesPendientes();
  return conCercania(await q(SQL_INCIDENTES + ' ORDER BY i.ts DESC LIMIT 300'));
}

async function verIncidente({ params }) {
  const [i] = await conCercania(await q(SQL_INCIDENTES + ' WHERE i.id = ?', [params.id]));
  if (!i) throw new HttpError(404, 'Incidente inexistente.');
  return i;
}

async function actualizarIncidente({ body, yo, params }) {
  if (!['abierto', 'en_curso', 'resuelto'].includes(body.estado)) throw mal('Estado inválido.');
  const r = await q1('UPDATE incidentes SET estado = ?, nota = ?, atendido_por = ?, ts_cierre = ? WHERE id = ? RETURNING id',
    [body.estado, texto(body.nota, 1000), yo.id, body.estado === 'resuelto' ? Date.now() : null, params.id]);
  if (!r) throw new HttpError(404, 'Incidente inexistente.');
  return { ok: true };
}

// ---------- mensajes de los agentes: problemas con la app, el turno o el puesto ----------
// [cómo lo lee el agente, cómo lo lee quien supervisa]
const TIPOS_MENSAJE = {
  app: ['No me anda la app o el GPS', 'no le anda la app o el GPS'],
  datos: ['Me quedé sin datos o sin batería', 'se quedó sin datos o sin batería'],
  retiro: ['No puedo llegar o me tengo que retirar', 'no puede llegar o se tiene que retirar'],
  puesto: ['El puesto está mal (lugar u horario)', 'avisa que el puesto está mal'],
  sugerencia: ['Sugerencia o comentario sobre la app', 'sugerencia sobre la app'],
};
const MENSAJE_URGENTE = ['app', 'datos', 'retiro']; // si es por un turno que no terminó, se avisa al momento
const MENSAJE_CON_TEXTO = ['puesto', 'sugerencia']; // sin una explicación no se entienden
const MENSAJE_CON_EQUIPO = ['app', 'datos'];        // se agregan datos del celular para entender el problema
const MENSAJE_SIN_TURNO = ['sugerencia'];          // no tiene que ver con el turno de ese momento
const TIPOS_MENSAJE_APP = Object.entries(TIPOS_MENSAJE).map(([id, [paraAgente, paraMando]]) => ({
  id, yo: paraAgente, el: paraMando, urgente: MENSAJE_URGENTE.includes(id), conTexto: MENSAJE_CON_TEXTO.includes(id), conEquipo: MENSAJE_CON_EQUIPO.includes(id), conTurno: !MENSAJE_SIN_TURNO.includes(id),
}));

// Datos del celular que manda la app junto con un problema técnico: solo textos cortos y números.
function leerEquipo(e) {
  if (!e || typeof e !== 'object') return null;
  const txt = (v) => (v == null ? null : texto(v, 40) || null);
  const nivel = e.bateria == null ? NaN : Number(e.bateria);
  return JSON.stringify({
    celular: txt(e.celular), navegador: txt(e.navegador), senal: txt(e.senal), avisos: txt(e.avisos), gps: txt(e.gps),
    bateria: Number.isFinite(nivel) ? Math.min(100, Math.max(0, Math.round(nivel))) : null,
    cargando: e.cargando == null ? null : !!e.cargando, instalada: !!e.instalada,
  });
}

async function registrarMensaje(yo, datos, ts, { uid = null, recibido = null } = {}) {
  const tipo = String(datos.tipo || '');
  if (!TIPOS_MENSAJE[tipo]) throw mal('Elegí qué te pasa.');
  const txt = texto(datos.texto, 1000);
  if (MENSAJE_CON_TEXTO.includes(tipo) && !txt) throw mal('Contanos qué pasa.');
  if (uid) { const ya = await q1('SELECT id FROM mensajes WHERE uid = ?', [uid]); if (ya) return ya; }
  // El celular dice por qué turno escribe: se acepta solo si es un turno de quien escribe.
  const asig = MENSAJE_SIN_TURNO.includes(tipo) ? 0 : entero(datos.asignacion_id);
  const t = asig && esFecha(datos.fecha) ? (await turnosDeFecha(datos.fecha, ts, yo.id)).find((x) => x.asignacion_id === asig) : null;
  const r = await q1(`INSERT INTO mensajes (uid, agente_id, asignacion_id, fecha, ts, recibido, tipo, texto, equipo) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (uid) DO NOTHING RETURNING id`,
    [uid, yo.id, t?.asignacion_id ?? null, t?.fecha ?? fechaLocal(ts), ts, recibido, tipo, txt || null, MENSAJE_CON_EQUIPO.includes(tipo) ? leerEquipo(datos.equipo) : null]);
  if (!r) return q1('SELECT id FROM mensajes WHERE uid = ?', [uid]);
  if (t && MENSAJE_URGENTE.includes(tipo) && Date.now() <= t.fin) {
    const tarde = recibido && recibido - ts > DEMORA ? ` Lo mandó a las ${horaLocal(ts)}, sin conexión.` : '';
    avisarMandos({ titulo: `${yo.nombre}: ${TIPOS_MENSAJE[tipo][1]}`, cuerpo: `${t.puesto.nombre}, de ${t.hora_inicio} a ${t.hora_fin}.${txt ? ` «${txt.slice(0, 140)}»` : ''}${tarde} Tocá para responder.`, tag: `msj-${r.id}`, url: `/panel.html#mensaje-${r.id}` }).catch(() => {});
  }
  return { id: r.id };
}

const misMensajes = ({ yo }) => q(`SELECT m.id, m.tipo, m.texto, m.ts, m.estado, m.respuesta, m.respondido, r.nombre AS respondio
  FROM mensajes m LEFT JOIN usuarios r ON r.id = m.respondido_por WHERE m.agente_id = ? ORDER BY m.ts DESC LIMIT 10`, [yo.id]);

async function listarMensajes({ query }) {
  const filas = await q(`SELECT m.*, u.nombre AS agente, u.legajo, u.telefono, r.nombre AS respondio, p.nombre AS puesto, a.hora_inicio, a.hora_fin
    FROM mensajes m JOIN usuarios u ON u.id = m.agente_id LEFT JOIN usuarios r ON r.id = m.respondido_por
    LEFT JOIN asignaciones a ON a.id = m.asignacion_id LEFT JOIN puestos p ON p.id = a.puesto_id
    ${query.estado === 'todos' ? '' : "WHERE m.estado = 'pendiente'"} ORDER BY m.ts DESC LIMIT 300`);
  return filas.map((m) => { let equipo = null; try { equipo = m.equipo ? JSON.parse(m.equipo) : null; } catch {} return { ...m, equipo }; });
}

// Responder y/o marcar como resuelto. La respuesta le llega al agente como aviso.
async function responderMensaje({ body, yo, params }) {
  const m = await q1('SELECT * FROM mensajes WHERE id = ?', [params.id]);
  if (!m) throw new HttpError(404, 'Mensaje inexistente.');
  const respuesta = texto(body.respuesta, 1000);
  const resuelto = body.resuelto == null ? m.estado === 'resuelto' : !inactivo(body.resuelto);
  if (!respuesta && resuelto === (m.estado === 'resuelto')) throw mal('Escribí la respuesta.');
  const ahora = Date.now();
  await q('UPDATE mensajes SET estado = ?, resuelto = ?, respuesta = ?, respondido_por = ?, respondido = ? WHERE id = ?',
    [resuelto ? 'resuelto' : 'pendiente', resuelto ? m.resuelto || ahora : null, respuesta || m.respuesta, respuesta ? yo.id : m.respondido_por, respuesta ? ahora : m.respondido, m.id]);
  if (respuesta) push.enviarAUsuario(m.agente_id, { titulo: `Te respondió ${yo.nombre}`, cuerpo: respuesta.slice(0, 180), tag: `msj-${m.id}`, url: '/agente.html#mensajes' }).catch(() => {});
  return { ok: true };
}

// ---------- panel ----------
async function estadoPanel({ query }) {
  const ahora = Date.now();
  const hoy = fechaLocal(ahora);
  const fecha = esFecha(query.fecha) ? query.fecha : hoy;
  const [base, posiciones, listaPuestos, incidentes, mensajesDia, [{ n: mensajesPendientes }]] = await Promise.all([
    fecha === hoy ? turnosVigentes(ahora) : turnosDeFecha(fecha, ahora),
    ultimasPosiciones(ahora),
    q('SELECT * FROM puestos WHERE activo = 1 ORDER BY nombre'),
    incidentesPendientes(),
    q('SELECT id, asignacion_id, fecha, tipo, texto, ts, estado, respuesta FROM mensajes WHERE fecha IN (?, ?) AND asignacion_id IS NOT NULL ORDER BY ts',
      [fecha, fechaLocal(new Date(`${fecha}T12:00:00`).getTime() - DIA)]),
    q("SELECT count(*)::int AS n FROM mensajes WHERE estado = 'pendiente'"),
  ]);
  const turnos = base.sort((a, b) => a.inicio - b.inicio).map((t) => ({
    ...conPosicion(t, ahora, posiciones),
    mensajes: mensajesDia.filter((m) => m.asignacion_id === t.asignacion_id && m.fecha === t.fecha).map((m) => ({ ...m, etiqueta: TIPOS_MENSAJE[m.tipo]?.[1] || m.tipo })),
  }));

  const puestos = listaPuestos.map((p) => {
    const enHorario = turnos.filter((t) => t.puesto.id === p.id && t.inicio <= ahora && ahora <= t.fin && t.estado !== 'finalizado');
    const presentes = enHorario.filter((t) => t.estado === 'en_puesto' && !t.fuera).length;
    return { ...p, requeridos: enHorario.length, presentes };
  });
  return { ahora, fecha, esHoy: fecha === hoy, turnos, puestos, incidentes, mensajesPendientes, ajustes: { ...AJUSTES } };
}

function historial({ query }) {
  const fecha = esFecha(query.fecha) ? query.fecha : fechaLocal(Date.now());
  return q(`SELECT f.id, f.tipo, f.ts, f.distancia, f.dentro, f."precision", f.nota, f.recibido, u.nombre AS agente, u.legajo, p.nombre AS puesto
    FROM fichajes f JOIN usuarios u ON u.id = f.agente_id
    JOIN asignaciones a ON a.id = f.asignacion_id JOIN puestos p ON p.id = a.puesto_id
    WHERE f.fecha = ? ORDER BY f.ts DESC`, [fecha]);
}

// ---------- asistente con IA ----------
const usoAsistente = new Map(); // usuario -> momentos de sus últimas consultas
const MAX_CONSULTAS_HORA = 40;

function contarConsulta(yo) {
  const hace1h = Date.now() - 60 * MIN;
  const usos = (usoAsistente.get(yo.id) || []).filter((t) => t > hace1h);
  if (usos.length >= MAX_CONSULTAS_HORA) throw new HttpError(429, 'Llegaste al límite de consultas por hora a la IA.');
  usoAsistente.set(yo.id, [...usos, Date.now()]);
}

async function consultarAsistente({ body, yo }) {
  const mensajes = (Array.isArray(body.mensajes) ? body.mensajes : []).slice(-12)
    .map((m) => ({ role: m.rol === 'asistente' ? 'assistant' : 'user', content: texto(m.texto, 2000) }))
    .filter((m) => m.content);
  if (!mensajes.length || mensajes.at(-1).role !== 'user') throw mal('Escribí una pregunta.');
  contarConsulta(yo);
  return { texto: await asistente.responder(mensajes, await estadoPanel({ query: {} }), cfgPublica()) };
}

// ---------- ABM puestos ----------
function datosPuesto(body) {
  const nombre = texto(body.nombre, 80);
  if (!nombre) throw mal('Falta el nombre del puesto.');
  if (body.lat == null || body.lng == null || body.lat === '' || body.lng === '') throw mal('Marcá la ubicación del puesto en el mapa.');
  const { lat, lng } = coord(body);
  const radio = Math.round(Number(body.radio));
  if (!(radio >= 20 && radio <= 1000)) throw mal('El radio debe estar entre 20 y 1000 metros.');
  const tipo = body.tipo === 'variable' ? 'variable' : 'fijo';
  return [nombre, texto(body.direccion, 150), lat, lng, radio, tipo];
}
const listarPuestos = () => q('SELECT * FROM puestos ORDER BY activo DESC, nombre');
async function crearPuesto({ body }) {
  const r = await q1('INSERT INTO puestos (nombre, direccion, lat, lng, radio, tipo) VALUES (?, ?, ?, ?, ?, ?) RETURNING id', datosPuesto(body));
  return { id: r.id };
}
async function editarPuesto({ body, params }) {
  const r = await q1('UPDATE puestos SET nombre = ?, direccion = ?, lat = ?, lng = ?, radio = ?, tipo = ?, activo = ? WHERE id = ? RETURNING id',
    [...datosPuesto(body), inactivo(body.activo) ? 0 : 1, params.id]);
  if (!r) throw new HttpError(404, 'Puesto inexistente.');
  return { ok: true };
}

// ---------- usuarios (solo el administrador los crea, autoriza y edita) ----------
const listarUsuarios = () => q(`SELECT id, legajo, nombre, telefono, rol, activo, email, (auth_id IS NOT NULL) AS con_cuenta
  FROM usuarios ORDER BY activo DESC, rol, nombre`);

// Cuentas que existen en Supabase Auth pero todavía no fueron autorizadas en el sistema.
async function cuentasPendientes() {
  const [cuentas, vinculadas] = await Promise.all([auth.listarCuentas(), q('SELECT auth_id FROM usuarios WHERE auth_id IS NOT NULL')]);
  const ya = new Set(vinculadas.map((v) => v.auth_id));
  return cuentas.filter((c) => !ya.has(c.id)).sort((a, b) => (b.creado || 0) - (a.creado || 0));
}

const ROLES = ['admin', 'supervisor', 'agente'];
const claveValida = (c) => String(c || '').length >= 8;

// Contraseña inicial fácil de dictar: sin letras ni números que se confundan (l/1, o/0).
function generarClave() {
  const letras = 'abcdefghjkmnpqrstuvwxyz', numeros = '23456789';
  const de = (abc, n) => Array.from({ length: n }, () => abc[crypto.randomInt(abc.length)]).join('');
  return `${de(letras, 4)}-${de(numeros, 4)}-${de(letras, 3)}`;
}

// Si no se carga legajo se arma uno a partir del email (se puede corregir después).
async function legajoLibre(pedido, email) {
  const legajo = texto(pedido, 40);
  if (legajo) {
    if (await q1('SELECT 1 AS x FROM usuarios WHERE lower(legajo) = lower(?)', [legajo])) throw mal(`Ya existe un usuario con el legajo ${legajo}.`);
    return legajo;
  }
  const base = (String(email).split('@')[0].replace(/[^a-z0-9]/gi, '').toUpperCase() || 'USUARIO').slice(0, 30);
  for (let i = 0; i < 50; i++) {
    const candidato = i ? `${base}-${i + 1}` : base;
    if (!await q1('SELECT 1 AS x FROM usuarios WHERE lower(legajo) = lower(?)', [candidato])) return candidato;
  }
  throw mal('Cargá un legajo para esta persona.');
}

// Devuelve { id, email, clave }. "clave" viene solo si la contraseña la generó el sistema:
// se muestra una única vez a quien administra para que se la pase a la persona.
async function altaUsuario(body) {
  const nombre = texto(body.nombre, 80);
  if (!nombre) throw mal('Falta el nombre.');
  if (!ROLES.includes(body.rol)) throw mal('Elegí un rol.');

  if (body.auth_id) {
    // Autorizar una cuenta que ya existe en Supabase Auth.
    const cuenta = (await cuentasPendientes()).find((c) => c.id === body.auth_id);
    if (!cuenta) throw mal('Esa cuenta ya fue autorizada o no existe más en Supabase Auth.');
    const legajo = await legajoLibre(body.legajo, cuenta.email);
    if (!cuenta.confirmado) await auth.actualizarCuenta(cuenta.id, { email_confirm: true });
    const r = await q1('INSERT INTO usuarios (legajo, nombre, telefono, rol, auth_id, email) VALUES (?, ?, ?, ?, ?, ?) RETURNING id',
      [legajo, nombre, texto(body.telefono, 40), body.rol, cuenta.id, cuenta.email]);
    return { id: r.id, email: cuenta.email };
  }

  const email = texto(body.email, 120).toLowerCase();
  if (!auth.esEmail(email)) throw mal('Ingresá un email válido.');
  if (body.password && !claveValida(body.password)) throw mal('La contraseña inicial debe tener al menos 8 caracteres.');
  const legajo = await legajoLibre(body.legajo, email);
  const clave = body.password ? null : generarClave();
  const cuenta = await auth.crearCuenta(email, clave || String(body.password));
  const r = await q1('INSERT INTO usuarios (legajo, nombre, telefono, rol, auth_id, email) VALUES (?, ?, ?, ?, ?, ?) RETURNING id',
    [legajo, nombre, texto(body.telefono, 40), body.rol, cuenta.id, cuenta.email]);
  return { id: r.id, email: cuenta.email, ...(clave ? { clave } : {}) };
}

const crearUsuario = ({ body }) => altaUsuario(body);

// Alta de varias personas juntas (por ejemplo, pegadas desde una planilla). Cada una se informa por separado.
async function crearUsuarios({ body }) {
  const personas = Array.isArray(body.personas) ? body.personas : [];
  if (!personas.length) throw mal('No hay personas para cargar.');
  if (personas.length > 60) throw mal('Cargá hasta 60 personas por vez.');
  const rol = ROLES.includes(body.rol) ? body.rol : 'agente';
  const resultados = [];
  for (const p of personas) {
    const dato = { nombre: texto(p?.nombre, 80), email: texto(p?.email, 120).toLowerCase(), telefono: texto(p?.telefono, 40) };
    try {
      const r = await altaUsuario({ nombre: dato.nombre, email: dato.email, legajo: p?.legajo, telefono: dato.telefono, rol });
      resultados.push({ ...dato, ok: true, clave: r.clave });
    } catch (e) {
      resultados.push({ ...dato, ok: false, error: e.status && e.status < 500 ? e.message : 'No se pudo crear la cuenta.' });
    }
  }
  return { resultados };
}

// Cada persona puede cambiar su propia contraseña sabiendo la actual.
async function cambiarMiClave({ body, yo }) {
  const u = await q1('SELECT auth_id, email FROM usuarios WHERE id = ?', [yo.id]);
  if (!u?.auth_id) throw mal('Tu usuario no tiene cuenta de ingreso.');
  if (!claveValida(body.nueva)) throw mal('La contraseña nueva debe tener al menos 8 caracteres.');
  if (body.nueva === body.actual) throw mal('La contraseña nueva tiene que ser distinta de la actual.');
  try { await auth.ingresar(u.email, String(body.actual || '')); } catch (e) {
    if (e.status === 401) throw mal('La contraseña actual no es correcta.');
    throw e;
  }
  await auth.actualizarCuenta(u.auth_id, { password: String(body.nueva) });
  await q('DELETE FROM sesiones WHERE usuario_id = ? AND token != ?', [yo.id, yo.token]);
  return { ok: true };
}

async function editarUsuario({ body, yo, params }) {
  const u = await q1('SELECT * FROM usuarios WHERE id = ?', [params.id]);
  if (!u) throw new HttpError(404, 'Usuario inexistente.');
  if (!ROLES.includes(body.rol)) throw mal('Rol inválido.');
  const nombre = texto(body.nombre, 80), legajo = texto(body.legajo, 40) || u.legajo;
  if (!nombre) throw mal('Falta el nombre.');
  const activo = inactivo(body.activo) ? 0 : 1;
  if (u.id === yo.id && (!activo || body.rol !== u.rol)) throw mal('No podés desactivarte ni cambiar tu propio rol.');
  if (await q1('SELECT 1 AS x FROM usuarios WHERE lower(legajo) = lower(?) AND id != ?', [legajo, u.id])) throw mal('Ya existe otro usuario con ese legajo.');
  const clave = body.regenerar ? generarClave() : null; // contraseña nueva generada por el sistema
  if (clave || body.password) {
    if (!u.auth_id) throw mal('Este usuario no tiene cuenta de ingreso: no se le puede poner contraseña.');
    if (!clave && !claveValida(body.password)) throw mal('La contraseña debe tener al menos 8 caracteres.');
    await auth.actualizarCuenta(u.auth_id, { password: clave || String(body.password) });
    await q('DELETE FROM sesiones WHERE usuario_id = ? AND token != ?', [u.id, yo.token]);
  }
  await q('UPDATE usuarios SET nombre = ?, legajo = ?, telefono = ?, rol = ?, activo = ? WHERE id = ?', [nombre, legajo, texto(body.telefono, 40), body.rol, activo, u.id]);
  if (!activo) await q('DELETE FROM sesiones WHERE usuario_id = ?', [u.id]);
  return { ok: true, email: u.email, ...(clave ? { clave } : {}) };
}

// ---------- ABM asignaciones ----------
async function datosAsignacion(body) {
  const [agente, puesto] = await Promise.all([
    q1("SELECT id FROM usuarios WHERE id = ? AND rol = 'agente'", [entero(body.agente_id)]),
    q1('SELECT id FROM puestos WHERE id = ?', [entero(body.puesto_id)]),
  ]);
  if (!agente) throw mal('Elegí un agente.');
  if (!puesto) throw mal('Elegí un puesto.');
  if (!esHora(body.hora_inicio) || !esHora(body.hora_fin)) throw mal('Completá el horario de inicio y fin.');
  if (body.hora_inicio === body.hora_fin) throw mal('El inicio y el fin no pueden ser iguales.');
  let fecha = null, dias = null;
  if (body.fecha) {
    if (!esFecha(body.fecha)) throw mal('Fecha inválida.');
    fecha = body.fecha;
  } else {
    dias = [...new Set(String(body.dias || '').replace(/[^0-6]/g, ''))].sort().join('');
    if (!dias) throw mal('Elegí los días de la semana (turno fijo) o una fecha puntual.');
  }
  return [agente.id, puesto.id, body.hora_inicio, body.hora_fin, fecha, dias, texto(body.notas, 300)];
}
// Con ?semana=AAAA-MM-DD (un lunes) devuelve los turnos fijos y los puntuales de esos 7 días.
function listarAsignaciones({ query }) {
  const desde = esFecha(query.semana) ? query.semana : fechaLocal(Date.now() - DIA);
  const hasta = esFecha(query.semana) ? fechaLocal(new Date(`${desde}T12:00:00`).getTime() + 6 * DIA) : '9999-12-31';
  return q(`SELECT a.*, u.nombre AS agente, u.legajo, p.nombre AS puesto
    FROM asignaciones a JOIN usuarios u ON u.id = a.agente_id JOIN puestos p ON p.id = a.puesto_id
    WHERE a.activo = 1 AND (a.fecha IS NULL OR (a.fecha >= ? AND a.fecha <= ?))
    ORDER BY (a.fecha IS NOT NULL), a.fecha, a.hora_inicio, p.nombre`, [desde, hasta]);
}

// Copia los turnos puntuales de una semana a otra (los fijos ya se repiten solos).
async function copiarSemana({ body }) {
  if (!esFecha(body.desde) || !esFecha(body.hacia) || body.desde === body.hacia) throw mal('Semanas inválidas.');
  const ms = (f) => new Date(`${f}T12:00:00`).getTime();
  const salto = ms(body.hacia) - ms(body.desde);
  const rango = (f) => [f, fechaLocal(ms(f) + 6 * DIA)];
  const sql = 'SELECT * FROM asignaciones WHERE activo = 1 AND fecha >= ? AND fecha <= ?';
  const [origen, destino] = await Promise.all([q(sql, rango(body.desde)), q(sql, rango(body.hacia))]);
  const clave = (a, fecha) => [a.agente_id, a.puesto_id, a.hora_inicio, a.hora_fin, fecha].join('|');
  const ya = new Set(destino.map((a) => clave(a, a.fecha)));
  let copiadas = 0;
  for (const a of origen) {
    const fecha = fechaLocal(ms(a.fecha) + salto);
    if (ya.has(clave(a, fecha))) continue;
    await q('INSERT INTO asignaciones (agente_id, puesto_id, hora_inicio, hora_fin, fecha, dias, notas) VALUES (?, ?, ?, ?, ?, NULL, ?)',
      [a.agente_id, a.puesto_id, a.hora_inicio, a.hora_fin, fecha, a.notas]);
    copiadas++;
  }
  return { copiadas, encontradas: origen.length };
}

async function crearAsignacion({ body }) {
  const r = await q1('INSERT INTO asignaciones (agente_id, puesto_id, hora_inicio, hora_fin, fecha, dias, notas) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id',
    await datosAsignacion(body));
  return { id: r.id };
}
async function editarAsignacion({ body, params }) {
  const r = await q1('UPDATE asignaciones SET agente_id = ?, puesto_id = ?, hora_inicio = ?, hora_fin = ?, fecha = ?, dias = ?, notas = ? WHERE id = ? AND activo = 1 RETURNING id',
    [...await datosAsignacion(body), params.id]);
  if (!r) throw new HttpError(404, 'Asignación inexistente.');
  return { ok: true };
}
async function borrarAsignacion({ params }) {
  await q('UPDATE asignaciones SET activo = 0 WHERE id = ?', [params.id]);
  return { ok: true };
}

// ---------- sugerencias de turnos con IA ----------
const semanaDe = (v) => sugerencias.lunesDe(esFecha(v) ? v : fechaLocal(Date.now()));
const verSugerencias = ({ query }) => sugerencias.ver(semanaDe(query.semana));

async function pedirSugerencias({ body, yo }) {
  const semana = semanaDe(body.semana);
  if (!asistente.configurado) throw new HttpError(503, 'La IA todavía no está configurada en el servidor.');
  if (fechaLocal(new Date(`${semana}T12:00:00`).getTime() + 6 * DIA) < fechaLocal(Date.now())) throw mal('Esa semana ya pasó.');
  contarConsulta(yo);
  sugerencias.pedir(semana);
  return sugerencias.ver(semana);
}

// Aceptar crea los turnos con lo que quien supervisa haya dejado elegido. Descartar también sirve: la IA lo tiene en cuenta.
async function decidirSugerencia({ body, yo, params }) {
  const fila = await q1("SELECT * FROM sugerencias WHERE id = ? AND estado = 'pendiente'", [params.id]);
  if (!fila) throw new HttpError(404, 'Esa sugerencia ya no está pendiente.');
  const datos = JSON.parse(fila.datos);
  if (body.accion === 'puesto') { // se creó el puesto que faltaba
    const p = await q1('SELECT id, nombre, lat, lng FROM puestos WHERE id = ? AND activo = 1', [entero(body.puesto_id)]);
    if (!p) throw mal('Puesto inexistente.');
    await q('UPDATE sugerencias SET datos = ? WHERE id = ?', [JSON.stringify({ ...datos, puesto_id: p.id, nombre: p.nombre, lat: p.lat, lng: p.lng }), fila.id]);
    return { ok: true };
  }
  if (body.accion === 'descartar') {
    await q("UPDATE sugerencias SET estado = 'descartada', decidido_por = ? WHERE id = ?", [yo.id, fila.id]);
    return { ok: true };
  }
  if (body.accion !== 'aceptar') throw mal('Acción inválida.');
  const hoy = fechaLocal(Date.now()), fechas = datos.fechas.filter((f) => f >= hoy);
  if (!fechas.length) throw mal('Los días de esta sugerencia ya pasaron.');
  if (!datos.puesto_id) throw mal('Primero hay que crear el puesto.');
  const turnos = [];
  for (const fecha of fechas) turnos.push(await datosAsignacion({ agente_id: body.agente_id, puesto_id: datos.puesto_id, hora_inicio: body.hora_inicio || datos.hora_inicio, hora_fin: body.hora_fin || datos.hora_fin, fecha, notas: '' }));
  // Se marca primero: si dos personas aceptan a la vez, los turnos se crean una sola vez.
  if (!await q1("UPDATE sugerencias SET estado = 'aceptada', decidido_por = ? WHERE id = ? AND estado = 'pendiente' RETURNING id", [yo.id, fila.id])) throw new HttpError(404, 'Esa sugerencia ya no está pendiente.');
  for (const t of turnos) await q('INSERT INTO asignaciones (agente_id, puesto_id, hora_inicio, hora_fin, fecha, dias, notas) VALUES (?, ?, ?, ?, ?, ?, ?)', t);
  return { ok: true, creados: turnos.length };
}

// Lugares y horarios a reforzar: lo que la Dirección sabe y los datos todavía no muestran.
function datosRefuerzo(body) {
  const nombre = texto(body.nombre, 100), dias = [...new Set(String(body.dias || '').replace(/[^0-6]/g, ''))].sort().join('');
  if (!nombre) throw mal('Falta el nombre del lugar.');
  if (!dias) throw mal('Elegí al menos un día.');
  if (!esHora(body.hora_inicio) || !esHora(body.hora_fin) || body.hora_inicio === body.hora_fin) throw mal('Completá el horario de inicio y fin.');
  const desde = esFecha(body.desde) ? body.desde : null, hasta = esFecha(body.hasta) ? body.hasta : null;
  if (desde && hasta && hasta < desde) throw mal('La fecha final es anterior a la inicial.');
  const p = body.lat != null && body.lat !== '' && body.lng !== '' ? coord(body) : { lat: null, lng: null };
  return [nombre, sugerencias.MOTIVOS[body.motivo] ? body.motivo : 'otro', p.lat, p.lng, desde, hasta, dias, body.hora_inicio, body.hora_fin, texto(body.nota, 300)];
}
const crearRefuerzo = async ({ body }) => q1('INSERT INTO refuerzos (nombre, motivo, lat, lng, desde, hasta, dias, hora_inicio, hora_fin, nota) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id', datosRefuerzo(body));
async function editarRefuerzo({ body, params }) {
  const r = await q1('UPDATE refuerzos SET nombre = ?, motivo = ?, lat = ?, lng = ?, desde = ?, hasta = ?, dias = ?, hora_inicio = ?, hora_fin = ?, nota = ? WHERE id = ? AND activo = 1 RETURNING id', [...datosRefuerzo(body), params.id]);
  if (!r) throw new HttpError(404, 'Ese lugar ya no existe.');
  return { ok: true };
}
async function borrarRefuerzo({ params }) {
  await q('UPDATE refuerzos SET activo = 0 WHERE id = ?', [params.id]);
  return { ok: true };
}

// ---------- rutas ----------
const TAREAS_AUTOMATICAS = process.env.AVISOS_PUSH === '1'; // solo el servidor publicado
const AVISOS_AUTOMATICOS = push.configurado && TAREAS_AUTOMATICAS;
const TODOS = ['admin', 'supervisor', 'agente'];
const MANDO = ['admin', 'supervisor'];
const rutas = [
  ['POST', '/api/login', null, login],
  ['POST', '/api/logout', TODOS, async ({ yo, res }) => {
    await q('DELETE FROM sesiones WHERE token = ?', [yo.token]);
    res.setHeader('Set-Cookie', 'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
    return { ok: true };
  }],
  ['GET', '/api/yo', TODOS, ({ yo }) => ({ id: yo.id, nombre: yo.nombre, legajo: yo.legajo, rol: yo.rol, tiposIncidente: TIPOS_INCIDENTE, tiposMensaje: TIPOS_MENSAJE_APP, cfg: cfgPublica(), asistente: asistente.configurado, push: push.publica })],
  ['POST', '/api/push/suscribir', TODOS, suscribirPush],
  ['POST', '/api/push/baja', TODOS, async ({ body, yo }) => { await push.darDeBaja(yo.id, body.endpoint); return { ok: true }; }],
  ['POST', '/api/push/prueba', TODOS, probarPush],

  ['GET', '/api/agente/turnos', ['agente'], ({ yo, query }) => turnosAgente(yo, query.proximos === '1')],
  ['POST', '/api/agente/sincronizar', ['agente'], sincronizar],
  ['GET', '/api/agente/agenda', ['agente'], agendaAgente],
  ['POST', '/api/agente/fichar', ['agente'], fichar],
  ['POST', '/api/agente/posicion', ['agente'], guardarPosicion],
  ['GET', '/api/agente/mensajes', ['agente'], misMensajes],
  ['GET', '/api/mensajes', MANDO, listarMensajes],
  ['PUT', '/api/mensajes/:id', MANDO, responderMensaje],
  ['PUT', '/api/ajustes', ['admin'], guardarAjustes],

  ['GET', '/api/incidentes', TODOS, listarIncidentes],
  ['POST', '/api/incidentes', TODOS, crearIncidente],
  ['GET', '/api/incidentes/:id', MANDO, verIncidente],
  ['PUT', '/api/incidentes/:id', MANDO, actualizarIncidente],
  ['POST', '/api/turnos/reabrir', MANDO, reabrirTurno],
  ['GET', '/api/agentes/:id/recorrido', MANDO, recorrido],

  ['GET', '/api/panel/estado', MANDO, estadoPanel],
  ['GET', '/api/fichajes', MANDO, historial],
  ['POST', '/api/asistente', MANDO, consultarAsistente],
  ['GET', '/api/puestos', MANDO, listarPuestos],
  ['POST', '/api/puestos', MANDO, crearPuesto],
  ['PUT', '/api/puestos/:id', MANDO, editarPuesto],
  ['GET', '/api/usuarios', MANDO, listarUsuarios],
  ['GET', '/api/usuarios/pendientes', ['admin'], cuentasPendientes],
  ['POST', '/api/usuarios', ['admin'], crearUsuario],
  ['POST', '/api/usuarios/lote', ['admin'], crearUsuarios],
  ['POST', '/api/yo/clave', TODOS, cambiarMiClave],
  ['PUT', '/api/usuarios/:id', ['admin'], editarUsuario],
  ['GET', '/api/asignaciones', MANDO, listarAsignaciones],
  ['POST', '/api/asignaciones', MANDO, crearAsignacion],
  ['POST', '/api/asignaciones/copiar-semana', MANDO, copiarSemana],
  ['PUT', '/api/asignaciones/:id', MANDO, editarAsignacion],
  ['DELETE', '/api/asignaciones/:id', MANDO, borrarAsignacion],
  ['GET', '/api/sugerencias', MANDO, verSugerencias],
  ['POST', '/api/sugerencias', MANDO, pedirSugerencias],
  ['PUT', '/api/sugerencias/:id', MANDO, decidirSugerencia],
  ['POST', '/api/refuerzos', MANDO, crearRefuerzo],
  ['PUT', '/api/refuerzos/:id', MANDO, editarRefuerzo],
  ['DELETE', '/api/refuerzos/:id', MANDO, borrarRefuerzo],
].map(([metodo, ruta, roles, fn]) => ({
  metodo, roles, fn,
  re: new RegExp('^' + ruta.replace(/:(\w+)/g, '(?<$1>\\d{1,9})') + '$'),
}));

function leerCuerpo(req) {
  return new Promise((ok, error) => {
    let tam = 0; const partes = [];
    req.on('data', (c) => {
      tam += c.length;
      if (tam > 8e6) { error(new HttpError(413, 'El envío es demasiado grande.')); req.destroy(); } else partes.push(c);
    });
    req.on('end', () => {
      if (!partes.length) return ok({});
      try { const o = JSON.parse(Buffer.concat(partes).toString('utf8')); ok(o && typeof o === 'object' ? o : {}); }
      catch { error(mal('JSON inválido.')); }
    });
    req.on('error', error);
  });
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webmanifest': 'application/manifest+json' };
const PUBLICO = path.join(__dirname, 'public');
const noEncontrado = (res) => res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('No encontrado');

// Los archivos se comprimen una vez y se sirven con ETag: si el celular ya los tiene, no se vuelven a descargar.
const archivos = new Map();
const COMPRIMIBLE = new Set(['.html', '.js', '.css', '.json', '.svg', '.webmanifest']);
const aceptaGzip = (req) => /\bgzip\b/.test(req.headers['accept-encoding'] || '');
function servirArchivo(req, res, base, relativo) {
  const archivo = path.normalize(path.join(base, relativo));
  if (!archivo.startsWith(base + path.sep) || !fs.existsSync(archivo)) return noEncontrado(res);
  const st = fs.statSync(archivo), ext = path.extname(archivo);
  if (!st.isFile()) return noEncontrado(res);
  let a = archivos.get(archivo);
  if (!a || a.mtime !== st.mtimeMs) {
    const datos = fs.readFileSync(archivo);
    a = { mtime: st.mtimeMs, datos, gz: COMPRIMIBLE.has(ext) ? zlib.gzipSync(datos, { level: 9 }) : null, etag: `"${crypto.createHash('sha1').update(datos).digest('hex').slice(0, 20)}"` };
    archivos.set(archivo, a);
  }
  const cab = { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache', ETag: a.etag, Vary: 'Accept-Encoding' };
  if ((req.headers['if-none-match'] || '').includes(a.etag)) return res.writeHead(304, cab).end();
  if (a.gz && aceptaGzip(req)) return res.writeHead(200, { ...cab, 'Content-Encoding': 'gzip' }).end(a.gz);
  res.writeHead(200, cab).end(a.datos);
}

function responderJson(req, res, out) {
  const cuerpo = Buffer.from(JSON.stringify(out));
  const gz = cuerpo.length > 1000 && aceptaGzip(req);
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...(gz ? { 'Content-Encoding': 'gzip' } : {}) }).end(gz ? zlib.gzipSync(cuerpo) : cuerpo);
}

const servidor = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const ruta = decodeURIComponent(url.pathname);
    if (ruta.startsWith('/api/')) {
      const r = rutas.find((x) => x.metodo === req.method && x.re.test(ruta));
      if (!r) throw new HttpError(404, 'Ruta inexistente.');
      if (req.method !== 'GET' && !(req.headers['content-type'] || '').startsWith('application/json')) {
        throw new HttpError(415, 'Se esperaba JSON.');
      }
      const yo = r.roles ? await usuarioDe(req) : null;
      if (r.roles && !yo) throw new HttpError(401, 'Iniciá sesión.');
      if (r.roles && !r.roles.includes(yo.rol)) throw new HttpError(403, 'No tenés permiso para esto.');
      const body = req.method === 'GET' ? {} : await leerCuerpo(req);
      const params = r.re.exec(ruta).groups || {};
      const out = await r.fn({ req, res, body, yo, params, query: Object.fromEntries(url.searchParams) });
      responderJson(req, res, out);
      return;
    }
    if (req.method !== 'GET') throw new HttpError(405, 'Método no permitido.');
    if (ruta.startsWith('/fotos/')) {
      if (!await usuarioDe(req)) throw new HttpError(401, 'Iniciá sesión.');
      const foto = await leerFoto(ruta.slice(7));
      if (!foto) return noEncontrado(res);
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400' }).end(foto);
      return;
    }
    servirArchivo(req, res, PUBLICO, ruta === '/' ? 'index.html' : ruta.slice(1));
  } catch (e) {
    const status = e instanceof URIError ? 400 : e.status || 500;
    if (status === 500) console.error(e);
    if (!res.headersSent) {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
        .end(JSON.stringify({ error: status === 500 ? 'Error interno del servidor.' : e.message, ...e.extra }));
    }
  }
});

// Limpieza: sesiones vencidas y recorrido de posiciones de más de 30 días.
async function limpiar() {
  try {
    await q('DELETE FROM sesiones WHERE vence < ?', [Date.now()]);
    await q('DELETE FROM posiciones WHERE ts < ?', [Date.now() - 30 * DIA]);
    await q('DELETE FROM avisos_push WHERE ts < ?', [Date.now() - 3 * DIA]);
  } catch (e) { console.error('Limpieza:', e.message); }
}

async function tareas() {
  await revisarPerimetros().catch((e) => console.error('Perímetros:', e.message || e.code || String(e)));
  if (AVISOS_AUTOMATICOS) await revisarAvisos();
}

async function arrancar() {
  await prepararBase();
  await prepararFotos();
  await leerAjustes();
  setInterval(leerAjustes, MIN).unref(); // por si lo cambió otro servidor conectado a la misma base

  await limpiar();
  setInterval(limpiar, 6 * 60 * MIN).unref();
  // Los avisos automáticos los manda un solo servidor (el publicado, con AVISOS_PUSH=1),
  // para que una copia de desarrollo conectada a la misma base no los duplique.
  // Lo mismo vale para el cierre de turnos por alejarse del puesto.
  if (TAREAS_AUTOMATICAS) setInterval(tareas, MIN / 2).unref();
  // En el servidor de producción se define HOST=127.0.0.1 para que solo nginx llegue al proceso.
  servidor.listen(PORT, process.env.HOST || undefined, () => {
    console.log(`Sistema de Tránsito SMT escuchando en http://localhost:${PORT}`);
    console.log(`  Base de datos: ${enSupabase ? 'Supabase (DATABASE_URL)' : 'Postgres embebido local en data/pg (falta DATABASE_URL)'}`);
    console.log(`  Ingreso: ${auth.configurado ? 'Supabase Auth' : 'SIN CONFIGURAR (faltan URL y clave de servicio de Supabase)'}${ADMINS_INICIALES.length ? ` · ${ADMINS_INICIALES.length} administrador(es) inicial(es) en ADMIN_EMAIL` : ''}`);
    console.log(`  Fotos: ${enStorage ? 'Supabase Storage' : 'carpeta local data/fotos'}`);
    console.log(`  Avisos push: ${!push.configurado ? 'sin configurar (faltan las claves VAPID)' : AVISOS_AUTOMATICOS ? 'activos, con avisos automáticos de turnos' : 'activos, sin avisos automáticos (falta AVISOS_PUSH=1)'}`);
    console.log(`  Si se alejan del puesto: ${cierraAlejado() ? `se cierra el turno a los ${CFG.margenAlejado} minutos` : 'solo se avisa (se cambia desde En vivo)'}`);
    console.log(`  Asistente IA: ${asistente.configurado ? 'activo (' + asistente.MODELO + ')' : 'sin configurar (falta OPENROUTER_API_KEY)'}`);
  });
}

arrancar().catch((e) => { console.error('No se pudo iniciar:', e.message); process.exit(1); });
