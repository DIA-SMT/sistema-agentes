// App del agente: turno del día, checklist, fichaje con geolocalización, confirmación horaria e incidentes.
// Funciona sin conexión: los turnos quedan guardados en el celular, el estado se calcula acá (reglas.js)
// y todo lo que hace el agente pasa por una cola (cola.js) que se envía cuando hay señal.
let yo, turnos = [], crudos = [], despues = [], pendientes = [], desfase = 0, enLinea = true;
let pos = null, errorGps = null, vigilancia = null, ultimoIntentoGps = 0;
let mapa, capas, verMapa = localStorage.getItem('transito-ver-mapa') === 'si';
let avisado = null, ocupado = false, mensaje = null, relojHasta = null, ultimoAviso = 0, audio = null, candado = null, promptInstalar = null;
let ultimoContacto = 0, ultimosProximos = 0, ultimaPos = null, fueraDesde = null, alejado = null, firma = '';
let bateria = null, avisosEstado = null, misMensajes = [];
const ES_IOS = ES_IPHONE;
const ACTIVOS = ['en_puesto', 'confirmacion_vencida', 'sin_salida'], EN_CURSO = ['en_puesto', 'confirmacion_vencida'];
const ahora = () => Date.now() + desfase;
const leerLS = (k) => { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } };
const claveDe = (t) => `${t.asignacion_id}|${t.fecha}`;

// Reemplaza el contenido solo si cambió: así no se pierde un toque justo cuando llega una ubicación nueva.
function poner(caja, html) {
  if (caja.htmlActual === html) return false;
  caja.htmlActual = html; caja.innerHTML = html;
  return true;
}

function turnoActual() {
  return turnos.find((t) => ACTIVOS.includes(t.estado))
    || turnos.find((t) => t.estado === 'por_iniciar' || t.estado === 'ausente')
    || turnos.find((t) => t.estado === 'cerrado_auto' && ahora() < t.fin)
    || turnos.find((t) => t.estado === 'programado')
    || null;
}

// Junta lo último que mandó el servidor con lo que todavía no se envió y calcula el estado de cada turno.
function recalcular() {
  const n = ahora(), d = new Date(n), hoy = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`, medianoche = new Date(`${hoy}T00:00:00`).getTime();
  const todos = new Map([...despues, ...crudos].map((t) => [claveDe(t), t]));
  turnos = [...todos.values()]
    .filter((t) => t.fecha === hoy || (t.inicio < n && t.fin > medianoche && t.fin > n - 2 * 3600000))
    .map((t) => {
      const h = { ...t, confirmaciones: [...t.confirmaciones] };
      const espera = pendientes.filter((x) => x.tipo === 'fichaje' && x.datos.asignacion_id === t.asignacion_id && x.datos.fecha === t.fecha);
      for (const { ts, datos } of espera) {
        if (datos.tipo === 'salida') h.salida = h.salida || ts;
        else if (!Reglas.dentroParaFichar(distanciaM(datos.lat, datos.lng, t.puesto.lat, t.puesto.lng), datos.precision, t.puesto.radio, yo.cfg)) continue;
        else if (datos.tipo === 'entrada') h.entrada = h.entrada || ts;
        else h.confirmaciones.push(ts);
      }
      return { ...h, ...Reglas.estadoTurno(h, n, yo.cfg), espera: espera.length };
    })
    .sort((a, b) => a.inicio - b.inicio);
}

// ---------- ubicación ----------
function llegoPos(p) {
  pos = { lat: p.coords.latitude, lng: p.coords.longitude, precision: Math.round(p.coords.accuracy), ts: Date.now() };
  errorGps = null;
  pintar();
}
const falloGps = (e) => { errorGps = e.code === 1 ? 'permiso' : posFresca() ? null : 'senal'; pintar(); };
function iniciarGps() {
  if (!navigator.geolocation) { errorGps = 'nodisp'; return pintar(); }
  if (vigilancia != null) navigator.geolocation.clearWatch(vigilancia);
  vigilancia = navigator.geolocation.watchPosition(llegoPos, falloGps, { enableHighAccuracy: true, maximumAge: 10000, timeout: 30000 });
}

function ayudaGps() {
  if (errorGps === 'nodisp') return '<b>Este navegador no puede obtener la ubicación.</b><p>Abrí el sistema con Chrome (Android) o Safari (iPhone).</p>';
  if (errorGps === 'permiso') {
    return '<b>La ubicación está bloqueada para esta página.</b><ol>' + (ES_IOS
      ? '<li>Abrí <b>Ajustes</b> del iPhone → <b>Privacidad y seguridad</b> → <b>Localización</b> y activala.</li><li>En esa pantalla entrá a <b>Sitios web de Safari</b> y elegí <b>Preguntar</b> o <b>Permitir</b>.</li>'
      : '<li>Tocá el ícono que está a la izquierda de la dirección, arriba de todo.</li><li>Entrá a <b>Permisos</b> → <b>Ubicación</b> y elegí <b>Permitir</b>.</li>')
      + '<li>Volvé acá y tocá <b>Reintentar</b>.</li></ol>';
  }
  return '<b>No llega la señal de GPS.</b><ol><li>Verificá que la <b>ubicación</b> del teléfono esté encendida.</li><li>Salí a un lugar abierto, lejos de techos y paredes.</li><li>Tocá <b>Reintentar</b>.</li></ol>';
}

const posFresca = () => pos && Date.now() - pos.ts < 120000;
const distanciaA = (t) => (pos ? distanciaM(pos.lat, pos.lng, t.puesto.lat, t.puesto.lng) : null);
const lecturaDe = (t) => (posFresca() ? Reglas.lecturaPerimetro(distanciaA(t), pos.precision, t.puesto.radio, yo.cfg) : null);

// ---------- datos y envíos ----------
function recibir(d) {
  crudos = d.turnos;
  if (d.despues) { despues = d.despues; ultimosProximos = Date.now(); }
  desfase = d.ahora - Date.now();
  ultimoContacto = Date.now(); enLinea = true;
  if (d.cierraAlejado != null && yo.cfg.cierraAlejado !== d.cierraAlejado) { yo.cfg.cierraAlejado = d.cierraAlejado; localStorage.setItem('transito-yo', JSON.stringify(yo)); }
  localStorage.setItem('transito-turnos', JSON.stringify({ usuario: yo.id, turnos: crudos, despues, desfase }));
}

async function cargar() {
  ultimoContacto = Date.now();
  try { recibir(await api('/api/agente/turnos' + (Date.now() - ultimosProximos > 3600000 ? '?proximos=1' : ''), 'GET', null, 20)); }
  catch (e) { if (e.sinRed) enLinea = false; }
  pintar();
  pantallaEncendida();
}

const resultados = new Map(); // identificador del envío -> respuesta del servidor
const aMano = new Set();      // envíos que la persona está esperando en pantalla
let enviando = null;

// Guarda en el celular algo que pasó recién. Devuelve su identificador.
async function anotar(tipo, datos) {
  const ts = Math.round(ahora());
  try {
    const uid = await colaAgregar(yo.id, tipo, ts, datos);
    pendientes = await colaLeer(yo.id);
    return uid;
  } catch {
    // Navegador que no deja guardar (modo incógnito, por ejemplo): se manda directo.
    const uid = crypto.randomUUID();
    const d = await api('/api/agente/sincronizar', 'POST', { usuario: yo.id, items: [{ uid, tipo, ts, datos }] });
    resultados.set(uid, d.resultados[0]); recibir(d);
    return uid;
  }
}

function enviarPendientes() {
  enviando ??= (async () => {
    ultimoContacto = Date.now();
    const antes = enLinea;
    try {
      const r = await colaEnviar(yo.id);
      pendientes = await colaLeer(yo.id);
      if (r.estado === 'sesion') { location.href = '/'; return; }
      for (const x of r.resultados) {
        resultados.set(x.uid, x);
        if (!x.ok && x.tipo !== 'posicion' && !aMano.has(x.uid)) mensaje = ['mal', `Un registro guardado no fue aceptado: ${x.error}`];
      }
      if (r.respuesta) recibir(r.respuesta);
      if (r.resultados.some((x) => x.tipo === 'mensaje' && x.ok)) cargarMensajes(); // también lo que se guardó sin señal y salió recién
      if (r.estado === 'sinred') {
        enLinea = false;
        (await swListo)?.sync?.register('cola').catch(() => {}); // Android lo reintenta aunque se cierre la app
      } else if (!antes) {
        const n = r.resultados.filter((x) => x.ok && x.tipo !== 'posicion').length;
        if (n && mensaje?.[0] !== 'mal') mensaje = ['ok', `Volvió la conexión: se ${n > 1 ? `enviaron ${n} registros guardados` : 'envió el registro guardado'}.`];
        if (r.resultados.some((x) => x.tipo === 'incidente')) cargarIncidentes();
      }
    } catch (e) { console.error(e); } finally { enviando = null; }
    pintar();
    pantallaEncendida();
  })();
  return enviando;
}

// Anota algo y trata de mandarlo ya. Devuelve la respuesta del servidor, o null si quedó guardado para después.
async function anotarYEnviar(tipo, datos) {
  const uid = await anotar(tipo, datos);
  aMano.add(uid);
  if (enviando) await enviando;
  if (!resultados.has(uid)) await enviarPendientes();
  return resultados.get(uid) || null;
}

// Cuándo mandar la posición: seguido si está afuera, cada minuto si se mueve y cada tres si está quieto en su puesto.
function tocaPosicion(t) {
  if (!posFresca() || !t || !EN_CURSO.includes(t.estado)) return false;
  if (!ultimaPos) return true;
  const l = lecturaDe(t), quieto = distanciaM(pos.lat, pos.lng, ultimaPos.lat, ultimaPos.lng) < 30;
  const cada = l === 'fuera' ? (enLinea ? 20 : 60) : quieto ? 180 : 60;
  return Date.now() - ultimaPos.enviada >= cada * 1000 || (l && l !== ultimaPos.lectura);
}
async function mandarPosicion(t) {
  ultimaPos = { ...pos, lectura: lecturaDe(t), enviada: Date.now() };
  await anotar('posicion', { lat: pos.lat, lng: pos.lng, precision: pos.precision }).catch(() => {});
  await enviarPendientes();
}

async function fichar(tipo) {
  const t = turnoActual();
  if (!t || ocupado) return;
  if (!posFresca()) { mensaje = ['mal', 'Todavía no tenemos tu ubicación. Esperá unos segundos con el GPS encendido.']; return pintar(); }
  const dentro = Reglas.dentroParaFichar(distanciaA(t), pos.precision, t.puesto.radio, yo.cfg);
  if (!dentro && tipo !== 'salida' && !enLinea) { mensaje = ['mal', `Estás a ${metros(distanciaA(t))} del puesto. Acercate a menos de ${t.puesto.radio} m para fichar.`]; return pintar(); }
  if (tipo === 'salida' && !confirm('¿Fichar la salida y terminar el turno?')) return;
  ocupado = true; mensaje = null; pintar();
  try {
    const datos = { asignacion_id: t.asignacion_id, fecha: t.fecha, tipo, lat: pos.lat, lng: pos.lng, precision: pos.precision };
    if (tipo === 'entrada') { const c = controlDe(t); datos.control = { datos: !!c.datos, bateria: !!c.bateria, nivel: bateria ? Math.round(bateria.level * 100) : null, avisos: avisosEstado === 'activo' }; }
    const cual = { entrada: 'Entrada registrada', confirmacion: 'Presencia confirmada', salida: 'Salida registrada' }[tipo];
    const r = await anotarYEnviar('fichaje', datos);
    mensaje = !r ? ['alerta', `${cual} a las ${hora(ahora())}. Quedó guardada en el celular y se envía sola cuando haya señal.`]
      : r.ok ? ['ok', `${cual}.${tipo === 'salida' ? ' ¡Buen descanso!' : ''}`] : ['mal', r.error];
  } catch (e) { mensaje = ['mal', e.sinRed ? 'No hay conexión y este navegador no permite guardar el registro. Probá de nuevo con señal.' : e.message]; }
  ocupado = false;
  pintar();
  pantallaEncendida();
}

// ---------- checklist antes de empezar ----------
const controlDe = (t) => { const c = leerLS('transito-control'); return c?.clave === claveDe(t) ? c : { clave: claveDe(t) }; };
function responderControl(t, campo, valor) {
  localStorage.setItem('transito-control', JSON.stringify({ ...controlDe(t), [campo]: valor }));
  pintar();
}
navigator.getBattery?.().then((b) => { bateria = b; b.addEventListener('levelchange', () => { if (yo) pintar(); }); }).catch(() => {});

function checklist(t) {
  const c = controlDe(t), nivel = bateria ? Math.round(bateria.level * 100) : null;
  const fila = (estado, titulo, detalle, control) => `<li class="${estado}"><div><b>${titulo}</b><small>${detalle}</small></div>${control}</li>`;
  const siNo = (campo) => `<span class="sino"><button data-c="${campo}" data-v="1" class="${c[campo] === true ? 'activo' : ''}">Sí</button><button data-c="${campo}" data-v="0" class="${c[campo] === false ? 'activo no' : ''}">No</button></span>`;
  const est = (v) => (v === true ? 'si' : v === false ? 'no' : '');
  const html = `<div class="control"><b>Antes de empezar</b><ul>
    ${fila(posFresca() ? 'si' : '', 'Ubicación encendida', posFresca() ? 'Funcionando' : 'Buscando la señal de GPS…', '')}
    ${fila(est(c.datos), '¿Tenés datos móviles?', enLinea ? 'En este momento hay conexión' : 'En este momento no hay conexión', siNo('datos'))}
    ${fila(est(c.bateria), '¿Te alcanza la batería para el turno?', nivel == null ? 'Fijate arriba, en la pantalla del celular' : `Tenés ${nivel}%${nivel < 40 && !bateria.charging ? '. Conviene cargarlo antes' : ''}`, siNo('bateria'))}
    ${avisosEstado === 'nodisp' || avisosEstado == null ? '' : fila(avisosEstado === 'activo' ? 'si' : '', 'Avisos del celular', avisosEstado === 'activo' ? 'Activados' : 'Sin activar: no te va a sonar con la pantalla bloqueada', avisosEstado === 'inactivo' ? '<button data-avisos>Activar</button>' : '')}
  </ul>
  ${c.datos === false ? '<p class="aviso info">Podés trabajar igual: fichá y confirmá como siempre, con la ubicación encendida. Queda guardado en el celular y se envía cuando te conectes a un WiFi o tengas señal.</p>' : ''}
  ${c.bateria === false ? '<p class="aviso alerta">Bajá el brillo de la pantalla y avisale a tu supervisor. Queda anotado que empezaste con poca batería.</p>' : ''}</div>`;
  return { html, listo: !!posFresca() && c.datos != null && c.bateria != null };
}

// ---------- pantalla ----------
function pintarConexion() {
  const caja = $('#conexion'), n = pendientes.filter((x) => x.tipo !== 'posicion').length;
  caja.hidden = enLinea && !n;
  caja.textContent = enLinea ? `Enviando ${n} registro(s)…`
    : n ? `Sin conexión. ${n === 1 ? 'Hay 1 registro guardado' : `Hay ${n} registros guardados`} en el celular: se ${n === 1 ? 'envía solo' : 'envían solos'} cuando vuelva la señal.`
    : 'Sin conexión. Podés seguir usando la app: lo que hagas queda guardado y se envía después.';
}

function pintar() {
  if (!yo) return;
  recalcular();
  pintarConexion();
  const gps = $('#gps');
  if (errorGps) {
    gps.className = 'aviso mal pasos'; gps.hidden = false;
    if (poner(gps, ayudaGps() + '<button id="b-gps">Reintentar</button>')) $('#b-gps').onclick = () => { errorGps = null; pos = null; pintar(); iniciarGps(); };
  } else if (!pos) { gps.className = 'aviso info'; poner(gps, 'Buscando tu ubicación…'); gps.hidden = false; } else gps.hidden = true;

  const t = turnoActual(), caja = $('#turno');
  $('.agente').classList.toggle('en-turno', !!t && EN_CURSO.includes(t.estado)); // durante el turno, lo primero es el turno
  relojHasta = null;
  if (!t) {
    const hechos = turnos.filter((x) => x.estado === 'finalizado').length;
    poner(caja, `<div class="tarjeta"><h2>Sin turnos pendientes</h2><p class="gris">${hechos ? 'Ya completaste tu turno de hoy.' : crudos.length || ultimosProximos || enLinea ? 'No tenés puestos asignados para hoy.' : 'Conectate una vez a internet para ver tus turnos.'}</p>${mensaje ? `<div class="aviso ${mensaje[0]}">${esc(mensaje[1])}</div>` : ''}</div>`);
    pintarUbicacion(null);
  } else {
    const l = lecturaDe(t), curso = EN_CURSO.includes(t.estado);
    const afuera = curso && l !== 'dentro' ? t.alejado || alejado : null;
    let aviso = '', boton = '', extra = '', listo = true;

    if (afuera) {
      relojHasta = afuera.limite;
      aviso = !afuera.limite
        ? `<div class="cuenta afuera"><span>Te alejaste de tu puesto</span><b>${pos ? metros(distanciaA(t)) : '—'}</b><small>Volvé a ${esc(t.puesto.nombre)} lo antes posible.${enLinea ? ' Tu supervisor también recibió el aviso.' : ''}</small></div>`
        : ahora() < afuera.limite
        ? `<div class="cuenta afuera"><span>Te alejaste de tu puesto</span><b id="reloj">--:--</b><small>Volvé antes de las ${hora(afuera.limite)} o se da por terminado tu turno.</small></div>`
        : '<div class="aviso mal">Se cumplió el plazo para volver a tu puesto. Tu turno se va a dar por terminado.</div>';
    }
    if (t.estado === 'cerrado_auto') {
      aviso = `<div class="aviso mal">Tu turno se dio por terminado a las ${hora(t.cierre)} porque estuviste más de ${yo.cfg.margenAlejado} minutos lejos del puesto. Si fue un error, hablá con tu supervisor: lo puede volver a abrir.</div>`;
    } else if (t.estado === 'programado') {
      aviso = `<div class="aviso info">Tu turno empieza a las ${hora(t.inicio)}. Vas a poder fichar ${yo.cfg.anticipo} minutos antes.</div>`;
    } else if (t.estado === 'por_iniciar' || t.estado === 'ausente') {
      if (t.estado === 'ausente') aviso = `<div class="aviso mal">Tu turno empezó a las ${hora(t.inicio)} y todavía no fichaste.</div>`;
      const c = checklist(t); listo = c.listo;
      boton = `${c.html}<button class="pri grande" data-f="entrada">Fichar entrada</button>${listo ? '' : '<p class="ayuda" style="text-align:center">Completá la lista para poder fichar.</p>'}`;
    } else if (t.estado === 'sin_salida') {
      aviso = `<div class="aviso alerta">El turno terminó a las ${hora(t.fin)}. Fichá la salida.</div>`;
      boton = '<button class="pri grande" data-f="salida">Fichar salida</button>';
    } else {
      if (t.puedeConfirmar) {
        const vencida = t.estado === 'confirmacion_vencida', limite = t.proxima + yo.cfg.gracia * 60000;
        if (!afuera) {
          if (!vencida) relojHasta = limite;
          aviso = vencida
            ? '<div class="aviso mal">Se venció la confirmación de presencia. Confirmá ahora desde el puesto.</div>'
            : `<div class="cuenta urgente"><span>Confirmá tu presencia antes de las ${hora(limite)}</span><b id="reloj">--:--</b><small>Hacelo desde el puesto</small></div>`;
        }
        boton = '<button class="pri grande" data-f="confirmacion">Confirmar presencia</button>';
      } else if (afuera) { /* lo importante es que vuelva */ } else if (t.proxima) {
        relojHasta = t.proxima;
        aviso = `<div class="cuenta"><span>Próxima confirmación en</span><b id="reloj">--:--</b><small>A las ${hora(t.proxima)}. Te avisamos ${yo.cfg.ventanaConfirmar} minutos antes.</small></div>`;
      } else aviso = '<div class="aviso ok">Última hora del turno. Al terminar, fichá la salida.</div>';
      extra = '<button class="grande peligro" data-f="salida" style="font-size:15px;padding:11px">Fichar salida</button>';
    }

    const cambio = poner(caja, `<div class="tarjeta">
      <div class="fila"><span class="gris">${t.fijo ? 'Puesto fijo' : 'Puesto del día'}</span>${chip(afuera ? 'fuera' : t.estado)}</div>
      <h2>${esc(t.puesto.nombre)}</h2>
      <div class="gris">${esc(t.puesto.direccion || '')}</div>
      ${t.notas ? `<p style="margin:8px 0 0">${esc(t.notas)}</p>` : ''}
      <div class="datos">
        <div><b>${hora(t.inicio)}</b><span>Inicio</span></div>
        <div><b>${hora(t.fin)}</b><span>Fin</span></div>
        <div><b>${t.entrada ? hora(t.entrada) : '—'}</b><span>Entrada</span></div>
      </div>
      ${mensaje ? `<div class="aviso ${mensaje[0]}">${esc(mensaje[1])}</div>` : ''}
      ${aviso}<div id="lugar"></div>${boton}${extra}
      <p class="ayuda">${t.confirmaciones.length ? 'Confirmaciones: ' + t.confirmaciones.map(hora).join(' · ') : ''}</p>
      ${ACTIVOS.includes(t.estado) && 'wakeLock' in navigator ? '<p class="ayuda">Dejá esta página abierta durante el turno: la pantalla queda encendida para controlar que estés en tu puesto y avisarte.</p>' : ''}
    </div>`);
    if (cambio) {
      caja.querySelectorAll('[data-f]').forEach((b) => { b.onclick = () => fichar(b.dataset.f); });
      caja.querySelectorAll('[data-c]').forEach((b) => { b.onclick = () => responderControl(turnoActual(), b.dataset.c, b.dataset.v === '1'); });
      const ba = $('[data-avisos]', caja);
      if (ba) ba.onclick = async () => { ba.disabled = true; await pushActivar(yo.push).catch((x) => { mensaje = ['mal', x.message]; }); pintarAvisos(); };
    }
    caja.querySelectorAll('[data-f]').forEach((b) => { b.disabled = ocupado || (b.dataset.f === 'entrada' && !listo); });

    const dist = distanciaA(t);
    if ($('#lugar')) poner($('#lugar'), dist == null || ['programado', 'cerrado_auto'].includes(t.estado) ? ''
      : Reglas.dentroParaFichar(dist, pos.precision, t.puesto.radio, yo.cfg) ? `<div class="aviso ok">Estás en el puesto (a ${metros(dist)}).</div>`
      : `<div class="aviso alerta">Estás a ${metros(dist)} del puesto. Acercate a menos de ${t.puesto.radio} m para fichar.</div>`);
    pintarUbicacion(t);

    // Aviso (vibración + sonido) cuando toca confirmar.
    const clave = t.puedeConfirmar && !afuera ? `${t.asignacion_id}-${t.proxima}` : null;
    if (clave && clave !== avisado) avisar(`Confirmá que estás en ${t.puesto.nombre}`, `Tenés hasta las ${hora(t.proxima + yo.cfg.gracia * 60000)}.`);
    avisado = clave;
    pintarReloj();
  }

  const resto = turnos.filter((x) => x !== t);
  poner($('#otros'), resto.length ? `<div class="tarjeta"><b>Otros turnos de hoy</b><ul class="otros">${resto.map((x) =>
    `<li><span>${hora(x.inicio)}–${hora(x.fin)} · ${esc(x.puesto.nombre)}</span>${chip(x.estado)}</li>`).join('')}</ul></div>` : '');
  if ($('#dlg-incidente').open) pintarUbicIncidente();
  pintarMensajes();
}

// ---------- dónde estoy: dibujo sin gastar datos, o mapa si lo pide ----------
const RUMBOS = ['norte', 'noreste', 'este', 'sureste', 'sur', 'suroeste', 'oeste', 'noroeste'];
function radar(t) {
  const dist = distanciaA(t), radio = t.puesto.radio, perimetro = radio + yo.cfg.margenFuera;
  const este = (pos.lng - t.puesto.lng) * 111320 * Math.cos(t.puesto.lat * Math.PI / 180), norte = (pos.lat - t.puesto.lat) * 111320;
  const k = 88 / (Math.max(dist, perimetro) * 1.08), x = 120 + este * k, y = 100 - norte * k;
  const rumbo = RUMBOS[Math.round(((Math.atan2(-este, -norte) * 180 / Math.PI + 360) % 360) / 45) % 8];
  const adentro = dist <= radio;
  return `<svg viewBox="0 0 240 200" role="img" aria-label="Tu posición respecto del puesto">
      <circle cx="120" cy="100" r="${(perimetro * k).toFixed(1)}" fill="none" stroke="#94a3b8" stroke-dasharray="4 4"/>
      <circle cx="120" cy="100" r="${(radio * k).toFixed(1)}" fill="#0066ff22" stroke="#0066ff" stroke-width="2"/>
      ${adentro ? '' : `<path d="M${x.toFixed(1)} ${y.toFixed(1)}L120 100" stroke="#dc2626" stroke-width="2" stroke-dasharray="5 5"/>`}
      <path d="M120 93v14M113 100h14" stroke="#0066ff" stroke-width="2"/>
      <circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="8" fill="${adentro ? '#15803d' : '#dc2626'}" stroke="#fff" stroke-width="3"/>
      <text x="120" y="10" text-anchor="middle" font-size="11" fill="#5b6678">N</text></svg>
    <p><b>${adentro ? 'Estás en tu puesto' : `Caminá ${metros(dist)} hacia el ${rumbo}`}</b><br><span class="gris">El punto sos vos y el círculo azul es tu puesto.${pos.precision > 50 ? ` El GPS está poco preciso (${pos.precision} m).` : ''}</span></p>`;
}

let encuadre = null;
async function pintarUbicacion(t) {
  const caja = $('#caja-ubicacion');
  caja.hidden = !t || t.estado === 'cerrado_auto';
  if (caja.hidden) return;
  poner($('#radar'), pos && distanciaA(t) < 20000 ? radar(t) : `<p class="gris">${pos ? `Estás a ${metros(distanciaA(t))} del puesto.` : 'Cuando haya señal de GPS vas a ver acá dónde estás respecto de tu puesto.'}</p>`);
  const b = $('#b-mapa');
  b.textContent = verMapa ? 'Ocultar el mapa' : 'Ver el mapa (usa datos)';
  b.onclick = () => { verMapa = !verMapa; localStorage.setItem('transito-ver-mapa', verMapa ? 'si' : 'no'); encuadre = null; pintar(); };
  $('#mapa-agente').hidden = !verMapa;
  if (!verMapa) return;
  if (!window.L) { try { await cargarLeaflet(); } catch { $('#mapa-agente').hidden = true; return; } }
  if (!mapa) {
    mapa = L.map('mapa-agente', { zoomControl: false }).setView([t.puesto.lat, t.puesto.lng], 16);
    L.tileLayer(...CAPA_MAPA).addTo(mapa);
    capas = L.layerGroup().addTo(mapa);
  }
  capas.clearLayers();
  L.circle([t.puesto.lat, t.puesto.lng], { radius: t.puesto.radio, color: '#0066ff', fillOpacity: .15 }).addTo(capas);
  if (pos) L.circleMarker([pos.lat, pos.lng], { radius: 8, color: '#fff', weight: 3, fillColor: '#dc2626', fillOpacity: 1 }).addTo(capas);
  // Se encuadra una vez por puesto y otra al conseguir la primera ubicación; después no se pisa el zoom del agente.
  const clave = `${t.puesto.id}-${pos ? 1 : 0}`;
  if (clave !== encuadre) {
    encuadre = clave;
    mapa.invalidateSize();
    const lim = L.latLng(t.puesto.lat, t.puesto.lng).toBounds(t.puesto.radio * 2.4);
    if (pos) lim.extend([pos.lat, pos.lng]);
    mapa.fitBounds(lim, { padding: [20, 20], maxZoom: 17 });
  }
}

// ---------- avisos y reloj ----------
function avisar(titulo, cuerpo) {
  ultimoAviso = Date.now();
  navigator.vibrate?.([300, 150, 300, 150, 300]);
  try {
    audio = audio || new AudioContext();
    for (const i of [0, 1, 2]) {
      const o = audio.createOscillator(), g = audio.createGain(), t0 = audio.currentTime + i * 0.35;
      o.frequency.value = 880; o.connect(g); g.connect(audio.destination);
      g.gain.setValueAtTime(0.3, t0); g.gain.exponentialRampToValueAtTime(0.001, t0 + 0.3);
      o.start(t0); o.stop(t0 + 0.3);
    }
  } catch {}
  // Sin conexión no llega el aviso del servidor: se muestra uno desde acá.
  if (!enLinea && 'Notification' in window && Notification.permission === 'granted') {
    swListo.then((reg) => reg?.showNotification(titulo, { body: cuerpo, tag: 'turno', icon: '/marca/icono-512.png', data: { url: '/agente.html' } })).catch(() => {});
  }
}

function pintarReloj() {
  const reloj = $('#reloj');
  if (!reloj || !relojHasta) return;
  const s = Math.max(0, Math.round((relojHasta - ahora()) / 1000));
  reloj.textContent = s >= 3600 ? `${Math.floor(s / 3600)}:${p2(Math.floor((s % 3600) / 60))}:${p2(s % 60)}` : `${p2(Math.floor(s / 60))}:${p2(s % 60)}`;
}

// Controla que siga dentro del perímetro. Si se aleja le avisa enseguida, también sin conexión.
function vigilarPerimetro(t) {
  if (!t || !EN_CURSO.includes(t.estado) || ahora() > t.fin) { fueraDesde = alejado = null; return; }
  const l = lecturaDe(t);
  if (l === 'dentro') {
    if (alejado) { alejado = null; mensaje = ['ok', 'Volviste a tu puesto. El turno sigue normalmente.']; pintar(); }
    fueraDesde = null;
  } else if (l === 'fuera') {
    fueraDesde ??= ahora();
    if (!alejado && (t.alejado || ahora() - fueraDesde >= (yo.cfg.confirmarAlejado + 2) * 1000)) {
      // Sin plazo cuando la Dirección eligió «solo avisar» (el servidor manda el límite en null).
      alejado = { limite: t.alejado ? t.alejado.limite : yo.cfg.cierraAlejado ? ahora() + yo.cfg.margenAlejado * 60000 : null };
      mensaje = null; ultimaPos = null; // se manda la posición ya mismo, para que el supervisor también lo vea
      avisar('Te alejaste de tu puesto', alejado.limite ? `Volvé a ${t.puesto.nombre} antes de las ${hora(alejado.limite)} o se da por terminado tu turno.` : `Volvé a ${t.puesto.nombre}.`);
      pintar(); scrollTo({ top: 0 });
    } else if (alejado && t.alejado) alejado.limite = t.alejado.limite;
  }
}

// Corre cada segundo: actualiza el reloj y decide qué hay que hacer.
function tic() {
  recalcular();
  const t = turnoActual();
  const f = turnos.map((x) => claveDe(x) + x.estado + x.puedeConfirmar).join();
  if (f !== firma) { firma = f; pintar(); pantallaEncendida(); }
  vigilarPerimetro(t);
  pintarReloj();
  if (tocaPosicion(t)) { if (!enviando) mandarPosicion(t); }
  else if (!enviando && Date.now() - ultimoContacto > (enLinea ? 180000 : 30000)) { if (pendientes.length) enviarPendientes(); else cargar(); }
  // Algunos teléfonos dejan de informar la posición si uno se queda quieto: se la pide de nuevo.
  if (t && t.estado !== 'programado' && (!pos || Date.now() - pos.ts > 60000) && Date.now() - ultimoIntentoGps > 45000 && errorGps !== 'permiso') {
    ultimoIntentoGps = Date.now();
    navigator.geolocation?.getCurrentPosition(llegoPos, falloGps, { enableHighAccuracy: true, maximumAge: 0, timeout: 30000 });
  }
  // Mientras siga pendiente, se repite el aviso: cada minuto, o cada cinco si no hay plazo para volver.
  if (t && Date.now() - ultimoAviso > (alejado && !alejado.limite ? 300000 : 60000)) {
    if (alejado && (!alejado.limite || ahora() < alejado.limite)) avisar('Seguís lejos de tu puesto', alejado.limite ? `Volvé antes de las ${hora(alejado.limite)}.` : `Volvé a ${t.puesto.nombre}.`);
    else if (!alejado && t.puedeConfirmar) avisar(`Confirmá que estás en ${t.puesto.nombre}`, '');
  }
}

// Mantiene la pantalla encendida mientras hay un turno en curso (si el teléfono lo permite).
async function pantallaEncendida() {
  const t = turnoActual(), enCurso = !!t && EN_CURSO.includes(t.estado);
  if (enCurso && !candado && 'wakeLock' in navigator && !document.hidden) {
    try { candado = await navigator.wakeLock.request('screen'); candado.addEventListener('release', () => { candado = null; }); } catch {}
  } else if (!enCurso && candado) candado.release().catch(() => {});
}

// ---------- mi agenda: próximos turnos y turnos anteriores ----------
const diaLargo = (fecha, hoy) => {
  const d = new Date(`${fecha}T12:00:00`), dif = Math.round((d - new Date(`${hoy}T12:00:00`)) / 86400000);
  const txt = d.toLocaleDateString('es-AR', { weekday: 'long', day: 'numeric', month: 'numeric' });
  return (dif === 0 ? 'Hoy · ' : dif === 1 ? 'Mañana · ' : '') + txt;
};
const porDia = (lista) => { const m = new Map(); for (const t of lista) m.set(t.fecha, [...(m.get(t.fecha) || []), t]); return [...m]; };

// Deja la agenda guardada en el celular, para poder verla sin señal.
async function guardarAgenda() {
  if (Date.now() - (leerLS('transito-agenda')?.ts || 0) < 6 * 3600000) return;
  const ag = await api('/api/agente/agenda', 'GET', null, 30).catch(() => null);
  if (ag) localStorage.setItem('transito-agenda', JSON.stringify({ usuario: yo.id, ag, ts: Date.now() }));
}

async function verAgenda() {
  const caja = $('#v-agenda');
  if (!caja.innerHTML) caja.innerHTML = '<div class="tarjeta gris">Cargando tu agenda…</div>';
  let ag;
  let vieja = false;
  try { ag = await api('/api/agente/agenda', 'GET', null, 20); localStorage.setItem('transito-agenda', JSON.stringify({ usuario: yo.id, ag, ts: Date.now() })); } catch (e) {
    const g = leerLS('transito-agenda');
    if (!e.sinRed || g?.usuario !== yo.id) { caja.innerHTML = `<div class="aviso mal">${esc(e.sinRed ? 'Sin conexión: todavía no hay una agenda guardada en este celular.' : e.message)}</div>`; return; }
    ag = g.ag; vieja = true;
  }

  const proximos = porDia(ag.proximos).map(([fecha, ts]) => `<h3 class="dia">${diaLargo(fecha, ag.hoy)}</h3>` + ts.map((t) => `<div class="tarjeta item">
      <div class="fila"><b class="horas">${t.hora_inicio} – ${t.hora_fin}</b>${fecha === ag.hoy ? chip(t.estado) : `<span class="gris">${t.fijo ? 'Fijo ↻' : 'Solo este día'}</span>`}</div>
      <div class="lugar">${esc(t.puesto.nombre)}</div>
      ${t.puesto.direccion ? `<div class="gris">${esc(t.puesto.direccion)}</div>` : ''}
      ${t.notas ? `<p class="nota">${esc(t.notas)}</p>` : ''}
      <a class="llegar" target="_blank" rel="noopener" href="https://www.google.com/maps/dir/?api=1&destination=${t.puesto.lat},${t.puesto.lng}">Cómo llegar →</a>
    </div>`).join('')).join('');

  const hechos = ag.anteriores.filter((t) => t.entrada).length, faltas = ag.anteriores.filter((t) => t.estado === 'no_se_presento').length;
  const anteriores = ag.anteriores.map((t) => `<li>
      <div class="fila"><b>${new Date(`${t.fecha}T12:00:00`).toLocaleDateString('es-AR', { weekday: 'short', day: 'numeric', month: 'numeric' })} · ${t.hora_inicio}–${t.hora_fin}</b>${chip(t.estado)}</div>
      <div>${esc(t.puesto.nombre)}</div>
      <small class="gris">${t.entrada ? `Entrada ${hora(t.entrada)}${t.salida ? ` · Salida ${hora(t.salida)}` : ' · sin fichar salida'}${t.confirmaciones ? ` · ${t.confirmaciones} confirmación(es)` : ''}` : 'Sin fichajes'}</small>
    </li>`).join('');

  caja.innerHTML = `${vieja ? '<div class="aviso info">Sin conexión: esta es la última agenda guardada.</div>' : ''}<h2 class="seccion">Próximos ${ag.diasAgenda} días</h2>
    ${proximos || '<div class="tarjeta gris">No tenés turnos asignados en los próximos días.</div>'}
    <h2 class="seccion">Turnos anteriores</h2>
    ${ag.anteriores.length ? `<div class="tarjeta"><p class="gris" style="margin:0 0 6px">Últimos ${ag.diasHistorial} días: <b>${hechos}</b> turno(s) trabajado(s)${faltas ? ` · <b>${faltas}</b> sin presentarse` : ''}.</p><ul class="otros anteriores">${anteriores}</ul></div>`
      : '<div class="tarjeta gris">Todavía no hay turnos anteriores para mostrar.</div>'}`;
}

function elegirVista(v) {
  for (const b of document.querySelectorAll('#vistas button')) {
    b.classList.toggle('activo', b.dataset.v === v);
    if (b.dataset.v === v) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  }
  $('#v-hoy').hidden = v !== 'hoy';
  $('#v-agenda').hidden = v !== 'agenda';
  if (v === 'agenda') verAgenda(); else { pintar(); mapa?.invalidateSize(); }
}

// ---------- avisos en el celular (push) ----------
async function pintarAvisos(error) {
  const caja = $('#avisos');
  const e = avisosEstado = await pushEstado(yo.push).catch(() => 'nodisp');
  pintar();
  caja.hidden = e === 'nodisp';
  caja.className = 'tarjeta instalar' + (e === 'activo' ? ' discreta' : '');
  const err = error ? `<p class="err">${esc(error)}</p>` : '';
  if (e === 'activo') {
    caja.innerHTML = `<div class="fila"><span>🔔 Avisos activados en este celular</span><button class="chico" id="b-probar">Probar</button></div>${err}`;
    $('#b-probar').onclick = async (ev) => {
      ev.target.disabled = true;
      try { await api('/api/push/prueba', 'POST'); ev.target.textContent = 'Enviado'; } catch (x) { pintarAvisos(x.message); }
    };
  } else if (e === 'inactivo') {
    caja.innerHTML = `<b>Activá los avisos en tu celular</b>
      <p>Te avisamos cuando empieza el turno y cada vez que toca confirmar presencia y si te alejás de tu puesto, aunque tengas la pantalla bloqueada o la app cerrada.</p>
      ${err}<div class="acciones"><button class="pri" id="b-avisos">Activar avisos</button></div>`;
    $('#b-avisos').onclick = async (ev) => {
      ev.target.disabled = true;
      try { await pushActivar(yo.push); pintarAvisos(); } catch (x) { pintarAvisos(x.message); }
    };
  } else if (e === 'bloqueado') {
    caja.innerHTML = '<b>Los avisos están bloqueados</b><p>Para recibirlos, entrá a los permisos de esta página (el ícono a la izquierda de la dirección, o Ajustes → Notificaciones si la tenés instalada), permití las <b>Notificaciones</b> y volvé a abrirla.</p>';
  } else if (e === 'instalar') {
    caja.innerHTML = '<b>Avisos en iPhone</b><p>Para recibir avisos con la pantalla bloqueada, primero instalá la app: tocá <b>Compartir</b> en Safari, elegí <b>Agregar a inicio</b> y abrila desde el ícono nuevo.</p>';
  }
}

// ---------- instalar como app ----------
function pintarInstalar() {
  const caja = $('#instalar');
  const yaInstalada = ES_APP;
  if (yaInstalada || localStorage.getItem('transito-instalar') === 'no' || (!promptInstalar && !ES_IOS)) { caja.hidden = true; return; }
  caja.hidden = false;
  caja.innerHTML = `<b>Instalá la app en tu celular</b>
    <p>${promptInstalar ? 'Queda en la pantalla de inicio y se abre como cualquier otra app.' : 'Tocá el botón <b>Compartir</b> de Safari y elegí <b>Agregar a inicio</b>.'}</p>
    <div class="acciones">${promptInstalar ? '<button class="pri" id="b-instalar">Instalar</button>' : ''}<button id="b-noinstalar">Ahora no</button></div>`;
  $('#b-noinstalar').onclick = () => { localStorage.setItem('transito-instalar', 'no'); pintarInstalar(); };
  const b = $('#b-instalar');
  if (b) b.onclick = async () => { promptInstalar.prompt(); await promptInstalar.userChoice.catch(() => {}); promptInstalar = null; pintarInstalar(); };
}
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); promptInstalar = e; pintarInstalar(); });
window.addEventListener('appinstalled', () => { promptInstalar = null; pintarInstalar(); });
// El sonido solo se puede usar después de que la persona toque la pantalla al menos una vez.
document.addEventListener('pointerdown', () => { try { audio = audio || new AudioContext(); audio.resume(); } catch {} });

// ---------- incidentes ----------
function reducirFoto(archivo) {
  return new Promise((ok) => {
    const img = new Image();
    img.onload = () => {
      const k = Math.min(1, 1100 / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(img.src);
      ok(c.toDataURL('image/jpeg', 0.62));
    };
    img.onerror = () => ok(null);
    img.src = URL.createObjectURL(archivo);
  });
}

async function cargarIncidentes() {
  const lista = await api('/api/incidentes', 'GET', null, 20).catch(() => null);
  if (!lista) return;
  const nombres = { abierto: ['Abierto', '#dc2626'], en_curso: ['En curso', '#d97706'], resuelto: ['Resuelto', '#15803d'] };
  $('#mis-incidentes').innerHTML = lista.length ? `<div class="tarjeta"><b>Mis reportes</b><ul class="otros">${lista.slice(0, 5).map((i) => {
    const [txt, c] = nombres[i.estado];
    return `<li><span>${esc(i.tipo)}<br><small class="gris">${hace(i.ts)}</small></span><span class="chip" style="--c:${c}">${txt}</span></li>`;
  }).join('')}</ul></div>` : '';
}

// Qué ubicación va a llevar el reporte: se actualiza mientras el formulario está abierto.
function pintarUbicIncidente() {
  const caja = $('#i-ubic'), t = turnoActual();
  caja.className = 'aviso ' + (posFresca() ? 'ok' : 'alerta');
  caja.textContent = !posFresca() ? 'Todavía no hay señal de GPS. Esperá unos segundos: si lo enviás ahora, va sin el punto en el mapa.'
    : `La central lo va a recibir con el punto en el mapa${t ? `, a ${metros(distanciaA(t))} de ${t.puesto.nombre}` : ''}.${enLinea ? '' : ' Sin conexión: se envía cuando vuelva la señal.'}`;
}

function prepararIncidentes() {
  const dlg = $('#dlg-incidente');
  $('#i-tipo').innerHTML = '<option value="">Elegir…</option>' + yo.tiposIncidente.map((t) => `<option>${esc(t)}</option>`).join('');
  $('#btn-incidente').onclick = () => {
    $('#f-incidente').reset(); $('#i-err').textContent = '';
    pintarUbicIncidente();
    dlg.showModal();
  };
  $('#i-cancelar').onclick = () => dlg.close();
  $('#f-incidente').onsubmit = async (e) => {
    e.preventDefault();
    const btn = $('#i-enviar');
    btn.disabled = true; $('#i-err').textContent = '';
    try {
      const archivo = $('#i-foto').files[0];
      const foto = archivo ? await reducirFoto(archivo) : null;
      const r = await anotarYEnviar('incidente', {
        tipo: $('#i-tipo').value, descripcion: $('#i-desc').value, foto,
        ...(posFresca() ? { lat: pos.lat, lng: pos.lng, precision: pos.precision } : {}),
      });
      if (r && !r.ok) throw new Error(r.error);
      dlg.close();
      mensaje = r ? ['ok', 'Incidente reportado. La central ya lo ve.'] : ['alerta', 'Incidente guardado en el celular. Se envía solo cuando haya señal.'];
      pintar(); if (r) cargarIncidentes();
    } catch (err) { $('#i-err').textContent = err.message; }
    btn.disabled = false;
  };
}

// ---------- «Tengo un problema»: mensajes al supervisor ----------
const tipoProblema = () => (yo.tiposMensaje || []).find((x) => x.id === $('#f-problema').elements['p-tipo']?.value);
const EJEMPLOS = {
  app: 'Por ejemplo: no me deja fichar la entrada', datos: 'Por ejemplo: me queda 10% de batería',
  retiro: 'Por ejemplo: me siento mal y me tengo que ir', puesto: 'Qué está mal: el lugar, el horario…', sugerencia: 'Qué cambiarías o qué te costó usar',
};

// Lo que ayuda a entender un problema técnico, sin tener que preguntarle al agente.
function datosEquipo() {
  const ua = navigator.userAgent, and = /Android (\d+)/.exec(ua), ios = /OS (\d+)_\d+[_\d]* like Mac OS X/.exec(ua);
  const navegador = [['Samsung Internet', /SamsungBrowser\/(\d+)/], ['Edge', /EdgA?\/(\d+)/], ['Firefox', /(?:Firefox|FxiOS)\/(\d+)/], ['Chrome', /(?:Chrome|CriOS)\/(\d+)/], ['Safari', /Version\/(\d+).*Safari/]]
    .map(([n, re]) => { const m = re.exec(ua); return m && `${n} ${m[1]}`; }).find(Boolean) || 'otro navegador';
  const c = navigator.connection;
  return {
    celular: and ? `Android ${and[1]}` : ios ? `iPhone, iOS ${ios[1]}` : /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'Mac' : 'otro equipo',
    navegador,
    bateria: bateria ? Math.round(bateria.level * 100) : null, cargando: bateria ? bateria.charging : null,
    senal: enLinea && navigator.onLine ? `con conexión${c?.effectiveType ? ` (${c.effectiveType})` : ''}` : 'sin conexión',
    instalada: matchMedia('(display-mode: standalone)').matches || navigator.standalone === true,
    avisos: avisosEstado || 'sin dato',
    gps: errorGps === 'permiso' ? 'sin permiso' : posFresca() ? `±${Math.round(pos.precision)} m` : 'sin señal',
  };
}

function pintarInfoProblema() {
  const x = tipoProblema(), t = turnoActual(), caja = $('#p-info');
  $('#p-label').textContent = x?.conTexto ? 'Contanos qué pasa' : 'Contanos qué pasa (opcional)';
  $('#p-texto').placeholder = EJEMPLOS[x?.id] || '';
  caja.hidden = !x;
  if (!x) return;
  const eq = x.conEquipo ? datosEquipo() : null;
  caja.innerHTML = [
    t && x.conTurno ? `Va con tu turno: <b>${esc(t.puesto.nombre)}</b>, de ${t.hora_inicio} a ${t.hora_fin}.` : '',
    eq ? `También van datos del celular para entender el problema (${esc([eq.celular, eq.bateria != null ? `batería ${eq.bateria}%` : '', eq.senal].filter(Boolean).join(', '))}).` : '',
    x.urgente && t && x.conTurno ? 'A tu supervisor le llega un aviso al momento.' : 'Tu supervisor lo ve en el panel.',
    enLinea ? '' : 'Sin conexión: se envía cuando vuelva la señal.',
  ].filter(Boolean).join(' ');
}

function prepararProblemas() {
  const tipos = yo.tiposMensaje || [], dlg = $('#dlg-problema');
  $('#btn-problema').hidden = !tipos.length;
  $('#p-tipos').innerHTML = tipos.map((x) => `<label class="opcion"><input type="radio" name="p-tipo" value="${esc(x.id)}"><span>${esc(x.yo)}</span></label>`).join('');
  $('#p-tipos').onchange = () => { $('#p-err').textContent = ''; pintarInfoProblema(); };
  $('#btn-problema').onclick = () => { $('#f-problema').reset(); $('#p-err').textContent = ''; pintarInfoProblema(); dlg.showModal(); };
  $('#p-cancelar').onclick = () => dlg.close();
  $('#f-problema').onsubmit = async (e) => {
    e.preventDefault();
    const x = tipoProblema(), texto = $('#p-texto').value.trim(), t = turnoActual(), btn = $('#p-enviar');
    if (!x) { $('#p-err').textContent = 'Elegí qué te pasa.'; return; }
    if (x.conTexto && !texto) { $('#p-err').textContent = 'Contanos qué pasa.'; $('#p-texto').focus(); return; }
    btn.disabled = true; $('#p-err').textContent = '';
    try {
      const r = await anotarYEnviar('mensaje', { tipo: x.id, texto, ...(t && x.conTurno ? { asignacion_id: t.asignacion_id, fecha: t.fecha } : {}), ...(x.conEquipo ? { equipo: datosEquipo() } : {}) });
      if (r && !r.ok) throw new Error(r.error);
      dlg.close();
      mensaje = !r ? ['alerta', 'Mensaje guardado en el celular. Se envía solo cuando haya señal.']
        : ['ok', x.urgente && t ? 'Mensaje enviado. A tu supervisor le llegó un aviso.' : 'Mensaje enviado a tu supervisor.'];
      pintar(); scrollTo({ top: 0 });
      if (r) cargarMensajes();
    } catch (err) { $('#p-err').textContent = err.message; }
    btn.disabled = false;
  };
}

let cargandoMensajes = null;
function cargarMensajes() {
  cargandoMensajes ??= (async () => {
    const lista = await api('/api/agente/mensajes', 'GET', null, 20).catch(() => null);
    if (lista) misMensajes = lista;
    pintarMensajes();
    if (location.hash === '#mensajes') { history.replaceState(null, '', location.pathname); $('#mensajes')?.scrollIntoView({ block: 'center' }); }
  })().finally(() => { cargandoMensajes = null; });
  return cargandoMensajes;
}

// Lo enviado y lo que espera señal, con la respuesta del supervisor si la hay.
function pintarMensajes() {
  if (!yo) return;
  const nombre = (id) => (yo.tiposMensaje || []).find((x) => x.id === id)?.yo || 'Mensaje';
  const enCola = pendientes.filter((x) => x.tipo === 'mensaje').map((x) => ({ tipo: x.datos.tipo, ts: x.ts, cola: true })).reverse();
  const lista = [...enCola, ...misMensajes].slice(0, 5);
  poner($('#mis-mensajes'), lista.length ? `<div class="tarjeta" id="mensajes"><b>Mis mensajes</b><ul class="otros">${lista.map((m) => {
    const [txt, c] = m.cola ? ['Sin enviar', '#64748b'] : m.respuesta ? ['Respondido', '#0066ff'] : m.estado === 'resuelto' ? ['Resuelto', '#15803d'] : ['Enviado', '#d97706'];
    return `<li><span>${esc(nombre(m.tipo))}<br><small class="gris">${m.cola ? 'Se envía cuando haya señal' : hace(m.ts)}</small>${m.respuesta ? `<span class="respuesta"><b>${esc(m.respondio || 'Tu supervisor')}:</b> ${esc(m.respuesta)}</span>` : ''}</span><span class="chip" style="--c:${c}">${txt}</span></li>`;
  }).join('')}</ul></div>` : '');
}

// ---------- arranque ----------
(async () => {
  try {
    yo = await api('/api/yo', 'GET', null, 12);
    if (yo.rol !== 'agente') { location.href = '/panel.html'; return; }
    localStorage.setItem('transito-yo', JSON.stringify(yo));
  } catch (e) {
    yo = e.sinRed ? leerLS('transito-yo') : null;
    if (!yo) { $('#gps').className = 'aviso mal'; $('#gps').textContent = 'No hay conexión. La primera vez hace falta internet para ingresar.'; return; }
    enLinea = false;
  }
  $('#quien').textContent = `${yo.nombre} · Leg. ${yo.legajo}`;
  const g = leerLS('transito-turnos');
  if (g?.usuario === yo.id) ({ turnos: crudos, despues, desfase } = g);
  pendientes = await colaLeer(yo.id).catch(() => []);
  prepararIncidentes();
  prepararProblemas();
  document.querySelectorAll('#vistas button').forEach((b) => { b.onclick = () => elegirVista(b.dataset.v); });
  pintar();
  iniciarGps();
  const actualizar = () => (pendientes.length ? enviarPendientes() : cargar());
  await (enLinea ? cargar() : null);
  if (pendientes.length) enviarPendientes();
  cargarIncidentes();
  cargarMensajes();
  setInterval(() => { if (enLinea && !document.hidden) cargarMensajes(); }, 180000);
  addEventListener('hashchange', () => { if (location.hash === '#mensajes') { elegirVista('hoy'); cargarMensajes(); } });
  navigator.serviceWorker?.addEventListener('message', (e) => { if (e.data?.ir === '#mensajes') { elegirVista('hoy'); history.replaceState(null, '', '#mensajes'); cargarMensajes(); } });
  if (enLinea) guardarAgenda();
  setInterval(tic, 1000);
  pintarInstalar();
  pintarAvisos();
  addEventListener('online', actualizar);
  addEventListener('offline', () => { enLinea = false; pintar(); });
  document.addEventListener('visibilitychange', async () => {
    if (document.hidden) return;
    pendientes = await colaLeer(yo.id).catch(() => pendientes); // pudo enviarlos el service worker
    actualizar();
    if (enLinea) cargarMensajes();
  });
})();
