// Panel de supervisión: mapa en vivo, incidentes y gestión de puestos, asignaciones y personal.
let yo, estado = null, filtro = null, mapa, capas, encuadrado = false;
let puestos = [], usuarios = [], asignaciones = [];
const DIAS = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
const ORDEN = ['ausente', 'fuera', 'confirmacion_vencida', 'sin_salida', 'por_iniciar', 'en_puesto', 'programado', 'finalizado', 'no_se_presento'];
const NOMBRE_INC = { abierto: ['Abierto', '#dc2626'], en_curso: ['En curso', '#d97706'], resuelto: ['Resuelto', '#15803d'] };

// ---------- en vivo ----------
async function refrescar() {
  try { estado = await api('/api/panel/estado'); } catch { return; }
  const n = estado.incidentes.length;
  $('#n-inc').textContent = n; $('#n-inc').hidden = !n;
  pintarVivo();
}

function pintarVivo() {
  if (!estado) return;
  const cuenta = {};
  for (const t of estado.turnos) cuenta[estadoDe(t)] = (cuenta[estadoDe(t)] || 0) + 1;
  $('#resumen').innerHTML = `<button data-e="" class="${filtro ? '' : 'activo'}">Todos ${estado.turnos.length}</button>` +
    ORDEN.filter((e) => cuenta[e]).map((e) => `<button data-e="${e}" class="${filtro === e ? 'activo' : ''}">${ESTADOS[e][0]} ${cuenta[e]}</button>`).join('');
  $('#resumen').querySelectorAll('button').forEach((b) => { b.onclick = () => { filtro = b.dataset.e || null; pintarVivo(); }; });

  const lista = estado.turnos.filter((t) => !filtro || estadoDe(t) === filtro)
    .sort((a, b) => ORDEN.indexOf(estadoDe(a)) - ORDEN.indexOf(estadoDe(b)) || a.inicio - b.inicio);
  $('#turnos').innerHTML = lista.length ? lista.map((t) => {
    const e = estadoDe(t);
    let detalle = '';
    if (t.estado === 'ausente') detalle = `Debía ingresar a las ${hora(t.inicio)}`;
    else if (t.estado === 'confirmacion_vencida') detalle = `Debía confirmar a las ${hora(t.proxima)}`;
    else if (t.estado === 'en_puesto') detalle = `Entró ${hora(t.entrada)}` + (t.proxima ? ` · confirma ${hora(t.proxima)}` : '');
    else if (t.estado === 'finalizado') detalle = `Entró ${hora(t.entrada)} · salió ${hora(t.salida)}`;
    const ubic = t.pos ? `Última ubicación ${hace(t.pos.ts, estado.ahora)}, a ${metros(t.pos.dist)} del puesto` : 'Sin ubicación reportada';
    return `<div class="turno" style="--c:${ESTADOS[e][1]}" data-a="${t.asignacion_id}">
      <div class="fila"><b>${esc(t.agente.nombre)}</b>${chip(e)}</div>
      <small>${esc(t.puesto.nombre)} · ${t.hora_inicio}–${t.hora_fin} · Leg. ${esc(t.agente.legajo)}</small>
      ${detalle ? `<small>${detalle}</small>` : ''}
      ${['programado', 'no_se_presento'].includes(t.estado) ? '' : `<small>${ubic}</small>`}
      ${t.intentosFuera ? `<small style="color:#b45309">${t.intentosFuera} intento(s) de fichar fuera del radio</small>` : ''}
    </div>`;
  }).join('') : '<div class="vacio">No hay turnos para mostrar.</div>';
  $('#turnos').querySelectorAll('.turno').forEach((d) => {
    d.onclick = () => {
      const t = estado.turnos.find((x) => x.asignacion_id === Number(d.dataset.a));
      const p = t.pos && t.pos.vigente ? [t.pos.lat, t.pos.lng] : [t.puesto.lat, t.puesto.lng];
      mapa.setView(p, 17);
    };
  });
  pintarMapa();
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
  return `<div><label>${esc(c.l)}</label>${ctl}${c.ayuda ? `<p class="ayuda">${esc(c.ayuda)}</p>` : ''}</div>`;
}

function abrirForm({ titulo, campos, valores = {}, guardar }) {
  const dlg = $('#dlg');
  dlg.innerHTML = `<form><h3>${esc(titulo)}</h3>${campos.map((c) => campoHTML(c, valores)).join('')}
    <p class="err"></p><div class="acciones"><button type="button" data-x>Cancelar</button><button class="pri">Guardar</button></div></form>`;
  const form = $('form', dlg);
  $('[data-x]', dlg).onclick = () => dlg.close();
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

// ---------- asignaciones ----------
async function camposAsignacion() {
  [puestos, usuarios] = await Promise.all([api('/api/puestos'), api('/api/usuarios')]);
  return [
    { n: 'agente_id', l: 'Agente', t: 'select', req: true, ops: [['', 'Elegir…'], ...usuarios.filter((u) => u.rol === 'agente' && u.activo).map((u) => [u.id, `${u.nombre} (${u.legajo})`])] },
    { n: 'puesto_id', l: 'Puesto', t: 'select', req: true, ops: [['', 'Elegir…'], ...puestos.filter((p) => p.activo).map((p) => [p.id, p.nombre])] },
    { n: 'hora_inicio', l: 'Desde', t: 'time', req: true },
    { n: 'hora_fin', l: 'Hasta', t: 'time', req: true, ayuda: 'Si es menor que "Desde", el turno termina al día siguiente.' },
    { n: 'dias', l: 'Turno fijo: días de la semana', t: 'dias' },
    { n: 'fecha', l: 'O turno puntual: fecha', t: 'date', ayuda: 'Si cargás una fecha, el turno vale solo para ese día.' },
    { n: 'notas', l: 'Indicaciones para el agente' },
  ];
}

async function verAsignaciones() {
  asignaciones = await api('/api/asignaciones');
  $('#l-asignaciones').innerHTML = tabla(['Agente', 'Puesto', 'Horario', 'Cuándo', ''], asignaciones.map((a) =>
    `<tr><td><b>${esc(a.agente)}</b> <span class="gris">${esc(a.legajo)}</span></td><td>${esc(a.puesto)}</td><td>${a.hora_inicio}–${a.hora_fin}</td>
     <td>${a.fecha ? `Solo el ${a.fecha.split('-').reverse().join('/')}` : [...a.dias].map((d) => DIAS[d]).join(' ')}</td>
     <td class="acc"><button class="chico" data-a="${a.id}">Editar</button> <button class="chico peligro" data-b="${a.id}">Quitar</button></td></tr>`));
  $('#l-asignaciones').querySelectorAll('[data-a]').forEach((b) => {
    b.onclick = async () => {
      const a = asignaciones.find((x) => x.id === Number(b.dataset.a));
      abrirForm({ titulo: 'Editar asignación', campos: await camposAsignacion(), valores: a,
        guardar: async (v) => { await api('/api/asignaciones/' + a.id, 'PUT', v); await verAsignaciones(); refrescar(); } });
    };
  });
  $('#l-asignaciones').querySelectorAll('[data-b]').forEach((b) => {
    b.onclick = async () => {
      if (!confirm('¿Quitar esta asignación?')) return;
      await api('/api/asignaciones/' + b.dataset.b, 'DELETE');
      await verAsignaciones(); refrescar();
    };
  });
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

// ---------- arranque ----------
const VISTAS = { vivo: () => { pintarVivo(); mapa?.invalidateSize(); }, incidentes: verIncidentes, asignaciones: verAsignaciones, puestos: verPuestos, personal: verPersonal, historial: verHistorial, asistente: verAsistente };

(async () => {
  yo = await api('/api/yo');
  if (yo.rol === 'agente') { location.href = '/agente.html'; return; }
  $('#quien').innerHTML = `<span>${esc(yo.nombre)} · </span>${yo.rol === 'admin' ? 'Administrador' : 'Supervisor'}`;

  $('#tabs').querySelectorAll('button').forEach((b) => {
    b.onclick = () => {
      $('#tabs .activo').classList.remove('activo'); b.classList.add('activo');
      for (const s of document.querySelectorAll('main > section')) s.hidden = s.id !== 's-' + b.dataset.t;
      VISTAS[b.dataset.t]();
    };
  });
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
  $('#b-asig').onclick = async () => abrirForm({ titulo: 'Nueva asignación', campos: await camposAsignacion(), valores: { dias: '12345' },
    guardar: async (v) => { await api('/api/asignaciones', 'POST', v); await verAsignaciones(); refrescar(); } });

  await refrescar();
  setInterval(refrescar, 15000);
})();
