// Panel de supervisión: mapa en vivo, incidentes y gestión de puestos, asignaciones y personal.
let yo, estado = null, filtro = null, mapa, capas, encuadrado = false;
let puestos = [], usuarios = [], asignaciones = [];
const DIAS = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
const ORDEN = ['ausente', 'fuera', 'cerrado_auto', 'confirmacion_vencida', 'sin_salida', 'por_iniciar', 'en_puesto', 'programado', 'finalizado', 'no_se_presento'];
const NOMBRE_INC = { abierto: ['Abierto', '#dc2626'], en_curso: ['En curso', '#d97706'], resuelto: ['Resuelto', '#15803d'] };

// ---------- en vivo ----------
let menuAngosto = localStorage.getItem('transito-menu') === 'angosto', sinLista = localStorage.getItem('transito-lista') === 'no';
const ALERTAN = ['ausente', 'fuera', 'cerrado_auto', 'confirmacion_vencida', 'sin_salida', 'no_se_presento'];
let agenteSel = null, recorridoSel = null; // agente elegido en el mapa y por dónde anduvo hoy
let capasVer = { etiquetas: true, vacios: true, incidentes: true };
try { Object.assign(capasVer, JSON.parse(localStorage.getItem('transito-capas'))); } catch {}
const claveTurno = (t) => `${t.asignacion_id}|${t.fecha}`;
let visibles = [];
let previos = null, incPrevios = null, msjPrevios = null, alertas = [], busqueda = '', audio = null;
const alertasVistas = new Set(); // para animar cada aviso solo la primera vez
let sonido = localStorage.getItem('transito-sonido') !== 'no';

function bip() {
  if (!sonido) return;
  try {
    audio = audio || new AudioContext();
    for (const [i, frec] of [880, 660].entries()) {
      const o = audio.createOscillator(), g = audio.createGain(), t0 = audio.currentTime + i * 0.25;
      o.frequency.value = frec; o.connect(g); g.connect(audio.destination);
      g.gain.setValueAtTime(0.18, t0); g.gain.exponentialRampToValueAtTime(0.001, t0 + 0.22);
      o.start(t0); o.stop(t0 + 0.22);
    }
  } catch {}
}

// Compara con la actualización anterior y arma avisos de lo que empeoró o apareció.
function detectarCambios() {
  const actuales = new Map(estado.turnos.map((t) => [claveTurno(t), estadoDe(t)]));
  const incs = new Set(estado.incidentes.map((i) => i.id));
  if (previos) {
    const nuevas = [];
    for (const t of estado.turnos) {
      const k = claveTurno(t), e = actuales.get(k), antes = previos.get(k);
      if (antes && antes !== e && ALERTAN.includes(e)) nuevas.push({ id: k + e, turno: k, color: ESTADOS[e][1], ts: estado.ahora, texto: `${t.agente.nombre}: ${ESTADOS[e][0].toLowerCase()}`, detalle: t.puesto.nombre });
    }
    for (const t of estado.turnos) for (const m of t.mensajes || []) {
      if (!msjPrevios.has(m.id) && m.estado === 'pendiente' && tipoMsj(m.tipo).urgente) nuevas.push({ id: 'msj' + m.id, msj: m.id, color: '#d97706', ts: m.ts, texto: `${t.agente.nombre}: ${m.etiqueta}`, detalle: t.puesto.nombre });
    }
    for (const i of estado.incidentes) {
      if (!incPrevios.has(i.id)) nuevas.push({ id: 'inc' + i.id, inc: i.id, color: '#dc2626', ts: i.ts, texto: `Nuevo incidente: ${i.tipo}`, detalle: `Reportó ${i.agente}${i.cerca ? `, ${dondeInc(i)}` : ''}` });
    }
    if (nuevas.length) { alertas = [...nuevas, ...alertas].slice(0, 6); bip(); }
  }
  previos = actuales; incPrevios = incs;
  msjPrevios = new Set(estado.turnos.flatMap((t) => (t.mensajes || []).map((m) => m.id)));
}

async function refrescar() {
  try { estado = await api('/api/panel/estado'); } catch { return; }
  const n = estado.incidentes.length;
  $('#n-inc').textContent = n; $('#n-inc').hidden = !n;
  $('#n-msj').textContent = estado.mensajesPendientes; $('#n-msj').hidden = !estado.mensajesPendientes;
  detectarCambios();
  pintarVivo();
}

function pintarAlertas() {
  document.title = (alertas.length ? `(${alertas.length}) ` : '') + 'Panel · Tránsito SMT';
  $('#alertas').innerHTML = alertas.map((a) => `<div class="alerta ${alertasVistas.has(a.id) ? '' : 'nueva'}" style="--c:${a.color}" data-al="${esc(a.id)}">
      <div><b>${esc(a.texto)}</b><small>${esc(a.detalle)} · ${hora(a.ts)}</small></div>
      <button class="chico" data-cerrar="${esc(a.id)}" aria-label="Descartar aviso">✕</button></div>`).join('') +
    (alertas.length > 1 ? '<button class="chico" id="b-descartar" style="margin-bottom:10px">Descartar todos</button>' : '');
  alertas.forEach((a) => alertasVistas.add(a.id));
  $('#alertas').querySelectorAll('[data-cerrar]').forEach((b) => { b.onclick = (ev) => { ev.stopPropagation(); alertas = alertas.filter((a) => a.id !== b.dataset.cerrar); pintarAlertas(); }; });
  $('#alertas').querySelectorAll('[data-al]').forEach((d) => {
    d.onclick = () => { const a = alertas.find((x) => x.id === d.dataset.al); if (a?.inc) { abrirIncidente(a.inc); return; } if (a?.msj) { abrirMensaje(a.msj); return; } const t = a?.turno && estado.turnos.find((x) => claveTurno(x) === a.turno); if (t) abrirDetalle(t); };
  });
  const todos = $('#b-descartar'); if (todos) todos.onclick = () => { alertas = []; pintarAlertas(); };
}

function pintarVivo() {
  if (!estado) return;
  pintarAlertas();
  $('#b-sonido').textContent = sonido ? '🔔 Sonido: sí' : '🔕 Sonido: no';

  const cuenta = {};
  for (const t of estado.turnos) cuenta[estadoDe(t)] = (cuenta[estadoDe(t)] || 0) + 1;
  $('#resumen').innerHTML = `<button data-e="" class="${filtro ? '' : 'activo'}">Todos ${estado.turnos.length}</button>` +
    ORDEN.filter((e) => cuenta[e]).map((e) => `<button data-e="${e}" class="${filtro === e ? 'activo' : ''}">${ESTADOS[e][0]} ${cuenta[e]}</button>`).join('');
  $('#resumen').querySelectorAll('button').forEach((b) => { b.onclick = () => { filtro = b.dataset.e || null; agenteSel = null; pintarVivo(); }; });
  // Sobre el mapa: los mismos filtros (sirven de referencia de colores) y cuántos puestos están cubiertos.
  const conTurno = estado.puestos.filter((x) => x.requeridos), cubiertos = conTurno.filter((x) => x.presentes >= x.requeridos).length;
  $('#leyenda').innerHTML = ORDEN.filter((e) => cuenta[e]).map((e) => `<button data-e="${e}" class="${filtro === e ? 'activo' : ''}"><i style="background:${ESTADOS[e][1]}"></i>${ESTADOS[e][0]} <b>${cuenta[e]}</b></button>`).join('')
    + (filtro ? '<button data-e="">Ver todos</button>' : '')
    + (conTurno.length ? `<span>Puestos con turno ahora: <b>${cubiertos} de ${conTurno.length}</b> cubiertos</span>` : '')
    + `<span class="modo">Si se alejan del puesto: <b>${estado.ajustes?.alejamiento === 'cerrar' ? `se cierra el turno a los ${yo.cfg.margenAlejado} min` : 'solo se avisa'}</b>${yo.rol === 'admin' ? ' <button id="b-modo" class="enlace">Cambiar</button>' : ''}</span>`;
  $('#leyenda').hidden = !estado.turnos.length;
  const bm = $('#b-modo'); if (bm) bm.onclick = elegirModo;
  $('#leyenda').querySelectorAll('button[data-e]').forEach((b) => { b.onclick = () => { filtro = b.dataset.e || null; agenteSel = null; pintarVivo(); }; });
  pintarFiltroAgente();
  $('#b-lista').textContent = sinLista ? `▶ Ver agentes (${estado.turnos.length})` : '◀ Ocultar lista';

  const sinAcentos = (x) => String(x || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const q = sinAcentos(busqueda.trim());
  const lista = visibles = estado.turnos
    .filter((t) => !agenteSel || t.agente.id === agenteSel)
    .filter((t) => agenteSel || !filtro || estadoDe(t) === filtro)
    .filter((t) => !q || sinAcentos(`${t.agente.nombre} ${t.agente.legajo} ${t.puesto.nombre}`).includes(q))
    .sort((a, b) => ORDEN.indexOf(estadoDe(a)) - ORDEN.indexOf(estadoDe(b)) || a.inicio - b.inicio);
  $('#turnos').innerHTML = lista.length ? lista.map((t) => {
    const e = estadoDe(t);
    let detalle = '';
    if (t.estado === 'ausente') detalle = `Debía ingresar a las ${hora(t.inicio)}`;
    else if (t.estado === 'cerrado_auto') detalle = `Se alejó y no volvió: cerrado a las ${hora(t.cierre)}`;
    else if (t.alejado) detalle = `Se alejó ${hace(t.alejado.desde, estado.ahora)}` + (t.alejado.limite ? `. Si no vuelve, se cierra a las ${hora(t.alejado.limite)}` : ` y todavía no volvió`);
    else if (t.estado === 'confirmacion_vencida') detalle = `Debía confirmar a las ${hora(t.proxima)}`;
    else if (t.estado === 'en_puesto') detalle = `Entró ${hora(t.entrada)}` + (t.proxima ? ` · confirma ${hora(t.proxima)}` : '');
    else if (t.estado === 'finalizado') detalle = `Entró ${hora(t.entrada)} · salió ${hora(t.salida)}`;
    const pend = mensajePendiente(t);
    const ubic = t.pos ? `Última ubicación ${hace(t.pos.ts, estado.ahora)}, a ${metros(t.pos.dist)} del puesto` : 'Sin ubicación reportada';
    return `<button class="turno" style="--c:${ESTADOS[e][1]}" data-k="${claveTurno(t)}">
      <span class="fila"><b>${esc(t.agente.nombre)}</b>${chip(e)}</span>
      <small>${esc(t.puesto.nombre)} · ${t.hora_inicio}–${t.hora_fin} · Leg. ${esc(t.agente.legajo)}</small>
      ${detalle ? `<small>${detalle}</small>` : ''}
      ${['programado', 'no_se_presento', 'finalizado'].includes(t.estado) ? '' : `<small>${ubic}</small>`}
      ${t.control?.datos === false && EN_CURSO.includes(t.estado) ? '<small style="color:#b45309">Avisó que no tiene datos: sus registros pueden llegar tarde</small>' : ''}
      ${t.intentosFuera ? `<small style="color:#b45309">${t.intentosFuera} intento(s) de fichar fuera del radio</small>` : ''}
      ${pend ? `<small style="color:#b45309">✉ Avisó: ${esc(pend.etiqueta)}${pend.texto ? ` («${esc(pend.texto.slice(0, 60))}${pend.texto.length > 60 ? '…' : ''}»)` : ''}</small>` : ''}
    </button>`;
  }).join('') : estado.turnos.length ? '<div class="vacio">Ningún turno coincide con la búsqueda.</div>' : primerosPasos();
  $('#turnos').querySelectorAll('[data-ir]').forEach((b) => { b.onclick = () => $(`#tabs [data-t=${b.dataset.ir}]`).click(); });
  $('#turnos').querySelectorAll('.turno').forEach((d) => { d.onclick = () => abrirDetalle(estado.turnos.find((x) => claveTurno(x) === d.dataset.k)); });
  pintarMapa();
}

// Cuando no hay turnos hoy, se muestra qué falta cargar y adónde ir.
let inventario = null;
function primerosPasos() {
  if (!inventario) {
    inventario = {};
    Promise.all([api('/api/puestos'), api('/api/usuarios')]).then(([ps, us]) => {
      inventario = { puestos: ps.filter((x) => x.activo).length, agentes: us.filter((u) => u.rol === 'agente' && u.activo && u.con_cuenta).length, listo: true };
      pintarVivo();
    }).catch(() => {});
  }
  if (!inventario.listo) return '<div class="vacio">No hay turnos asignados para hoy.</div>';
  const paso = (hecho, titulo, detalle, ir, boton) => `<li class="${hecho ? 'hecho' : ''}"><div><b>${titulo}</b><small>${detalle}</small></div><button class="chico ${hecho ? '' : 'pri'}" data-ir="${ir}">${boton}</button></li>`;
  return `<div class="pasos"><h3>No hay turnos para hoy</h3><p class="gris">Para empezar a controlar hacen falta tres cosas:</p><ol>
    ${paso(inventario.puestos, 'Puestos', inventario.puestos ? `${inventario.puestos} cargado(s)` : 'Los lugares donde tienen que estar los agentes.', 'puestos', inventario.puestos ? 'Ver' : 'Cargar')}
    ${paso(inventario.agentes, 'Agentes', inventario.agentes ? `${inventario.agentes} con cuenta para ingresar` : 'Cada agente entra con su email y una contraseña.', 'personal', inventario.agentes ? 'Ver' : 'Cargar')}
    ${paso(false, 'Turnos', 'Quién va a cada puesto y en qué horario.', 'asignaciones', 'Asignar')}
  </ol></div>`;
}

// Detalle de un turno: datos de contacto y línea de tiempo de lo que pasó y lo que falta.
function abrirDetalle(t) {
  const e = estadoDe(t), ahora = estado.ahora;
  const tarde = (tipo, ts) => { const x = (t.sinConexion || []).find((s) => s.tipo === tipo && s.ts === ts); return x ? ` (sin conexión, llegó a las ${hora(x.recibido)})` : ''; };
  const FIN_ALEJ = { volvio: 'Volvió a su puesto', cerrado: `No volvió en ${yo.cfg.margenAlejado} minutos: el turno se dio por terminado`, fin_turno: 'Terminó el turno sin volver' };
  const hechos = [
    { ts: t.inicio, txt: 'Inicio del turno', cls: 'plan' },
    ...(t.entrada ? [{ ts: t.entrada, txt: 'Fichó la entrada' + tarde('entrada', t.entrada), cls: 'ok' }] : []),
    ...t.confirmaciones.map((ts) => ({ ts, txt: 'Confirmó presencia' + tarde('confirmacion', ts), cls: 'ok' })),
    ...(t.alejamientos || []).flatMap((a) => [{ ts: a.desde, txt: `Se alejó del puesto (hasta ${metros(a.distancia)})`, cls: 'mal' },
      ...(a.hasta ? [{ ts: a.hasta, txt: FIN_ALEJ[a.resultado] || 'Volvió', cls: a.resultado === 'volvio' ? 'ok' : 'mal' }] : [])]),
    ...(t.alejado?.limite ? [{ ts: t.alejado.limite, txt: 'Si no vuelve antes, se cierra el turno', cls: 'plan' }] : []),
    ...(t.mensajes || []).map((m) => ({ ts: m.ts, txt: `Mandó un mensaje: ${m.etiqueta}${m.texto ? ` («${m.texto}»)` : ''}${m.respuesta ? `. Respuesta: ${m.respuesta}` : m.estado === 'resuelto' ? ' (resuelto)' : ''}`, cls: m.estado === 'resuelto' ? 'plan' : 'msj' })),
    ...(t.reapertura ? [{ ts: t.reapertura, txt: t.notaReapertura || 'Turno reabierto', cls: 'ok' }] : []),
    ...(t.intentos || []).map((i) => ({ ts: i.ts, txt: `Intentó fichar ${i.tipo === 'entrada' ? 'la entrada' : 'la confirmación'} a ${metros(i.distancia)} del puesto (rechazado)`, cls: 'mal' })),
    ...(t.proxima && !t.salida && e !== 'cerrado_auto' ? [{ ts: t.proxima, txt: t.proxima < ahora ? 'Debía confirmar presencia y no lo hizo' : 'Próxima confirmación', cls: t.proxima < ahora ? 'mal' : 'plan' }] : []),
    ...(t.salida ? [{ ts: t.salida, txt: 'Fichó la salida' + tarde('salida', t.salida), cls: 'ok' }] : []),
    { ts: t.fin, txt: 'Fin del turno', cls: 'plan' },
  ].sort((a, b) => a.ts - b.ts);
  if (!t.entrada && ahora > t.inicio) hechos.splice(1, 0, { ts: null, txt: 'Todavía no fichó la entrada', cls: 'mal' });

  const tel = String(t.agente.telefono || '').replace(/[^\d+]/g, '');
  const dlg = $('#dlg');
  dlg.innerHTML = `<div class="detalle">
    <div class="fila"><h3>${esc(t.agente.nombre)}</h3>${chip(e)}</div>
    <p class="gris" style="margin:2px 0 12px">Legajo ${esc(t.agente.legajo)} · ${esc(t.puesto.nombre)} · ${t.hora_inicio}–${t.hora_fin}</p>
    ${tel ? `<a class="boton pri" href="tel:${esc(tel)}">Llamar al ${esc(t.agente.telefono)}</a>` : '<p class="aviso info" style="margin:0">Sin teléfono cargado. Se agrega en Personal → Editar.</p>'}
    <p style="margin:12px 0 4px">${t.pos ? `Última ubicación ${hace(t.pos.ts, ahora)}, a <b>${metros(t.pos.dist)}</b> del puesto.` : 'Todavía no reportó ubicación.'}</p>
    ${t.control ? `<p class="gris" style="margin:0 0 4px">Al empezar dijo: ${t.control.datos ? 'con datos móviles' : '<b>sin datos móviles</b>'}, ${t.control.bateria ? 'batería suficiente' : '<b>poca batería</b>'}${t.control.nivel != null ? ` (${t.control.nivel}%)` : ''}${t.control.avisos ? '' : ', avisos sin activar'}.</p>` : ''}
    ${t.notas ? `<p class="gris" style="margin:0">Indicaciones: ${esc(t.notas)}</p>` : ''}
    <ol class="linea">${hechos.map((h) => `<li class="${h.cls}"><span>${h.ts ? hora(h.ts) : '—'}</span>${esc(h.txt)}</li>`).join('')}</ol>
    <div class="acciones" style="flex-wrap:wrap">${e === 'cerrado_auto' && ahora < t.fin ? '<button data-reabrir>Reabrir el turno</button>' : ''}${(t.mensajes || []).some((m) => m.estado === 'pendiente') ? '<button data-msj>Responder el mensaje</button>' : ''}<button data-mapa>Ver en el mapa</button><button class="pri" data-x>Cerrar</button></div>
  </div>`;
  $('[data-x]', dlg).onclick = () => dlg.close();
  $('[data-mapa]', dlg).onclick = () => {
    dlg.close();
    elegirAgente(t.agente.id);
    $('#mapa').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  };
  const bmsj = $('[data-msj]', dlg);
  if (bmsj) bmsj.onclick = () => abrirMensaje(mensajePendiente(t).id);
  const br = $('[data-reabrir]', dlg);
  if (br) br.onclick = async () => {
    br.disabled = true;
    try { await api('/api/turnos/reabrir', 'POST', { asignacion_id: t.asignacion_id, fecha: t.fecha }); dlg.close(); refrescar(); } catch (x) { alert(x.message); br.disabled = false; }
  };
  dlg.showModal();
}

// ---------- un solo agente en el mapa ----------
function elegirAgente(id) {
  agenteSel = id || null; recorridoSel = null; filtro = null;
  pintarVivo();
  if (agenteSel) traerRecorrido(); else encuadrar();
}
async function traerRecorrido() {
  const id = agenteSel;
  const r = await api(`/api/agentes/${id}/recorrido`).catch(() => ({ puntos: [] }));
  if (id !== agenteSel) return;
  const primera = !recorridoSel;
  recorridoSel = { id, puntos: r.puntos, traido: Date.now() };
  pintarMapa();
  if (primera) encuadrar();
}

function pintarFiltroAgente() {
  const sel = $('#f-agente'), porId = new Map(estado.turnos.map((t) => [t.agente.id, t.agente.nombre]));
  if (agenteSel && !porId.has(agenteSel)) agenteSel = null;
  const html = `<option value="">Todos los agentes (${porId.size})</option>` + [...porId].sort((a, b) => a[1].localeCompare(b[1])).map(([id, n]) => `<option value="${id}">${esc(n)}</option>`).join('');
  if (sel.dataset.ids !== html) { sel.dataset.ids = html; sel.innerHTML = html; }
  sel.value = agenteSel || '';
  sel.hidden = !estado.turnos.length;
  $('#leyenda').classList.toggle('oculta', !!agenteSel);

  const ficha = $('#ficha'), suyos = estado.turnos.filter((t) => t.agente.id === agenteSel);
  ficha.hidden = !suyos.length;
  if (!suyos.length) return;
  const t = suyos.find((x) => EN_CURSO.includes(x.estado)) || suyos.find((x) => !['finalizado', 'no_se_presento'].includes(x.estado)) || suyos.at(-1);
  ficha.innerHTML = `<div class="fila"><b>${esc(t.agente.nombre)}</b>${chip(estadoDe(t))}</div>
    <small>${esc(t.puesto.nombre)} · ${t.hora_inicio}–${t.hora_fin}</small>
    <small>${t.pos ? `Última ubicación ${hace(t.pos.ts, estado.ahora)}, a ${metros(t.pos.dist)} del puesto` : 'Todavía no reportó ubicación'}</small>
    <small>La línea celeste es por dónde anduvo hoy.</small>
    <div class="acciones"><button class="chico" data-det>Ver el detalle</button><button class="chico pri" data-todos>Ver a todos</button></div>`;
  $('[data-det]', ficha).onclick = () => abrirDetalle(t);
  $('[data-todos]', ficha).onclick = () => elegirAgente(null);
}

const iniciales = (n) => n.trim().split(/\s+/).slice(0, 2).map((x) => x[0]).join('').toUpperCase();
const nombreCorto = (n) => { const x = n.trim().split(/\s+/); return x.length > 1 ? `${x[0]} ${x.at(-1)[0]}.` : x[0]; };
let limitesMapa = [];
const encuadrar = () => { if (limitesMapa.length) mapa.fitBounds(limitesMapa, { padding: [70, 70], maxZoom: 16 }); };

// El mapa muestra dónde tiene que haber alguien (etiqueta de cada puesto con sus agentes de hoy)
// y dónde está cada uno de verdad (círculo con sus iniciales, unido al puesto si está lejos).
function pintarMapa() {
  if (!window.L) { $('#mapa').innerHTML = '<div class="vacio">No se pudo cargar el mapa (sin conexión a internet).</div>'; return; }
  if (!mapa) {
    mapa = L.map('mapa', { zoomControl: false }).setView(CENTRO_SMT, 14);
    L.control.zoom({ position: 'bottomright' }).addTo(mapa);
    L.tileLayer(...CAPA_MAPA).addTo(mapa);
    capas = L.layerGroup().addTo(mapa);
    const porZoom = () => $('#mapa').classList.toggle('lejos', mapa.getZoom() < 14);
    mapa.on('zoomend', porZoom); porZoom();
    $('#mapa').addEventListener('click', (ev) => {
      const inc = ev.target.closest('[data-inc]');
      if (inc) { abrirIncidente(Number(inc.dataset.inc)); return; }
      const b = ev.target.closest('[data-k]');
      const t = b && estado.turnos.find((x) => claveTurno(x) === b.dataset.k);
      if (t) abrirDetalle(t);
    });
  }
  capas.clearLayers();
  const conTurno = [], todos = [];
  const delDia = visibles.filter((t) => agenteSel || !['finalizado', 'no_se_presento'].includes(t.estado));

  for (const p of estado.puestos) {
    const suyos = delDia.filter((t) => t.puesto.id === p.id).sort((a, b) => a.inicio - b.inicio);
    if (!suyos.length && (agenteSel || !capasVer.vacios)) continue;
    const color = !p.requeridos ? '#64748b' : p.presentes >= p.requeridos ? '#15803d' : p.presentes ? '#d97706' : '#dc2626';
    L.circle([p.lat, p.lng], { radius: p.radio, color, weight: 2, fillOpacity: suyos.length ? .18 : .06, dashArray: suyos.length ? null : '4 5' }).addTo(capas)
      .bindTooltip(`<b>${esc(p.nombre)}</b><br>${p.requeridos ? `${p.presentes} de ${p.requeridos} agente(s) en el puesto` : suyos.length ? 'Tiene turnos hoy, ninguno en este momento' : 'Sin turnos hoy'}`);
    todos.push([p.lat, p.lng]);
    if (!suyos.length) continue;
    conTurno.push([p.lat, p.lng]);
    if (!capasVer.etiquetas && !agenteSel) continue;
    const filas = suyos.map((t) => {
      const e = estadoDe(t);
      return `<button data-k="${claveTurno(t)}"><i style="background:${ESTADOS[e][1]}"></i>${esc(nombreCorto(t.agente.nombre))} <small>${t.estado === 'programado' ? t.hora_inicio : ESTADOS[e][0]}</small></button>`;
    }).join('');
    L.marker([p.lat, p.lng], { zIndexOffset: p.presentes >= p.requeridos ? 0 : 500, keyboard: false,
      icon: L.divIcon({ className: 'et-caja', iconSize: [0, 0], html: `<div class="et" style="--c:${color}"><b>${esc(p.nombre)}</b><span class="et-n">${suyos.length}</span><div class="et-ag">${filas}</div></div>` }) }).addTo(capas);
  }

  if (agenteSel && recorridoSel?.id === agenteSel) {
    const pts = recorridoSel.puntos.map(([, lat, lng]) => [lat, lng]);
    if (pts.length > 1) L.polyline(pts, { color: '#2eb1ff', weight: 4, opacity: .75 }).addTo(capas);
    // Una marca con la hora cada tanto, para poder seguir el recorrido.
    let ultima = 0;
    for (const [ts, lat, lng] of recorridoSel.puntos) {
      if (ts - ultima < 20 * 60000) continue;
      ultima = ts;
      L.circleMarker([lat, lng], { radius: 5, color: '#fff', weight: 2, fillColor: '#0047b3', fillOpacity: 1 }).addTo(capas).bindTooltip(hora(ts));
    }
    conTurno.push(...pts);
    if (Date.now() - recorridoSel.traido > 60000) { recorridoSel.traido = Date.now(); traerRecorrido(); }
  }

  for (const t of delDia) {
    if (!t.pos || (!t.pos.vigente && !agenteSel) || t.estado === 'programado') continue;
    const e = estadoDe(t), col = ESTADOS[e][1];
    if (t.pos.dist > t.puesto.radio) L.polyline([[t.pos.lat, t.pos.lng], [t.puesto.lat, t.puesto.lng]], { color: col, weight: 2, dashArray: '5 6', opacity: .8 }).addTo(capas);
    L.marker([t.pos.lat, t.pos.lng], { zIndexOffset: 1000,
      icon: L.divIcon({ className: 'ag-caja', iconSize: [30, 30], iconAnchor: [15, 15], html: `<div class="ag" style="background:${col}" data-k="${claveTurno(t)}">${esc(iniciales(t.agente.nombre))}</div>` }) }).addTo(capas)
      .bindTooltip(`<b>${esc(t.agente.nombre)}</b><br>${ESTADOS[e][0]} · a ${metros(t.pos.dist)} de ${esc(t.puesto.nombre)}<br>${hace(t.pos.ts, estado.ahora)}`);
    conTurno.push([t.pos.lat, t.pos.lng]);
  }

  for (const i of estado.incidentes) {
    if (i.lat == null || (agenteSel ? i.agente_id !== agenteSel : !capasVer.incidentes)) continue;
    L.marker([i.lat, i.lng], { zIndexOffset: 1500, icon: L.divIcon({ className: '', html: `<div class="inc-marca" data-inc="${i.id}">⚠️</div>`, iconSize: [24, 24], iconAnchor: [12, 12] }) })
      .addTo(capas).bindTooltip(`<b>${esc(i.tipo)}</b><br>${esc(i.agente)} · ${hace(i.ts, estado.ahora)}`);
  }
  // Se encuadra lo que importa hoy; si no hay turnos, todos los puestos.
  limitesMapa = conTurno.length ? conTurno : todos;
  if (!encuadrado && limitesMapa.length) { encuadrar(); encuadrado = true; }
}

// ---------- incidentes ----------
const EN_CURSO = ['en_puesto', 'confirmacion_vencida'];
const dondeInc = (i) => (i.cerca ? (i.cerca.dist < 60 ? `en ${i.cerca.nombre}` : `a ${metros(i.cerca.dist)} de ${i.cerca.nombre}`) : '');
const linkMapa = (i) => `https://www.google.com/maps/search/?api=1&query=${i.lat},${i.lng}`;

// Recuadro de mapa liviano (solo imágenes) con el punto marcado en el centro.
function mapaFijo(lat, lng, ancho = 220, alto = 130, z = 16) {
  const n = 2 ** z * 256, rad = lat * Math.PI / 180;
  const x0 = (lng + 180) / 360 * n - ancho / 2, y0 = (1 - Math.asinh(Math.tan(rad)) / Math.PI) / 2 * n - alto / 2;
  let img = '';
  for (let tx = Math.floor(x0 / 256); tx * 256 < x0 + ancho; tx++) for (let ty = Math.floor(y0 / 256); ty * 256 < y0 + alto; ty++) {
    img += `<img src="https://tile.openstreetmap.org/${z}/${tx}/${ty}.png" alt="" loading="lazy" style="left:${Math.round(tx * 256 - x0)}px;top:${Math.round(ty * 256 - y0)}px">`;
  }
  return `<div class="mapa-fijo" style="width:${ancho}px;height:${alto}px">${img}<i></i><small>© OpenStreetMap</small></div>`;
}

function cambiarIncidente(i, nuevo) {
  if ($('#dlg').open) $('#dlg').close();
  abrirForm({
    titulo: `Pasar a "${NOMBRE_INC[nuevo][0]}"`,
    campos: [{ n: 'nota', l: 'Nota (opcional)', t: 'textarea' }],
    valores: { nota: i.nota },
    guardar: async (v) => { await api('/api/incidentes/' + i.id, 'PUT', { estado: nuevo, nota: v.nota }); if (!$('#s-incidentes').hidden) await verIncidentes(); refrescar(); },
  });
}
const botonesInc = (i) => `${i.estado !== 'en_curso' ? '<button data-e="en_curso">Tomar / en curso</button>' : ''}
  ${i.estado !== 'resuelto' ? '<button class="pri" data-e="resuelto">Marcar resuelto</button>' : '<button data-e="abierto">Reabrir</button>'}`;

// Ficha de un incidente con el punto en el mapa y los agentes que están más cerca.
async function abrirIncidente(id) {
  let i;
  try { i = await api('/api/incidentes/' + id); } catch (e) { alert(e.message); return; }
  const dlg = $('#dlg'), [txt, c] = NOMBRE_INC[i.estado], tel = String(i.telefono || '').replace(/[^\d+]/g, '');
  const cerca = i.lat == null ? [] : (estado?.turnos || []).filter((t) => t.pos?.vigente && EN_CURSO.includes(t.estado))
    .map((t) => ({ t, d: distanciaM(i.lat, i.lng, t.pos.lat, t.pos.lng) })).sort((a, b) => a.d - b.d).slice(0, 3);
  if (dlg.open) dlg.close();
  dlg.innerHTML = `<div class="detalle">
    <div class="fila"><h3>${esc(i.tipo)}</h3><span class="chip" style="--c:${c}">${txt}</span></div>
    <p class="gris" style="margin:2px 0 8px">${esc(i.agente)} (Leg. ${esc(i.legajo)})${tel ? ` · <a href="tel:${esc(tel)}">Llamar</a>` : ''} · ${fechaCorta(i.ts)} ${hora(i.ts)}${i.recibido && i.recibido - i.ts > 180000 ? ` · llegó a las ${hora(i.recibido)}, estaba sin conexión` : ''}</p>
    <p style="margin:0 0 10px">${esc(i.descripcion) || '<span class="gris">Sin descripción</span>'}</p>
    ${i.lat != null ? `<div class="mapa-form" id="mapa-inc"></div>
      <p style="margin:8px 0">📍 ${i.cerca ? `${esc(dondeInc(i)[0].toUpperCase() + dondeInc(i).slice(1))}` : 'Lejos de los puestos cargados'}${i.precision > 50 ? ` <span class="gris">(ubicación aproximada, ±${Math.round(i.precision)} m)</span>` : ''}</p>
      <p style="margin:0"><a href="${linkMapa(i)}" target="_blank" rel="noopener">Abrir en Google Maps</a> · <button class="enlace" style="margin:0" data-copiar>Copiar el enlace del punto</button></p>`
      : '<p class="aviso alerta">Llegó sin ubicación: el celular no tenía señal de GPS. Llamá al agente para confirmar el lugar.</p>'}
    ${cerca.length ? `<p style="margin:12px 0 4px"><b>Agentes más cerca</b></p><ul class="otros" style="margin:0">${cerca.map(({ t, d }) => `<li><span>${esc(t.agente.nombre)} <span class="gris">· ${esc(t.puesto.nombre)}</span></span><b>${metros(d)}</b></li>`).join('')}</ul>` : ''}
    ${i.foto ? `<a href="/fotos/${esc(i.foto)}" target="_blank"><img class="foto-inc" src="/fotos/${esc(i.foto)}" alt="Foto del incidente"></a>` : ''}
    ${i.nota ? `<p class="gris">Nota de ${esc(i.atendio || 'la central')}: ${esc(i.nota)}</p>` : ''}
    <div class="acciones" style="flex-wrap:wrap"><button data-x>Cerrar</button>${botonesInc(i)}</div></div>`;
  $('[data-x]', dlg).onclick = () => dlg.close();
  dlg.querySelectorAll('[data-e]').forEach((b) => { b.onclick = () => cambiarIncidente(i, b.dataset.e); });
  const bc = $('[data-copiar]', dlg); if (bc) bc.onclick = () => copiar(linkMapa(i), bc);
  dlg.showModal();
  if (i.lat != null && window.L) {
    const m = L.map('mapa-inc').setView([i.lat, i.lng], 17);
    L.tileLayer(...CAPA_MAPA).addTo(m);
    L.marker([i.lat, i.lng]).addTo(m);
    if (i.precision > 20) L.circle([i.lat, i.lng], { radius: i.precision, weight: 1, color: '#dc2626', fillOpacity: .08 }).addTo(m);
    for (const { t } of cerca) L.marker([t.pos.lat, t.pos.lng], { icon: L.divIcon({ className: 'ag-caja', iconSize: [30, 30], iconAnchor: [15, 15], html: `<div class="ag" style="background:${ESTADOS[estadoDe(t)][1]}">${esc(iniciales(t.agente.nombre))}</div>` }) }).addTo(m).bindTooltip(esc(t.agente.nombre));
    setTimeout(() => m.invalidateSize(), 50);
    dlg.addEventListener('close', () => m.remove(), { once: true });
  }
}

// Los avisos del celular abren el panel en #incidente-123 o #mensaje-45.
function irA(hash) {
  const m = /^#(incidente|mensaje)-(\d+)$/.exec(hash || '');
  if (!m) return;
  history.replaceState(null, '', location.pathname);
  if (m[1] === 'incidente') abrirIncidente(Number(m[2])); else abrirMensaje(Number(m[2]));
}

// ---------- mensajes de los agentes ----------
const COLOR_MSJ = { retiro: '#dc2626', app: '#d97706', datos: '#d97706', puesto: '#0066ff', sugerencia: '#64748b' };
const tipoMsj = (id) => yo.tiposMensaje?.find((x) => x.id === id) || { id, el: id, urgente: false };
const AVISOS_TXT = { activo: 'avisos activos', inactivo: 'avisos sin activar', bloqueado: 'avisos bloqueados', instalar: 'avisos: falta instalar la app', nodisp: 'sin avisos' };
const mayuscula = (x) => x.charAt(0).toUpperCase() + x.slice(1);
const textoEquipo = (e) => [e.celular, e.navegador, e.bateria != null ? `batería ${e.bateria}%${e.cargando ? ' (cargando)' : ''}` : null, e.senal,
  e.instalada ? 'app instalada' : 'desde el navegador', AVISOS_TXT[e.avisos] || e.avisos, e.gps ? `GPS: ${e.gps}` : null].filter(Boolean).join(' · ');
let msjMarcado = null, quitarMarca = null;
// El mensaje sin resolver que más importa de un turno: primero los urgentes, después el más nuevo.
const mensajePendiente = (t) => (t.mensajes || []).filter((m) => m.estado === 'pendiente')
  .sort((a, b) => tipoMsj(b.tipo).urgente - tipoMsj(a.tipo).urgente || b.ts - a.ts)[0];

let pedidoMensajes = 0;
async function verMensajes() {
  const n = ++pedidoMensajes;
  let lista;
  try { lista = await api('/api/mensajes?estado=' + $('#f-msj').value); } catch (e) { if (n === pedidoMensajes) $('#l-mensajes').innerHTML = `<div class="vacio">${esc(e.message)}</div>`; return []; }
  if (n !== pedidoMensajes) return lista; // llegó tarde: ya se pidió otra lista
  $('#l-mensajes').innerHTML = lista.length ? lista.map((m) => {
    const tp = tipoMsj(m.tipo), tel = String(m.telefono || '').replace(/[^\d+]/g, ''), hecho = m.estado === 'resuelto';
    return `<div class="mensaje${hecho ? ' hecho' : ''}${msjMarcado === m.id ? ' marcado' : ''}" id="msj-${m.id}" style="--c:${COLOR_MSJ[m.tipo] || '#64748b'}">
      <div class="encabezado" style="margin:0"><b>${esc(mayuscula(tp.el))}</b><span class="chip" style="--c:${hecho ? '#15803d' : '#d97706'}">${hecho ? 'Resuelto' : 'Pendiente'}</span></div>
      <div class="gris">${esc(m.agente)} (Leg. ${esc(m.legajo)})${tel ? ` · <a href="tel:${esc(tel)}">Llamar</a>` : ''} · ${fechaCorta(m.ts)} ${hora(m.ts)}${m.recibido && m.recibido - m.ts > 180000 ? ` · llegó a las ${hora(m.recibido)}, estaba sin conexión` : ''}</div>
      ${m.puesto ? `<div class="gris">Turno: ${esc(m.puesto)}, de ${m.hora_inicio} a ${m.hora_fin}</div>` : ''}
      ${m.texto ? `<p style="margin:6px 0">${esc(m.texto)}</p>` : ''}
      ${m.equipo ? `<div class="equipo">📱 ${esc(textoEquipo(m.equipo))}</div>` : ''}
      ${m.respuesta ? `<div class="respuesta"><b>${esc(m.respondio || 'Respuesta')}</b>${m.respondido ? ` · ${fechaCorta(m.respondido)} ${hora(m.respondido)}` : ''}: ${esc(m.respuesta)}</div>` : ''}
      <div class="acciones"><button class="chico" data-resp>${m.respuesta ? 'Responder de nuevo' : 'Responder'}</button><button class="chico${hecho ? '' : ' pri'}" data-res>${hecho ? 'Volver a pendiente' : 'Marcar resuelto'}</button></div>
    </div>`;
  }).join('') : `<div class="vacio">${$('#f-msj').value === 'todos' ? 'Todavía no llegó ningún mensaje.' : 'No hay mensajes pendientes.'}</div>`;
  $('#l-mensajes').querySelectorAll('.mensaje').forEach((d) => {
    const m = lista.find((x) => x.id === Number(d.id.slice(4)));
    $('[data-resp]', d).onclick = () => responderMensaje(m);
    $('[data-res]', d).onclick = async (ev) => {
      ev.target.disabled = true;
      try { await api('/api/mensajes/' + m.id, 'PUT', { resuelto: m.estado !== 'resuelto' }); } catch (x) { alert(x.message); }
      await verMensajes(); refrescar();
    };
  });
  return lista;
}

function responderMensaje(m) {
  abrirForm({
    titulo: `Responder a ${m.agente}`,
    campos: [
      { n: 'respuesta', l: 'Respuesta', t: 'textarea', ayuda: 'Le llega como aviso al celular y la ve en la app, en «Mis mensajes».' },
      { n: 'resuelto', l: 'Después de responder', t: 'select', ops: [['1', 'Dar por resuelto'], ['0', 'Dejarlo pendiente']] },
    ],
    valores: { resuelto: '1' },
    guardar: async (v) => {
      if (!String(v.respuesta || '').trim()) throw new Error('Escribí la respuesta.');
      await api('/api/mensajes/' + m.id, 'PUT', v); await verMensajes(); refrescar();
    },
  });
}

// Desde un aviso o una alerta: abre la solapa y resalta el mensaje.
async function abrirMensaje(id) {
  if ($('#dlg').open) $('#dlg').close();
  msjMarcado = id;
  const tab = $('#tabs [data-t=mensajes]');
  if (!tab.classList.contains('activo')) tab.click(); // la solapa también carga la lista
  let lista = await verMensajes();
  if (!lista.some((x) => x.id === id) && $('#f-msj').value !== 'todos') { $('#f-msj').value = 'todos'; await verMensajes(); }
  $('#msj-' + id)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  clearTimeout(quitarMarca);
  quitarMarca = setTimeout(() => { msjMarcado = null; $('.mensaje.marcado')?.classList.remove('marcado'); }, 6000);
}

// Qué hace el sistema si un agente se aleja: solo avisar (piloto) o cerrar el turno.
function elegirModo() {
  abrirForm({
    titulo: 'Si un agente se aleja del puesto',
    campos: [{ n: 'alejamiento', l: 'Qué hace el sistema', t: 'select', ops: [['avisar', 'Solo avisar (recomendado para el piloto)'], ['cerrar', `Cerrar el turno si no vuelve en ${yo.cfg.margenAlejado} minutos`]],
      ayuda: 'En los dos casos les llega un aviso al agente y a quienes supervisan. Si se cierra el turno, se puede reabrir desde el detalle.' }],
    valores: { alejamiento: estado?.ajustes?.alejamiento || 'avisar' },
    guardar: async (v) => { await api('/api/ajustes', 'PUT', v); await refrescar(); },
  });
}

async function verIncidentes() {
  const lista = await api('/api/incidentes?estado=' + $('#f-inc').value);
  $('#l-incidentes').innerHTML = lista.length ? lista.map((i) => {
    const [txt, c] = NOMBRE_INC[i.estado];
    return `<div class="incidente" data-inc="${i.id}">
      ${i.lat != null ? `<button class="sin-borde" data-ver aria-label="Ver el incidente en el mapa">${mapaFijo(i.lat, i.lng)}</button>` : '<div class="mapa-fijo vacia">Sin ubicación</div>'}
      ${i.foto ? `<a href="/fotos/${esc(i.foto)}" target="_blank"><img class="foto" src="/fotos/${esc(i.foto)}" alt="Foto del incidente"></a>` : ''}
      <div class="cuerpo">
        <div class="encabezado" style="margin:0"><b>${esc(i.tipo)}</b><span class="chip" style="--c:${c}">${txt}</span></div>
        <div class="gris">${esc(i.agente)} (Leg. ${esc(i.legajo)}) · ${fechaCorta(i.ts)} ${hora(i.ts)}</div>
        ${i.cerca ? `<div>📍 ${esc(dondeInc(i)[0].toUpperCase() + dondeInc(i).slice(1))}</div>` : ''}
        <p style="margin:6px 0">${esc(i.descripcion) || '<span class="gris">Sin descripción</span>'}</p>
        ${i.nota ? `<div class="gris">Nota de ${esc(i.atendio || 'la central')}: ${esc(i.nota)}</div>` : ''}
        <div class="acciones"><button class="chico" data-ver>Ver el detalle</button>${botonesInc(i)}</div>
      </div></div>`;
  }).join('') : '<div class="vacio">No hay incidentes.</div>';
  $('#l-incidentes').querySelectorAll('.incidente').forEach((d) => {
    const i = lista.find((x) => x.id === Number(d.dataset.inc));
    d.querySelectorAll('[data-ver]').forEach((b) => { b.onclick = () => abrirIncidente(i.id); });
    d.querySelectorAll('[data-e]').forEach((b) => { b.classList.add('chico'); b.onclick = () => cambiarIncidente(i, b.dataset.e); });
  });
}

// ---------- formulario genérico ----------
function campoHTML(c, v) {
  const val = v[c.n] ?? c.def ?? '';
  const req = c.req ? 'required' : '';
  let ctl;
  if (c.t === 'select') ctl = `<select name="${c.n}" ${req}>${c.ops.map(([k, txt]) => `<option value="${esc(k)}" ${String(k) === String(val) ? 'selected' : ''}>${esc(txt)}</option>`).join('')}</select>`;
  else if (c.t === 'textarea') ctl = `<textarea name="${c.n}" rows="3">${esc(val)}</textarea>`;
  else if (c.t === 'dias') ctl = `<div class="dias">${[1, 2, 3, 4, 5, 6, 0].map((d) => `<label><input type="checkbox" name="${c.n}" value="${d}" ${String(val).includes(d) ? 'checked' : ''}>${DIAS[d]}</label>`).join('')}</div>`;
  else if (c.t === 'mapa') ctl = `<div class="mapa-form" id="mapa-form"></div><input type="hidden" name="lat" value="${esc(v.lat ?? '')}"><input type="hidden" name="lng" value="${esc(v.lng ?? '')}">`;
  else ctl = `<input name="${c.n}" type="${c.t || 'text'}" value="${esc(val)}" ${req} ${c.attrs || ''}>`;
  return `<div data-campo="${c.n}"><label>${esc(c.l)}</label>${ctl}${c.ayuda ? `<p class="ayuda">${esc(c.ayuda)}</p>` : ''}</div>`;
}

function abrirForm({ titulo, campos, valores = {}, guardar, borrar, preguntaBorrar = '¿Quitar esta asignación?', despues, extras = [] }) {
  const dlg = $('#dlg');
  dlg.innerHTML = `<form><h3>${esc(titulo)}</h3>${campos.map((c) => campoHTML(c, valores)).join('')}
    ${extras.map((x, i) => `<button type="button" class="enlace" data-extra="${i}">${esc(x.texto)}</button>`).join('')}
    <p class="err"></p><div class="acciones">${borrar ? '<button type="button" class="peligro" data-b style="margin-right:auto">Quitar</button>' : ''}<button type="button" data-x>Cancelar</button><button class="pri">Guardar</button></div></form>`;
  const form = $('form', dlg);
  $('[data-x]', dlg).onclick = () => dlg.close();
  if (borrar) $('[data-b]', dlg).onclick = async () => {
    if (!confirm(preguntaBorrar)) return;
    try { await borrar(); dlg.close(); } catch (err) { $('.err', form).textContent = err.message; }
  };
  dlg.querySelectorAll('[data-extra]').forEach((b) => {
    b.onclick = async () => { try { await extras[b.dataset.extra].accion(); } catch (err) { $('.err', form).textContent = err.message; } };
  });
  despues?.(form);
  form.onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(form), v = {};
    for (const c of campos) {
      if (c.t === 'dias') v[c.n] = fd.getAll(c.n).join('');
      else if (c.t === 'mapa') { v.lat = fd.get('lat'); v.lng = fd.get('lng'); }
      else v[c.n] = fd.get(c.n);
    }
    const btn = $('button.pri', form);
    btn.disabled = true; $('.err', form).textContent = '';
    try { await guardar(v); dlg.close(); } catch (err) { $('.err', form).textContent = err.message; }
    btn.disabled = false;
  };
  dlg.showModal();

  if (campos.some((c) => c.t === 'mapa') && window.L) {
    const tiene = valores.lat != null;
    const m = L.map('mapa-form').setView(tiene ? [valores.lat, valores.lng] : CENTRO_SMT, tiene ? 17 : 14);
    L.tileLayer(...CAPA_MAPA).addTo(m);
    let marca = null, circulo = null;
    const radio = () => Number(form.elements.radio?.value) || 80;
    const poner = (ll) => {
      marca?.remove(); circulo?.remove();
      marca = L.marker(ll).addTo(m);
      circulo = L.circle(ll, { radius: radio(), color: '#0066ff', fillOpacity: .15 }).addTo(m);
      form.elements.lat.value = ll.lat.toFixed(6); form.elements.lng.value = ll.lng.toFixed(6);
    };
    if (tiene) poner(L.latLng(valores.lat, valores.lng));
    m.on('click', (e) => poner(e.latlng));
    form.elements.radio?.addEventListener('input', () => circulo?.setRadius(radio()));
    setTimeout(() => m.invalidateSize(), 50);
    dlg.addEventListener('close', () => m.remove(), { once: true });
  }
}

const tabla = (cols, filas) => filas.length
  ? `<table class="tabla"><thead><tr>${cols.map((c) => `<th>${c}</th>`).join('')}</tr></thead><tbody>${filas.join('')}</tbody></table>`
  : '<div class="vacio">Todavía no hay nada cargado.</div>';

// ---------- puestos ----------
const camposPuesto = (edicion) => [
  { n: 'nombre', l: 'Nombre', req: true },
  { n: 'direccion', l: 'Dirección / referencia' },
  { n: 'tipo', l: 'Tipo', t: 'select', ops: [['fijo', 'Fijo (se cubre siempre)'], ['variable', 'Variable (operativos, eventos)']] },
  { n: 'radio', l: 'Radio para fichar (metros)', t: 'number', def: 80, req: true, attrs: 'min="20" max="1000"' },
  { n: 'ubic', l: 'Ubicación', t: 'mapa', ayuda: 'Hacé clic en el mapa para marcar el punto exacto del puesto.' },
  ...(edicion ? [{ n: 'activo', l: 'Estado', t: 'select', ops: [['1', 'Activo'], ['0', 'Inactivo']] }] : []),
];

async function verPuestos() {
  puestos = await api('/api/puestos');
  $('#l-puestos').innerHTML = tabla(['Puesto', 'Dirección', 'Tipo', 'Radio', ''], puestos.map((p) =>
    `<tr class="${p.activo ? '' : 'inactivo'}"><td><b>${esc(p.nombre)}</b>${p.activo ? '' : ' (inactivo)'}</td><td>${esc(p.direccion)}</td>
     <td>${p.tipo === 'fijo' ? 'Fijo' : 'Variable'}</td><td>${p.radio} m</td>
     <td class="acc"><button class="chico" data-p="${p.id}">Editar</button></td></tr>`));
  $('#l-puestos').querySelectorAll('[data-p]').forEach((b) => {
    b.onclick = () => {
      const p = puestos.find((x) => x.id === Number(b.dataset.p));
      abrirForm({ titulo: 'Editar puesto', campos: camposPuesto(true), valores: p,
        guardar: async (v) => { await api('/api/puestos/' + p.id, 'PUT', v); await verPuestos(); refrescar(); } });
    };
  });
}

// ---------- personal ----------
// Las cuentas (email y contraseña) viven en Supabase Auth. Solo el administrador las crea y las autoriza.
const ROLES = [['agente', 'Agente'], ['supervisor', 'Supervisor'], ['admin', 'Administrador']];
const esAdmin = () => yo.rol === 'admin';
const CAMPOS_PERSONA = [
  { n: 'nombre', l: 'Nombre y apellido', req: true },
  { n: 'rol', l: 'Rol', t: 'select', ops: ROLES },
  { n: 'telefono', l: 'Teléfono (opcional)', t: 'tel', ayuda: 'Sirve para llamar a la persona desde el panel.' },
  { n: 'legajo', l: 'Legajo (opcional)', ayuda: 'Si lo dejás vacío se arma uno a partir del email. Se puede corregir después.' },
];

async function copiar(txt, boton) {
  try { await navigator.clipboard.writeText(txt); } catch {
    const t = Object.assign(document.createElement('textarea'), { value: txt });
    $('#dlg').append(t); t.select(); document.execCommand('copy'); t.remove();
  }
  if (boton) { const antes = boton.textContent; boton.textContent = 'Copiado ✓'; setTimeout(() => { boton.textContent = antes; }, 1800); }
}

// Muestra los datos de ingreso recién creados. Las contraseñas no se guardan en ningún lado: es la única vez que se ven.
// lista: [{ nombre, email, clave, ok, error }]
function mostrarAcceso(lista, { titulo, agenteId } = {}) {
  const dlg = $('#dlg'), sitio = location.origin;
  const bien = lista.filter((x) => x.ok !== false), mal = lista.filter((x) => x.ok === false);
  const uno = lista.length === 1 && bien.length === 1 ? bien[0] : null;
  const mensaje = (x) => `Tránsito SMT · datos de ingreso\nPágina: ${sitio}\nUsuario: ${x.email}\nContraseña: ${x.clave}\nDespués podés cambiar la contraseña con el botón de la llave.`;
  dlg.innerHTML = `<div class="acceso"><h3>${esc(titulo || (uno ? 'Usuario creado' : `${bien.length} usuario(s) creado(s)`))}</h3>
    ${uno ? `<p class="gris">Pasale estos datos a <b>${esc(uno.nombre)}</b>:</p>
      <dl class="credencial"><dt>Página</dt><dd>${esc(sitio)}</dd><dt>Usuario</dt><dd>${esc(uno.email)}</dd><dt>Contraseña</dt><dd><code>${esc(uno.clave)}</code></dd></dl>`
    : bien.length ? `<div class="envoltura" style="max-height:40vh;overflow:auto">${tabla(['Nombre', 'Usuario', 'Contraseña'], bien.map((x) => `<tr><td>${esc(x.nombre)}</td><td>${esc(x.email)}</td><td><code>${esc(x.clave)}</code></td></tr>`))}</div>` : ''}
    ${mal.length ? `<div class="aviso mal" style="margin-top:12px"><b>${mal.length} no se pudieron crear:</b><ul style="margin:6px 0 0;padding-left:18px">${mal.map((x) => `<li>${esc(x.nombre || x.email || '(sin nombre)')}: ${esc(x.error)}</li>`).join('')}</ul></div>` : ''}
    ${bien.length ? '<p class="aviso info" style="margin-top:12px">Guardá o enviá estos datos ahora: por seguridad, las contraseñas no se vuelven a mostrar. Si se pierde una, se genera otra desde Editar.</p>' : ''}
    <div class="acciones">
      ${bien.length ? `<button data-copiar>${uno ? 'Copiar datos' : 'Copiar todo'}</button>` : ''}
      ${uno && navigator.share ? '<button data-compartir>Compartir</button>' : ''}
      ${!uno && bien.length ? '<button data-csv>Descargar planilla</button>' : ''}
      ${uno && agenteId ? '<button data-turno>Asignarle un turno</button>' : ''}
      <button class="pri" data-x>Listo</button>
    </div></div>`;
  const todo = uno ? mensaje(uno) : bien.map((x) => [x.nombre, x.email, x.clave].join('\t')).join('\n');
  $('[data-x]', dlg).onclick = () => dlg.close();
  const bc = $('[data-copiar]', dlg); if (bc) bc.onclick = () => copiar(todo, bc);
  const bs = $('[data-compartir]', dlg); if (bs) bs.onclick = () => navigator.share({ text: mensaje(uno) }).catch(() => {});
  const bv = $('[data-csv]', dlg);
  if (bv) bv.onclick = () => {
    const celda = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const csv = '\ufeff' + [['Nombre', 'Usuario', 'Contraseña', 'Página'], ...bien.map((x) => [x.nombre, x.email, x.clave, sitio])].map((f) => f.map(celda).join(';')).join('\r\n');
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([csv], { type: 'text/csv' })), download: 'usuarios-transito.csv' });
    a.click(); URL.revokeObjectURL(a.href);
  };
  const bt = $('[data-turno]', dlg);
  if (bt) bt.onclick = async () => { dlg.close(); $('#tabs [data-t=asignaciones]').click(); await verAsignaciones(); formAsignacion({ agente_id: agenteId, fecha: hoyISO() }); };
  if (!dlg.open) dlg.showModal();
}

function nuevoUsuario() {
  abrirForm({
    titulo: 'Nuevo usuario',
    valores: { rol: 'agente' },
    campos: [
      CAMPOS_PERSONA[0],
      { n: 'email', l: 'Email', t: 'email', req: true, attrs: 'autocomplete="off"', ayuda: 'Es su usuario para ingresar. La contraseña la genera el sistema y te la muestra al guardar.' },
      ...CAMPOS_PERSONA.slice(1),
    ],
    guardar: async (v) => {
      const r = await api('/api/usuarios', 'POST', v);
      await verPersonal();
      setTimeout(() => mostrarAcceso([{ nombre: v.nombre, email: r.email, clave: r.clave }], { agenteId: v.rol === 'agente' ? r.id : null }), 0);
    },
  });
}

// Una persona por línea, con las columnas en cualquier orden razonable: nombre, email, legajo, teléfono.
function leerPersonas(txt) {
  const vistos = new Set();
  return txt.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((linea) => {
    const sep = linea.includes('\t') ? '\t' : linea.includes(';') ? ';' : ',';
    const cols = linea.split(sep).map((c) => c.trim()).filter(Boolean);
    const iE = cols.findIndex((c) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c));
    const email = iE >= 0 ? cols.splice(iE, 1)[0].toLowerCase() : '';
    const [nombre = '', ...resto] = cols;
    let legajo = '', telefono = '';
    if (resto.length >= 2) [legajo, telefono] = resto;
    else if (resto.length === 1) { if (/^\+/.test(resto[0]) || resto[0].replace(/\D/g, '').length >= 10) telefono = resto[0]; else legajo = resto[0]; }
    let error = !nombre ? 'falta el nombre' : !email ? 'falta el email' : vistos.has(email) ? 'email repetido' : '';
    if (!email && /nombre|apellido/i.test(linea)) error = 'encabezado';
    vistos.add(email);
    return { nombre, email, legajo, telefono, error };
  }).filter((x) => x.error !== 'encabezado');
}

function cargarVarios() {
  const dlg = $('#dlg');
  dlg.innerHTML = `<form><h3>Cargar varios agentes</h3>
    <p class="gris" style="margin:0">Pegá una persona por línea con <b>nombre, email, legajo y teléfono</b> (legajo y teléfono son opcionales). Podés copiar las columnas directamente desde Excel.</p>
    <label>Lista de personas</label>
    <textarea name="lista" rows="8" placeholder="Juan Pérez, jperez@ejemplo.com, 1234, 381 555 0000&#10;María Gómez, mgomez@ejemplo.com"></textarea>
    <div id="vista-varios" class="ayuda"></div>
    <p class="err"></p>
    <div class="acciones"><button type="button" data-x>Cancelar</button><button class="pri" disabled>Crear usuarios</button></div></form>`;
  const form = $('form', dlg), btn = $('button.pri', form);
  let personas = [];
  form.elements.lista.oninput = () => {
    personas = leerPersonas(form.elements.lista.value);
    const bien = personas.filter((x) => !x.error), con = personas.filter((x) => x.error);
    btn.disabled = !bien.length; btn.textContent = bien.length ? `Crear ${bien.length} usuario(s)` : 'Crear usuarios';
    $('#vista-varios').innerHTML = personas.length ? `<b>${bien.length}</b> lista(s) para crear${con.length ? ` · <b style="color:#991b1b">${con.length} con problemas</b> (no se van a crear): ${con.map((x) => `${esc(x.nombre || x.email || '?')} (${x.error})`).join(', ')}` : ''}` : '';
  };
  $('[data-x]', dlg).onclick = () => dlg.close();
  form.onsubmit = async (e) => {
    e.preventDefault();
    const bien = personas.filter((x) => !x.error);
    if (bien.length > 60) { $('.err', form).textContent = 'Cargá hasta 60 personas por vez.'; return; }
    btn.disabled = true; btn.textContent = 'Creando… puede tardar un momento';
    try {
      const r = await api('/api/usuarios/lote', 'POST', { personas: bien, rol: 'agente' });
      await verPersonal();
      mostrarAcceso(r.resultados);
    } catch (err) { $('.err', form).textContent = err.message; btn.disabled = false; btn.textContent = 'Reintentar'; }
  };
  dlg.showModal();
}

async function verPersonal() {
  $('#b-usuario').hidden = $('#b-varios').hidden = !esAdmin();
  let pendientes = [];
  [usuarios, pendientes] = await Promise.all([api('/api/usuarios'), esAdmin() ? api('/api/usuarios/pendientes').catch(() => []) : []]);

  const cajaPend = pendientes.length ? `<h3 style="margin:0 0 8px">Cuentas sin autorizar (${pendientes.length})</h3>
    <p class="gris" style="margin:0 0 10px">Existen en Supabase Auth pero todavía no pueden entrar al sistema. Autorizá solo a las personas que reconozcas.</p>
    ${tabla(['Email', 'Creada', ''], pendientes.map((c) => `<tr><td><b>${esc(c.email)}</b>${c.confirmado ? '' : ' <span class="gris">(email sin confirmar)</span>'}</td>
      <td>${c.creado ? fechaCorta(c.creado) + ' ' + hora(c.creado) : '—'}</td>
      <td class="acc"><button class="chico pri" data-c="${esc(c.id)}">Autorizar</button></td></tr>`))}
    <h3 style="margin:22px 0 8px">Usuarios autorizados</h3>` : '';

  $('#l-personal').innerHTML = cajaPend + tabla(['Nombre', 'Email', 'Legajo', 'Rol', 'Teléfono', ''], usuarios.map((u) =>
    `<tr class="${u.activo ? '' : 'inactivo'}"><td><b>${esc(u.nombre)}</b>${u.activo ? '' : ' (inactivo)'}</td>
      <td>${u.con_cuenta ? esc(u.email) : '<span class="gris">sin cuenta de ingreso</span>'}</td><td>${esc(u.legajo)}</td>
      <td>${ROLES.find((r) => r[0] === u.rol)[1]}</td><td>${esc(u.telefono)}</td>
      <td class="acc">${esAdmin() ? `<button class="chico" data-u="${u.id}">Editar</button>` : ''}</td></tr>`));

  $('#l-personal').querySelectorAll('[data-c]').forEach((b) => {
    b.onclick = () => {
      const c = pendientes.find((x) => x.id === b.dataset.c);
      abrirForm({
        titulo: `Autorizar a ${c.email}`, campos: CAMPOS_PERSONA,
        guardar: async (v) => { await api('/api/usuarios', 'POST', { ...v, auth_id: c.id }); await verPersonal(); },
      });
    };
  });
  $('#l-personal').querySelectorAll('[data-u]').forEach((b) => {
    b.onclick = () => {
      const u = usuarios.find((x) => x.id === Number(b.dataset.u));
      abrirForm({
        titulo: `Editar ${u.nombre}`, valores: u,
        campos: [
          ...CAMPOS_PERSONA,
          { n: 'activo', l: 'Estado', t: 'select', ops: [['1', 'Activo'], ['0', 'Inactivo (no puede ingresar)']] },
        ],
        extras: u.con_cuenta ? [{ texto: 'Generar una contraseña nueva', accion: async () => {
          if (!confirm(`Se reemplaza la contraseña de ${u.nombre} y se cierran sus sesiones. ¿Continuar?`)) return;
          const r = await api('/api/usuarios/' + u.id, 'PUT', { ...u, regenerar: true });
          mostrarAcceso([{ nombre: u.nombre, email: r.email, clave: r.clave }], { titulo: 'Contraseña nueva' });
        } }] : [],
        guardar: async (v) => { await api('/api/usuarios/' + u.id, 'PUT', v); await verPersonal(); },
      });
    };
  });
}

// ---------- asignaciones (grilla semanal) ----------
const isoDe = (d) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
const sumarDias = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const lunesDe = (d) => sumarDias(new Date(d.getFullYear(), d.getMonth(), d.getDate()), -((d.getDay() + 6) % 7));
let semana = lunesDe(new Date());

// Horarios habituales: un toque completa "Desde" y "Hasta".
const TURNOS_RAPIDOS = [['Mañana', '07:00', '13:00'], ['Tarde', '13:00', '19:00'], ['Noche', '19:00', '01:00']];

// valores: { id?, agente_id, puesto_id, hora_inicio, hora_fin, fecha, dias, notas }
// Trabaja sobre la semana que se está viendo: se pueden marcar varios días de una vez.
function formAsignacion(valores, titulo) {
  const agentes = usuarios.filter((u) => u.rol === 'agente' && u.activo);
  const edita = !!valores.id;
  const dias = [...Array(7)].map((_, i) => sumarDias(semana, i));
  const fija = edita && !valores.fecha;
  const marcados = new Set(fija ? String(valores.dias || '').split('')
    : dias.filter((d) => isoDe(d) === valores.fecha).map((d) => String(d.getDay())));
  let ultimo = {};
  try { ultimo = JSON.parse(localStorage.getItem('transito-ultimo-turno')) || {}; } catch {}
  const v = { hora_inicio: ultimo.hora_inicio || '07:00', hora_fin: ultimo.hora_fin || '13:00', puesto_id: ultimo.puesto_id, ...valores };
  const agente = agentes.find((u) => u.id === Number(v.agente_id));
  const fijoAgente = !edita && agente; // viene de una celda de la grilla: el agente ya está elegido
  const ops = (lista, val, vacio) => (vacio ? '<option value="">Elegir…</option>' : '') + lista.map(([k, t]) => `<option value="${k}" ${String(k) === String(val) ? 'selected' : ''}>${esc(t)}</option>`).join('');

  const dlg = $('#dlg');
  dlg.innerHTML = `<form class="f-turno"><h3>${esc(titulo || (fijoAgente ? `Turno para ${agente.nombre}` : edita ? 'Editar turno' : 'Nuevo turno'))}</h3>
    ${fijoAgente ? `<input type="hidden" name="agente_id" value="${agente.id}">`
      : `<label>Agente</label><select name="agente_id" required>${ops(agentes.map((u) => [u.id, `${u.nombre} (${u.legajo})`]), v.agente_id, true)}</select>`}
    <label>Puesto</label><select name="puesto_id" required>${ops(puestos.filter((x) => x.activo || x.id === v.puesto_id).map((x) => [x.id, x.nombre]), v.puesto_id, true)}</select>
    <label>Horario</label>
    <div class="chips">${TURNOS_RAPIDOS.map(([n, a, b]) => `<button type="button" data-h="${a}|${b}">${n} <small>${a.slice(0, 2)}–${b.slice(0, 2)}</small></button>`).join('')}</div>
    <div class="dos"><div><label>Desde</label><input type="time" name="hora_inicio" value="${esc(v.hora_inicio)}" required></div>
      <div><label>Hasta</label><input type="time" name="hora_fin" value="${esc(v.hora_fin)}" required></div></div>
    <p class="ayuda" data-cruza hidden>Este turno termina al día siguiente.</p>
    <label>Días</label>
    <div class="dias">${dias.map((d) => `<label><input type="checkbox" name="dia" value="${d.getDay()}" ${marcados.has(String(d.getDay())) ? 'checked' : ''}>${DIAS[d.getDay()]}<small> ${p2(d.getDate())}/${p2(d.getMonth() + 1)}</small></label>`).join('')}</div>
    <label class="tilde"><input type="checkbox" name="fija" ${fija ? 'checked' : ''}> Repetir todas las semanas (turno fijo)</label>
    <details ${v.notas ? 'open' : ''}><summary>Indicaciones para el agente (opcional)</summary><textarea name="notas" rows="2">${esc(v.notas || '')}</textarea></details>
    <p class="err"></p>
    <div class="acciones">${edita ? '<button type="button" class="peligro" data-b style="margin-right:auto">Quitar</button>' : ''}<button type="button" data-x>Cancelar</button><button class="pri">Guardar</button></div></form>`;
  const form = $('form', dlg), el = form.elements, err = $('.err', form), btn = $('button.pri', form);
  const pintar = () => {
    form.classList.toggle('fija', el.fija.checked);
    $('[data-cruza]', form).hidden = !(el.hora_inicio.value && el.hora_fin.value && el.hora_fin.value < el.hora_inicio.value);
    form.querySelectorAll('[data-h]').forEach((b) => b.classList.toggle('activo', b.dataset.h === `${el.hora_inicio.value}|${el.hora_fin.value}`));
    const n = form.querySelectorAll('[name=dia]:checked').length;
    btn.textContent = !edita && !el.fija.checked && n > 1 ? `Guardar ${n} turnos` : 'Guardar';
  };
  form.querySelectorAll('[data-h]').forEach((b) => { b.onclick = () => { [el.hora_inicio.value, el.hora_fin.value] = b.dataset.h.split('|'); pintar(); }; });
  form.oninput = pintar; pintar();
  $('[data-x]', dlg).onclick = () => dlg.close();
  const listo = async () => { dlg.close(); await verAsignaciones(); refrescar(); };
  if (edita) $('[data-b]', dlg).onclick = async () => {
    if (!confirm('¿Quitar este turno?')) return;
    try { await api('/api/asignaciones/' + valores.id, 'DELETE'); await listo(); } catch (x) { err.textContent = x.message; }
  };
  form.onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(form), elegidos = fd.getAll('dia');
    if (!elegidos.length) { err.textContent = 'Elegí al menos un día.'; return; }
    const base = { agente_id: fd.get('agente_id'), puesto_id: fd.get('puesto_id'), hora_inicio: fd.get('hora_inicio'), hora_fin: fd.get('hora_fin'), notas: fd.get('notas') };
    // Turno fijo: un solo registro con los días de la semana. Si no, un turno por cada día marcado.
    const cuerpos = el.fija.checked ? [{ ...base, fecha: '', dias: elegidos.join('') }]
      : elegidos.map((d) => ({ ...base, dias: '', fecha: isoDe(dias.find((x) => String(x.getDay()) === d)) }));
    btn.disabled = true; err.textContent = '';
    try {
      for (const [i, c] of cuerpos.entries()) await api(edita && i === 0 ? '/api/asignaciones/' + valores.id : '/api/asignaciones', edita && i === 0 ? 'PUT' : 'POST', c);
      localStorage.setItem('transito-ultimo-turno', JSON.stringify({ puesto_id: base.puesto_id, hora_inicio: base.hora_inicio, hora_fin: base.hora_fin }));
      await listo();
    } catch (x) { err.textContent = x.message; btn.disabled = false; }
  };
  dlg.showModal();
}

async function verAsignaciones() {
  [asignaciones, puestos, usuarios] = await Promise.all([api('/api/asignaciones?semana=' + isoDe(semana)), api('/api/puestos'), api('/api/usuarios')]);
  const dias = [...Array(7)].map((_, i) => sumarDias(semana, i));
  const agentes = usuarios.filter((u) => u.rol === 'agente' && u.activo);
  const hoy = hoyISO();
  const nav = `<div class="semana">
      <button class="chico" data-s="-1" aria-label="Semana anterior">◀</button>
      <b>Semana del ${p2(dias[0].getDate())}/${p2(dias[0].getMonth() + 1)} al ${p2(dias[6].getDate())}/${p2(dias[6].getMonth() + 1)}</b>
      <button class="chico" data-s="1" aria-label="Semana siguiente">▶</button>
      <button class="chico" data-s="0">Esta semana</button>
      <button class="chico" id="b-copiar" style="margin-left:auto">Copiar turnos de la semana anterior</button>
    </div>`;

  let cuerpo;
  if (!puestos.some((x) => x.activo)) cuerpo = '<div class="vacio">Primero cargá al menos un puesto en la solapa <b>Puestos</b>.</div>';
  else if (!agentes.length) cuerpo = '<div class="vacio">Primero cargá agentes en la solapa <b>Personal</b>.</div>';
  else {
    cuerpo = `<div class="envoltura"><table class="tabla grilla"><thead><tr><th>Agente</th>${dias.map((d) =>
      `<th class="${isoDe(d) === hoy ? 'hoy' : ''}">${DIAS[d.getDay()]} ${p2(d.getDate())}/${p2(d.getMonth() + 1)}</th>`).join('')}</tr></thead><tbody>${agentes.map((ag) =>
      `<tr><td><b>${esc(ag.nombre)}</b><br><span class="gris">${esc(ag.legajo)}</span></td>${dias.map((d) => {
        const f = isoDe(d), ds = String(d.getDay());
        const suyos = asignaciones.filter((a) => a.agente_id === ag.id && (a.fecha === f || (!a.fecha && a.dias.includes(ds))));
        return `<td class="${f === hoy ? 'hoy' : ''}">${suyos.map((a) =>
          `<button class="turnito ${a.fecha ? '' : 'fijo'}" data-a="${a.id}" title="${a.fecha ? 'Solo este día' : 'Turno fijo: se repite todas las semanas'}"><b>${a.hora_inicio}–${a.hora_fin}</b>${a.fecha ? '' : ' ↻'}<br>${esc(a.puesto)}</button>`).join('')}<button class="mas" data-n="${ag.id}|${f}|${ds}" aria-label="Agregar turno a ${esc(ag.nombre)} el ${f}">+</button></td>`;
      }).join('')}</tr>`).join('')}</tbody></table></div>
      <p class="ayuda">Tocá <b>+</b> para agregar un turno o tocá un turno para editarlo o quitarlo. Los marcados con ↻ son fijos y se repiten todas las semanas.</p>`;
  }
  const caja = $('#l-asignaciones');
  caja.innerHTML = nav + cuerpo;
  caja.querySelectorAll('[data-s]').forEach((b) => { b.onclick = () => { semana = b.dataset.s === '0' ? lunesDe(new Date()) : sumarDias(semana, 7 * Number(b.dataset.s)); verAsignaciones(); }; });
  caja.querySelectorAll('[data-a]').forEach((b) => { b.onclick = () => formAsignacion(asignaciones.find((x) => x.id === Number(b.dataset.a))); });
  caja.querySelectorAll('[data-n]').forEach((b) => {
    b.onclick = () => { const [agente_id, fecha, ds] = b.dataset.n.split('|'); formAsignacion({ agente_id, fecha }); };
  });
  $('#b-copiar').onclick = async () => {
    if (!confirm('Se copian a esta semana los turnos de un solo día de la semana anterior. Los fijos (↻) ya se repiten solos. ¿Continuar?')) return;
    const r = await api('/api/asignaciones/copiar-semana', 'POST', { desde: isoDe(sumarDias(semana, -7)), hacia: isoDe(semana) });
    alert(r.encontradas ? `Se copiaron ${r.copiadas} turno(s).${r.copiadas < r.encontradas ? ' El resto ya estaba cargado.' : ''}` : 'La semana anterior no tiene turnos de un solo día para copiar.');
    verAsignaciones(); refrescar();
  };
}

// ---------- sugerencias con IA ----------
let esperaSug = null;
const MOTIVOS_REF = [['clases', 'Escuela en época de clases'], ['evento', 'Evento'], ['obra', 'Obra o corte'], ['otro', 'Otro']];
const PRIORIDAD = { alta: ['Prioridad alta', '#dc2626'], media: ['Prioridad media', '#d97706'], baja: ['Prioridad baja', '#64748b'] };
const diasTxt = (dias) => ({ 12345: 'Lunes a viernes', '0123456': 'Todos los días', '06': 'Sábados y domingos' }[dias] || [1, 2, 3, 4, 5, 6, 0].filter((d) => dias.includes(d)).map((d) => DIAS[d]).join(', '));
const diaMes = (iso) => { const d = new Date(`${iso}T12:00:00`); return `${DIAS[d.getDay()]} ${d.getDate()}/${d.getMonth() + 1}`; };

async function verSugerencias() {
  clearTimeout(esperaSug);
  let s;
  [s, puestos, usuarios] = await Promise.all([api('/api/sugerencias?semana=' + isoDe(semana)), api('/api/puestos'), api('/api/usuarios')]);
  if ($('#s-sugerencias').hidden) return;
  const fin = sumarDias(semana, 6), pasada = isoDe(fin) < hoyISO(), agentes = usuarios.filter((u) => u.rol === 'agente' && u.activo);
  const btn = $('#b-sugerir');
  btn.disabled = s.generando || pasada || !yo.asistente;
  btn.textContent = s.generando ? 'Preparando…' : s.generado ? 'Pedir de nuevo' : 'Pedir sugerencias a la IA';

  const tarjeta = (x) => {
    const [txt, c] = PRIORIDAD[x.prioridad], hecha = x.estado === 'aceptada';
    return `<div class="sugerencia ${hecha ? 'hecha' : ''}" style="--c:${c}" data-id="${x.id}">
      ${x.lat != null ? mapaFijo(x.lat, x.lng, 180, 120) : ''}
      <div class="cuerpo">
        <div class="fila"><b>${esc(x.nombre)}${x.refuerzo && x.refuerzo !== x.nombre ? ` <span class="gris">(por ${esc(x.refuerzo)})</span>` : ''}</b>${hecha ? '<span class="chip" style="--c:#15803d">Turnos creados</span>' : `<span class="chip" style="--c:${c}">${txt}</span>`}</div>
        <div><b>${x.hora_inicio}–${x.hora_fin}</b> · ${x.fechas.map(diaMes).join(', ')}</div>
        <p>${esc(x.motivo)}</p>
        ${hecha ? '' : !x.puesto_id ? `<p class="gris">Todavía no hay un puesto en este lugar.</p><div class="acciones"><button class="chico pri" data-puesto>Crear el puesto</button><button class="chico" data-no>Descartar</button></div>`
          : `<div class="acciones"><select data-agente aria-label="Agente"><option value="">Elegí el agente…</option>${agentes.map((u) => `<option value="${u.id}" ${u.id === x.agente_id ? 'selected' : ''}>${esc(u.nombre)}${u.id === x.agente_id ? ' (sugerido)' : ''}</option>`).join('')}</select>
             <button class="chico pri" data-si>${x.fechas.length > 1 ? `Crear ${x.fechas.length} turnos` : 'Crear el turno'}</button><button class="chico" data-no>Descartar</button></div>`}
        <p class="err"></p>
      </div></div>`;
  };
  $('#l-sugerencias').innerHTML = `<div class="semana">
      <button class="chico" data-s="-1" aria-label="Semana anterior">◀</button><b>Semana del ${p2(semana.getDate())}/${p2(semana.getMonth() + 1)} al ${p2(fin.getDate())}/${p2(fin.getMonth() + 1)}</b>
      <button class="chico" data-s="1" aria-label="Semana siguiente">▶</button><button class="chico" data-s="0">Esta semana</button></div>
    ${s.generando ? '<div class="aviso info">La IA está revisando los turnos, los incidentes y los lugares a reforzar. Puede tardar un minuto; podés seguir usando el panel.</div>' : ''}
    ${s.error ? `<div class="aviso mal">${esc(s.error)}</div>` : ''}
    ${!yo.asistente ? '<div class="aviso alerta">Falta cargar la clave de OpenRouter en el servidor.</div>' : ''}
    ${s.resumen && !s.generando ? `<p style="margin:0 0 12px">${esc(s.resumen)}</p>` : ''}
    ${s.lista.map(tarjeta).join('')}
    ${!s.lista.length && !s.generando ? `<div class="vacio">${pasada ? 'Esa semana ya pasó.' : s.generado ? 'La IA no encontró refuerzos para proponer esta semana.' : 'Pedí sugerencias para esta semana y acá vas a ver qué puestos conviene reforzar, cuándo y por qué.'}</div>` : ''}
    <p class="ayuda">Para esto se miran las últimas ${s.semanas} semanas: <b>${s.base.turnos}</b> turno(s) trabajado(s), <b>${s.base.incidentes}</b> incidente(s) con ubicación y <b>${s.base.decisiones}</b> sugerencia(s) que ya aceptaste o descartaste. Cuanto más se use, mejor sugiere. A la IA no se le envían nombres ni legajos. Nada se carga hasta que lo aceptás.</p>`;

  const caja = $('#l-sugerencias');
  caja.querySelectorAll('[data-s]').forEach((b) => { b.onclick = () => { semana = b.dataset.s === '0' ? lunesDe(new Date()) : sumarDias(semana, 7 * Number(b.dataset.s)); verSugerencias(); }; });
  caja.querySelectorAll('.sugerencia').forEach((d) => {
    const x = s.lista.find((y) => y.id === Number(d.dataset.id)), err = $('.err', d);
    const decidir = async (cuerpo) => {
      d.querySelectorAll('button').forEach((b) => { b.disabled = true; });
      try { await api('/api/sugerencias/' + x.id, 'PUT', cuerpo); await verSugerencias(); refrescar(); } catch (e) { err.textContent = e.message; d.querySelectorAll('button').forEach((b) => { b.disabled = false; }); }
    };
    const si = $('[data-si]', d), no = $('[data-no]', d), np = $('[data-puesto]', d);
    if (si) si.onclick = () => { const a = $('[data-agente]', d).value; if (!a) { err.textContent = 'Elegí quién va a ese puesto.'; return; } decidir({ accion: 'aceptar', agente_id: a }); };
    if (no) no.onclick = () => decidir({ accion: 'descartar' });
    if (np) np.onclick = () => abrirForm({ titulo: 'Nuevo puesto', campos: camposPuesto(false), valores: { nombre: x.lugar[0] === 'Z' ? '' : x.nombre, tipo: 'variable', ...(x.lat != null ? { lat: x.lat, lng: x.lng } : {}) },
      guardar: async (v) => { const r = await api('/api/puestos', 'POST', v); await api('/api/sugerencias/' + x.id, 'PUT', { accion: 'puesto', puesto_id: r.id }); await verSugerencias(); refrescar(); } });
  });

  $('#l-refuerzos').innerHTML = s.refuerzos.length ? tabla(['Lugar', 'Por qué', 'Cuándo', 'Horario', ''], s.refuerzos.map((x) => `<tr><td><b>${esc(x.nombre)}</b>${x.lat == null ? '<br><small class="gris">Sin punto en el mapa</small>' : ''}${x.nota ? `<br><small class="gris">${esc(x.nota)}</small>` : ''}</td>
      <td>${MOTIVOS_REF.find((m) => m[0] === x.motivo)?.[1] || 'Otro'}</td><td>${diasTxt(x.dias)}${x.desde || x.hasta ? `<br><small class="gris">${x.desde ? `desde el ${x.desde.split('-').reverse().join('/')}` : ''}${x.hasta ? ` hasta el ${x.hasta.split('-').reverse().join('/')}` : ''}</small>` : ''}</td>
      <td>${x.hora_inicio}–${x.hora_fin}</td><td class="acc"><button class="chico" data-r="${x.id}">Editar</button></td></tr>`))
    : '<div class="vacio">Todavía no hay lugares cargados. Empezá por las escuelas con más movimiento a la entrada y a la salida.</div>';
  $('#l-refuerzos').querySelectorAll('[data-r]').forEach((b) => { b.onclick = () => formRefuerzo(s.refuerzos.find((x) => x.id === Number(b.dataset.r))); });
  if (s.generando) esperaSug = setTimeout(() => { if (!$('#s-sugerencias').hidden) verSugerencias(); }, 3000);
}

function formRefuerzo(x) {
  abrirForm({
    titulo: x ? 'Editar lugar a reforzar' : 'Lugar a reforzar', valores: x || { motivo: 'clases', dias: '12345' },
    campos: [
      { n: 'nombre', l: 'Lugar', req: true, attrs: 'placeholder="Escuela, plaza, esquina…"' },
      { n: 'motivo', l: 'Por qué', t: 'select', ops: MOTIVOS_REF },
      { n: 'dias', l: 'Días', t: 'dias' },
      { n: 'hora_inicio', l: 'Desde las', t: 'time', req: true, def: '12:00' }, { n: 'hora_fin', l: 'Hasta las', t: 'time', req: true, def: '13:30' },
      { n: 'desde', l: 'Desde el día (opcional)', t: 'date', ayuda: 'Para clases: el primer día del ciclo lectivo.' }, { n: 'hasta', l: 'Hasta el día (opcional)', t: 'date' },
      { n: 'ubic', l: 'Ubicación (recomendado)', t: 'mapa', ayuda: 'Hacé clic en el mapa para marcar el lugar.' },
      { n: 'nota', l: 'Nota (opcional)', t: 'textarea' },
    ],
    guardar: async (v) => { await api('/api/refuerzos' + (x ? '/' + x.id : ''), x ? 'PUT' : 'POST', v); await verSugerencias(); },
    borrar: x ? async () => { await api('/api/refuerzos/' + x.id, 'DELETE'); await verSugerencias(); } : null,
    preguntaBorrar: '¿Quitar este lugar de la lista?',
  });
}

async function pedirSugerencias() {
  $('#b-sugerir').disabled = true;
  try { await api('/api/sugerencias', 'POST', { semana: isoDe(semana) }); } catch (e) { alert(e.message); }
  verSugerencias();
}

// ---------- historial ----------
async function verHistorial() {
  const lista = await api('/api/fichajes?fecha=' + $('#f-hist').value);
  const tipos = { entrada: 'Entrada', confirmacion: 'Confirmación', salida: 'Salida', cierre: 'Cierre automático', reapertura: 'Reapertura' };
  $('#l-historial').innerHTML = tabla(['Hora', 'Agente', 'Puesto', 'Fichaje', 'Distancia', 'Resultado'], lista.map((f) =>
    `<tr><td>${hora(f.ts)}</td><td><b>${esc(f.agente)}</b> <span class="gris">${esc(f.legajo)}</span></td><td>${esc(f.puesto)}</td><td>${tipos[f.tipo]}${f.nota ? `<br><small class="gris">${esc(f.nota)}</small>` : ''}${f.recibido && f.recibido - f.ts > 180000 ? `<br><small class="gris">Sin conexión: llegó a las ${hora(f.recibido)}</small>` : ''}</td>
     <td>${metros(f.distancia)}</td><td>${f.tipo === 'reapertura' ? '' : f.dentro ? '<span class="chip" style="--c:#15803d">En el puesto</span>' : '<span class="chip" style="--c:#dc2626">Fuera del radio</span>'}</td></tr>`));
}

// ---------- asistente ----------
let charla = [], pensando = false;
const SUGERENCIAS = ['¿Quién necesita atención ahora?', 'Resumen del servicio de hoy', '¿Qué puestos están sin cubrir?', 'Redactá el parte del turno', 'Incidentes pendientes'];

function pintarCharla() {
  const caja = $('#a-mensajes');
  caja.innerHTML = charla.map((m) => `<div class="msg ${m.rol}">${esc(m.texto)}</div>`).join('') + (pensando ? '<div class="msg asistente gris">Pensando…</div>' : '');
  caja.scrollTop = caja.scrollHeight;
  $('#a-sugerencias').hidden = charla.length > 0;
  $('#a-enviar').disabled = pensando || !yo.asistente;
}

async function preguntar(texto) {
  texto = texto.trim();
  if (!texto || pensando) return;
  charla.push({ rol: 'usuario', texto });
  pensando = true; pintarCharla();
  try {
    const r = await api('/api/asistente', 'POST', { mensajes: charla.filter((m) => m.rol !== 'error') });
    charla.push({ rol: 'asistente', texto: r.texto });
  } catch (e) { charla.push({ rol: 'error', texto: e.message }); }
  pensando = false; pintarCharla();
}

function verAsistente() {
  if (!yo.asistente) $('#a-intro').innerHTML = '<b>El asistente todavía no está activo:</b> falta cargar la clave de OpenRouter en el servidor.';
  $('#a-sugerencias').innerHTML = SUGERENCIAS.map((s) => `<button type="button" class="chico">${esc(s)}</button>`).join('');
  $('#a-sugerencias').querySelectorAll('button').forEach((b) => { b.disabled = !yo.asistente; b.onclick = () => preguntar(b.textContent); });
  $('#a-form').onsubmit = (e) => { e.preventDefault(); const t = $('#a-texto'); preguntar(t.value); t.value = ''; };
  $('#a-texto').onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#a-form').requestSubmit(); } };
  $('#a-limpiar').onclick = () => { charla = []; pintarCharla(); };
  pintarCharla();
}

// ---------- avisos push en este dispositivo ----------
async function pintarPush() {
  const b = $('#b-push');
  const e = await pushEstado(yo.push).catch(() => 'nodisp');
  b.hidden = e === 'nodisp' || e === 'instalar';
  b.disabled = e === 'bloqueado';
  b.innerHTML = e === 'activo' ? '🔔<span> Avisos: sí</span>' : e === 'bloqueado' ? '🔕<span> Avisos bloqueados</span>' : '🔔<span> Activar avisos</span>';
  b.setAttribute('aria-label', e === 'activo' ? 'Avisos activados' : e === 'bloqueado' ? 'Avisos bloqueados' : 'Activar avisos');
  b.title = e === 'activo' ? 'Este dispositivo recibe un aviso cuando un agente queda ausente, se aleja, no confirma o entra un incidente. Tocá para desactivarlo.'
    : e === 'bloqueado' ? 'Las notificaciones están bloqueadas para esta página. Se habilitan desde los permisos del navegador.'
    : 'Recibí un aviso en este dispositivo cuando un agente queda ausente, se aleja, no confirma o entra un incidente, aunque el panel esté cerrado.';
  b.onclick = async () => {
    try {
      if (e === 'activo') { if (!confirm('¿Dejar de recibir avisos en este dispositivo?')) return; await pushDesactivar(); }
      else { await pushActivar(yo.push); await api('/api/push/prueba', 'POST').catch(() => {}); }
    } catch (x) { alert(x.message); }
    pintarPush();
  };
}

// ---------- arranque ----------
const VISTAS = { vivo: () => { pintarVivo(); mapa?.invalidateSize(); }, incidentes: verIncidentes, mensajes: verMensajes, asignaciones: verAsignaciones, sugerencias: verSugerencias, puestos: verPuestos, personal: verPersonal, historial: verHistorial, asistente: verAsistente };

(async () => {
  yo = await api('/api/yo');
  if (yo.rol === 'agente') { location.href = '/agente.html'; return; }
  $('#quien').innerHTML = `<span>${esc(yo.nombre)} · </span>${yo.rol === 'admin' ? 'Administrador' : 'Supervisor'}`;

  $('#tabs').querySelectorAll('button').forEach((b) => {
    b.onclick = () => {
      const antes = $('#tabs .activo');
      antes.classList.remove('activo'); antes.removeAttribute('aria-current');
      b.classList.add('activo'); b.setAttribute('aria-current', 'page');
      b.scrollIntoView({ block: 'nearest', inline: 'center' });
      for (const s of document.querySelectorAll('main > section')) s.hidden = s.id !== 's-' + b.dataset.t;
      VISTAS[b.dataset.t]();
    };
  });
  pintarPush();
  // Menú y lista plegables: se recuerda la elección en este navegador.
  const ajustar = () => {
    $('.panel').classList.toggle('angosto', menuAngosto);
    $('#s-vivo').classList.toggle('sin-lista', sinLista);
    setTimeout(() => mapa?.invalidateSize(), 0);
  };
  $('#tabs').querySelectorAll('button').forEach((b) => { b.title = b.querySelector('span').textContent; });
  $('#b-menu').onclick = () => { menuAngosto = !menuAngosto; localStorage.setItem('transito-menu', menuAngosto ? 'angosto' : 'ancho'); ajustar(); };
  $('#b-lista').onclick = () => { sinLista = !sinLista; localStorage.setItem('transito-lista', sinLista ? 'no' : 'si'); ajustar(); pintarVivo(); };
  $('#b-encuadrar').onclick = encuadrar;
  $('#f-agente').onchange = (e) => elegirAgente(Number(e.target.value));
  $('#capas').querySelectorAll('[data-capa]').forEach((c) => {
    c.checked = capasVer[c.dataset.capa];
    c.onchange = () => { capasVer[c.dataset.capa] = c.checked; localStorage.setItem('transito-capas', JSON.stringify(capasVer)); pintarMapa(); };
  });
  document.addEventListener('click', (e) => { if (!e.target.closest('#capas')) $('#capas').open = false; });
  ajustar();
  $('#buscar').oninput = (e) => { busqueda = e.target.value; pintarVivo(); };
  $('#b-sonido').onclick = () => { sonido = !sonido; localStorage.setItem('transito-sonido', sonido ? 'si' : 'no'); pintarVivo(); bip(); };
  $('#f-inc').onchange = verIncidentes;
  $('#f-msj').onchange = verMensajes;
  $('#f-hist').value = hoyISO();
  $('#f-hist').onchange = verHistorial;
  $('#b-puesto').onclick = () => abrirForm({ titulo: 'Nuevo puesto', campos: camposPuesto(false),
    guardar: async (v) => { await api('/api/puestos', 'POST', v); await verPuestos(); refrescar(); } });
  $('#b-sugerir').onclick = pedirSugerencias;
  $('#b-refuerzo').onclick = () => formRefuerzo();
  $('#b-usuario').onclick = nuevoUsuario;
  $('#b-varios').onclick = cargarVarios;
  $('#b-asig').onclick = async () => {
    [puestos, usuarios] = await Promise.all([api('/api/puestos'), api('/api/usuarios')]);
    semana = lunesDe(new Date());
    await verAsignaciones();
    formAsignacion({ fecha: hoyISO() });
  };

  await refrescar();
  setInterval(refrescar, 15000);
  irA(location.hash);
  addEventListener('hashchange', () => irA(location.hash));
  navigator.serviceWorker?.addEventListener('message', (e) => irA(e.data?.ir));
})();
