// Panel de supervisión: mapa en vivo, incidentes y gestión de puestos, asignaciones y personal.
let yo, estado = null, filtro = null, mapa, capas, encuadrado = false;
let puestos = [], usuarios = [], asignaciones = [];
const DIAS = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
const ORDEN = ['ausente', 'fuera', 'confirmacion_vencida', 'sin_salida', 'por_iniciar', 'en_puesto', 'programado', 'finalizado', 'no_se_presento'];
const NOMBRE_INC = { abierto: ['Abierto', '#dc2626'], en_curso: ['En curso', '#d97706'], resuelto: ['Resuelto', '#15803d'] };

// ---------- en vivo ----------
const ALERTAN = ['ausente', 'fuera', 'confirmacion_vencida', 'sin_salida', 'no_se_presento'];
const claveTurno = (t) => `${t.asignacion_id}|${t.fecha}`;
let previos = null, incPrevios = null, alertas = [], busqueda = '', audio = null;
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
    for (const i of estado.incidentes) {
      if (!incPrevios.has(i.id)) nuevas.push({ id: 'inc' + i.id, color: '#dc2626', ts: i.ts, texto: `Nuevo incidente: ${i.tipo}`, detalle: `Reportó ${i.agente}` });
    }
    if (nuevas.length) { alertas = [...nuevas, ...alertas].slice(0, 6); bip(); }
  }
  previos = actuales; incPrevios = incs;
}

async function refrescar() {
  try { estado = await api('/api/panel/estado'); } catch { return; }
  const n = estado.incidentes.length;
  $('#n-inc').textContent = n; $('#n-inc').hidden = !n;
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
    d.onclick = () => { const a = alertas.find((x) => x.id === d.dataset.al); const t = a?.turno && estado.turnos.find((x) => claveTurno(x) === a.turno); if (t) abrirDetalle(t); };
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
  $('#resumen').querySelectorAll('button').forEach((b) => { b.onclick = () => { filtro = b.dataset.e || null; pintarVivo(); }; });

  const sinAcentos = (x) => String(x || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const q = sinAcentos(busqueda.trim());
  const lista = estado.turnos
    .filter((t) => !filtro || estadoDe(t) === filtro)
    .filter((t) => !q || sinAcentos(`${t.agente.nombre} ${t.agente.legajo} ${t.puesto.nombre}`).includes(q))
    .sort((a, b) => ORDEN.indexOf(estadoDe(a)) - ORDEN.indexOf(estadoDe(b)) || a.inicio - b.inicio);
  $('#turnos').innerHTML = lista.length ? lista.map((t) => {
    const e = estadoDe(t);
    let detalle = '';
    if (t.estado === 'ausente') detalle = `Debía ingresar a las ${hora(t.inicio)}`;
    else if (t.estado === 'confirmacion_vencida') detalle = `Debía confirmar a las ${hora(t.proxima)}`;
    else if (t.estado === 'en_puesto') detalle = `Entró ${hora(t.entrada)}` + (t.proxima ? ` · confirma ${hora(t.proxima)}` : '');
    else if (t.estado === 'finalizado') detalle = `Entró ${hora(t.entrada)} · salió ${hora(t.salida)}`;
    const ubic = t.pos ? `Última ubicación ${hace(t.pos.ts, estado.ahora)}, a ${metros(t.pos.dist)} del puesto` : 'Sin ubicación reportada';
    return `<button class="turno" style="--c:${ESTADOS[e][1]}" data-k="${claveTurno(t)}">
      <span class="fila"><b>${esc(t.agente.nombre)}</b>${chip(e)}</span>
      <small>${esc(t.puesto.nombre)} · ${t.hora_inicio}–${t.hora_fin} · Leg. ${esc(t.agente.legajo)}</small>
      ${detalle ? `<small>${detalle}</small>` : ''}
      ${['programado', 'no_se_presento', 'finalizado'].includes(t.estado) ? '' : `<small>${ubic}</small>`}
      ${t.intentosFuera ? `<small style="color:#b45309">${t.intentosFuera} intento(s) de fichar fuera del radio</small>` : ''}
    </button>`;
  }).join('') : `<div class="vacio">${estado.turnos.length ? 'Ningún turno coincide con la búsqueda.' : 'No hay turnos asignados para hoy. Se cargan en la solapa Asignaciones.'}</div>`;
  $('#turnos').querySelectorAll('.turno').forEach((d) => { d.onclick = () => abrirDetalle(estado.turnos.find((x) => claveTurno(x) === d.dataset.k)); });
  pintarMapa();
}

// Detalle de un turno: datos de contacto y línea de tiempo de lo que pasó y lo que falta.
function abrirDetalle(t) {
  const e = estadoDe(t), ahora = estado.ahora;
  const hechos = [
    { ts: t.inicio, txt: 'Inicio del turno', cls: 'plan' },
    ...(t.entrada ? [{ ts: t.entrada, txt: 'Fichó la entrada', cls: 'ok' }] : []),
    ...t.confirmaciones.map((ts) => ({ ts, txt: 'Confirmó presencia', cls: 'ok' })),
    ...(t.intentos || []).map((i) => ({ ts: i.ts, txt: `Intentó fichar ${i.tipo === 'entrada' ? 'la entrada' : 'la confirmación'} a ${metros(i.distancia)} del puesto (rechazado)`, cls: 'mal' })),
    ...(t.proxima && !t.salida ? [{ ts: t.proxima, txt: t.proxima < ahora ? 'Debía confirmar presencia y no lo hizo' : 'Próxima confirmación', cls: t.proxima < ahora ? 'mal' : 'plan' }] : []),
    ...(t.salida ? [{ ts: t.salida, txt: 'Fichó la salida', cls: 'ok' }] : []),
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
    ${t.notas ? `<p class="gris" style="margin:0">Indicaciones: ${esc(t.notas)}</p>` : ''}
    <ol class="linea">${hechos.map((h) => `<li class="${h.cls}"><span>${h.ts ? hora(h.ts) : '—'}</span>${esc(h.txt)}</li>`).join('')}</ol>
    <div class="acciones"><button data-mapa>Ver en el mapa</button><button class="pri" data-x>Cerrar</button></div>
  </div>`;
  $('[data-x]', dlg).onclick = () => dlg.close();
  $('[data-mapa]', dlg).onclick = () => {
    dlg.close();
    mapa?.setView(t.pos && t.pos.vigente ? [t.pos.lat, t.pos.lng] : [t.puesto.lat, t.puesto.lng], 17);
    $('#mapa').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  };
  dlg.showModal();
}

function pintarMapa() {
  if (!window.L) { $('#mapa').innerHTML = '<div class="vacio">No se pudo cargar el mapa (sin conexión a internet).</div>'; return; }
  if (!mapa) {
    mapa = L.map('mapa').setView(CENTRO_SMT, 14);
    L.tileLayer(...CAPA_MAPA).addTo(mapa);
    capas = L.layerGroup().addTo(mapa);
  }
  capas.clearLayers();
  const limites = [];
  for (const p of estado.puestos) {
    const color = !p.requeridos ? '#64748b' : p.presentes >= p.requeridos ? '#15803d' : p.presentes ? '#d97706' : '#dc2626';
    L.circle([p.lat, p.lng], { radius: p.radio, color, weight: 2, fillOpacity: .15 }).addTo(capas)
      .bindTooltip(`<b>${esc(p.nombre)}</b><br>${p.requeridos ? `${p.presentes} de ${p.requeridos} agente(s) en el puesto` : 'Sin turno en este momento'}`);
    limites.push([p.lat, p.lng]);
  }
  for (const t of estado.turnos) {
    if (!t.pos || !t.pos.vigente || ['finalizado', 'programado', 'no_se_presento'].includes(t.estado)) continue;
    const e = estadoDe(t);
    L.circleMarker([t.pos.lat, t.pos.lng], { radius: 8, color: '#fff', weight: 2, fillColor: ESTADOS[e][1], fillOpacity: 1 }).addTo(capas)
      .bindTooltip(`<b>${esc(t.agente.nombre)}</b><br>${ESTADOS[e][0]} · ${esc(t.puesto.nombre)}<br>${hace(t.pos.ts, estado.ahora)}`);
    limites.push([t.pos.lat, t.pos.lng]);
  }
  for (const i of estado.incidentes) {
    if (i.lat == null) continue;
    L.marker([i.lat, i.lng], { icon: L.divIcon({ className: '', html: '<div style="font-size:22px;line-height:1">⚠️</div>', iconSize: [24, 24], iconAnchor: [12, 12] }) })
      .addTo(capas).bindTooltip(`<b>${esc(i.tipo)}</b><br>${esc(i.agente)} · ${hace(i.ts, estado.ahora)}`);
  }
  if (!encuadrado && limites.length) { mapa.fitBounds(limites, { padding: [40, 40], maxZoom: 16 }); encuadrado = true; }
}

// ---------- incidentes ----------
async function verIncidentes() {
  const lista = await api('/api/incidentes?estado=' + $('#f-inc').value);
  $('#l-incidentes').innerHTML = lista.length ? lista.map((i) => {
    const [txt, c] = NOMBRE_INC[i.estado];
    const mapaUrl = i.lat != null ? `https://www.openstreetmap.org/?mlat=${i.lat}&mlon=${i.lng}#map=18/${i.lat}/${i.lng}` : null;
    return `<div class="incidente">
      ${i.foto ? `<a href="/fotos/${esc(i.foto)}" target="_blank"><img src="/fotos/${esc(i.foto)}" alt="Foto del incidente"></a>` : ''}
      <div class="cuerpo">
        <div class="encabezado" style="margin:0"><b>${esc(i.tipo)}</b><span class="chip" style="--c:${c}">${txt}</span></div>
        <div class="gris">${esc(i.agente)} (Leg. ${esc(i.legajo)}) · ${fechaCorta(i.ts)} ${hora(i.ts)}${mapaUrl ? ` · <a href="${mapaUrl}" target="_blank" rel="noopener">ver en mapa</a>` : ''}</div>
        <p style="margin:6px 0">${esc(i.descripcion) || '<span class="gris">Sin descripción</span>'}</p>
        ${i.nota ? `<div class="gris">Nota de ${esc(i.atendio || 'la central')}: ${esc(i.nota)}</div>` : ''}
        <div class="acciones">
          ${i.estado !== 'en_curso' ? `<button class="chico" data-i="${i.id}" data-e="en_curso">Tomar / en curso</button>` : ''}
          ${i.estado !== 'resuelto' ? `<button class="chico pri" data-i="${i.id}" data-e="resuelto">Marcar resuelto</button>` : `<button class="chico" data-i="${i.id}" data-e="abierto">Reabrir</button>`}
        </div>
      </div></div>`;
  }).join('') : '<div class="vacio">No hay incidentes.</div>';
  $('#l-incidentes').querySelectorAll('[data-i]').forEach((b) => {
    b.onclick = () => abrirForm({
      titulo: `Pasar a "${NOMBRE_INC[b.dataset.e][0]}"`,
      campos: [{ n: 'nota', l: 'Nota (opcional)', t: 'textarea' }],
      guardar: async (v) => { await api('/api/incidentes/' + b.dataset.i, 'PUT', { estado: b.dataset.e, nota: v.nota }); await verIncidentes(); refrescar(); },
    });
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

function abrirForm({ titulo, campos, valores = {}, guardar, borrar, despues }) {
  const dlg = $('#dlg');
  dlg.innerHTML = `<form><h3>${esc(titulo)}</h3>${campos.map((c) => campoHTML(c, valores)).join('')}
    <p class="err"></p><div class="acciones">${borrar ? '<button type="button" class="peligro" data-b style="margin-right:auto">Quitar</button>' : ''}<button type="button" data-x>Cancelar</button><button class="pri">Guardar</button></div></form>`;
  const form = $('form', dlg);
  $('[data-x]', dlg).onclick = () => dlg.close();
  if (borrar) $('[data-b]', dlg).onclick = async () => {
    if (!confirm('¿Quitar esta asignación?')) return;
    try { await borrar(); dlg.close(); } catch (err) { $('.err', form).textContent = err.message; }
  };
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
  { n: 'legajo', l: 'Legajo', req: true },
  { n: 'telefono', l: 'Teléfono' },
  { n: 'rol', l: 'Rol', t: 'select', ops: ROLES },
];

async function verPersonal() {
  $('#b-usuario').hidden = !esAdmin();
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
          ...(u.con_cuenta ? [{ n: 'password', l: 'Nueva contraseña', t: 'password', ayuda: 'Dejar vacío para no cambiarla. Mínimo 8 caracteres.', attrs: 'autocomplete="new-password"' }] : []),
        ],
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

// valores: { id?, agente_id, puesto_id, hora_inicio, hora_fin, fecha, dias, notas }
function formAsignacion(valores, titulo) {
  const agentes = usuarios.filter((u) => u.rol === 'agente' && u.activo);
  abrirForm({
    titulo,
    valores: { ...valores, modo: valores.fecha ? 'dia' : 'fija' },
    campos: [
      { n: 'agente_id', l: 'Agente', t: 'select', req: true, ops: [['', 'Elegir…'], ...agentes.map((u) => [u.id, `${u.nombre} (${u.legajo})`])] },
      { n: 'puesto_id', l: 'Puesto', t: 'select', req: true, ops: [['', 'Elegir…'], ...puestos.filter((x) => x.activo).map((x) => [x.id, x.nombre])] },
      { n: 'hora_inicio', l: 'Desde', t: 'time', req: true },
      { n: 'hora_fin', l: 'Hasta', t: 'time', req: true, ayuda: 'Si es menor que "Desde", el turno termina al día siguiente.' },
      { n: 'modo', l: '¿Cuándo?', t: 'select', ops: [['dia', 'Solo un día'], ['fija', 'Todas las semanas (turno fijo)']] },
      { n: 'fecha', l: 'Día', t: 'date' },
      { n: 'dias', l: 'Días de la semana', t: 'dias' },
      { n: 'notas', l: 'Indicaciones para el agente' },
    ],
    despues: (form) => {
      const alternar = () => {
        const fija = form.elements.modo.value === 'fija';
        $('[data-campo=fecha]', form).hidden = fija;
        $('[data-campo=dias]', form).hidden = !fija;
      };
      form.elements.modo.onchange = alternar; alternar();
    },
    guardar: async (v) => {
      if (v.modo === 'fija') v.fecha = ''; else { v.dias = ''; if (!v.fecha) throw new Error('Elegí el día.'); }
      await api(valores.id ? '/api/asignaciones/' + valores.id : '/api/asignaciones', valores.id ? 'PUT' : 'POST', v);
      await verAsignaciones(); refrescar();
    },
    borrar: valores.id ? async () => { await api('/api/asignaciones/' + valores.id, 'DELETE'); await verAsignaciones(); refrescar(); } : null,
  });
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
  caja.querySelectorAll('[data-a]').forEach((b) => { b.onclick = () => formAsignacion(asignaciones.find((x) => x.id === Number(b.dataset.a)), 'Editar asignación'); });
  caja.querySelectorAll('[data-n]').forEach((b) => {
    b.onclick = () => { const [agente_id, fecha, ds] = b.dataset.n.split('|'); formAsignacion({ agente_id, fecha, dias: ds }, 'Nueva asignación'); };
  });
  $('#b-copiar').onclick = async () => {
    if (!confirm('Se copian a esta semana los turnos de un solo día de la semana anterior. Los fijos (↻) ya se repiten solos. ¿Continuar?')) return;
    const r = await api('/api/asignaciones/copiar-semana', 'POST', { desde: isoDe(sumarDias(semana, -7)), hacia: isoDe(semana) });
    alert(r.encontradas ? `Se copiaron ${r.copiadas} turno(s).${r.copiadas < r.encontradas ? ' El resto ya estaba cargado.' : ''}` : 'La semana anterior no tiene turnos de un solo día para copiar.');
    verAsignaciones(); refrescar();
  };
}

// ---------- historial ----------
async function verHistorial() {
  const lista = await api('/api/fichajes?fecha=' + $('#f-hist').value);
  const tipos = { entrada: 'Entrada', confirmacion: 'Confirmación', salida: 'Salida' };
  $('#l-historial').innerHTML = tabla(['Hora', 'Agente', 'Puesto', 'Fichaje', 'Distancia', 'Resultado'], lista.map((f) =>
    `<tr><td>${hora(f.ts)}</td><td><b>${esc(f.agente)}</b> <span class="gris">${esc(f.legajo)}</span></td><td>${esc(f.puesto)}</td><td>${tipos[f.tipo]}</td>
     <td>${metros(f.distancia)}</td><td>${f.dentro ? '<span class="chip" style="--c:#15803d">En el puesto</span>' : '<span class="chip" style="--c:#dc2626">Fuera del radio</span>'}</td></tr>`));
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
  b.title = e === 'activo' ? 'Este dispositivo recibe un aviso cuando un agente queda ausente, no confirma o entra un incidente. Tocá para desactivarlo.'
    : e === 'bloqueado' ? 'Las notificaciones están bloqueadas para esta página. Se habilitan desde los permisos del navegador.'
    : 'Recibí un aviso en este dispositivo cuando un agente queda ausente, no confirma o entra un incidente, aunque el panel esté cerrado.';
  b.onclick = async () => {
    try {
      if (e === 'activo') { if (!confirm('¿Dejar de recibir avisos en este dispositivo?')) return; await pushDesactivar(); }
      else { await pushActivar(yo.push); await api('/api/push/prueba', 'POST').catch(() => {}); }
    } catch (x) { alert(x.message); }
    pintarPush();
  };
}

// ---------- arranque ----------
const VISTAS = { vivo: () => { pintarVivo(); mapa?.invalidateSize(); }, incidentes: verIncidentes, asignaciones: verAsignaciones, puestos: verPuestos, personal: verPersonal, historial: verHistorial, asistente: verAsistente };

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
  $('#buscar').oninput = (e) => { busqueda = e.target.value; pintarVivo(); };
  $('#b-sonido').onclick = () => { sonido = !sonido; localStorage.setItem('transito-sonido', sonido ? 'si' : 'no'); pintarVivo(); bip(); };
  $('#f-inc').onchange = verIncidentes;
  $('#f-hist').value = hoyISO();
  $('#f-hist').onchange = verHistorial;
  $('#b-puesto').onclick = () => abrirForm({ titulo: 'Nuevo puesto', campos: camposPuesto(false),
    guardar: async (v) => { await api('/api/puestos', 'POST', v); await verPuestos(); refrescar(); } });
  $('#b-usuario').onclick = () => abrirForm({
    titulo: 'Nuevo usuario',
    campos: [
      { n: 'email', l: 'Email (lo usa para ingresar)', t: 'email', req: true, attrs: 'autocomplete="off"' },
      { n: 'password', l: 'Contraseña inicial', t: 'password', req: true, attrs: 'minlength="8" autocomplete="new-password"', ayuda: 'Mínimo 8 caracteres. Pasásela a la persona por un medio seguro.' },
      ...CAMPOS_PERSONA,
    ],
    guardar: async (v) => { await api('/api/usuarios', 'POST', v); await verPersonal(); },
  });
  $('#b-asig').onclick = async () => {
    [puestos, usuarios] = await Promise.all([api('/api/puestos'), api('/api/usuarios')]);
    formAsignacion({ fecha: hoyISO(), dias: String(new Date().getDay()) }, 'Nueva asignación');
  };

  await refrescar();
  setInterval(refrescar, 15000);
})();
