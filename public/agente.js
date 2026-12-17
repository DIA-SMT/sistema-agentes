// App del agente: turno del día, fichaje con geolocalización, confirmación horaria e incidentes.
let yo, turnos = [], desfase = 0, pos = null, errorGps = null, mapa, capas, avisado = null, ocupado = false, mensaje = null;
let vigilancia = null, relojHasta = null, ultimaCarga = 0, ultimoAviso = 0, audio = null, candado = null, promptInstalar = null;
const ES_IOS = ES_IPHONE;
const ACTIVOS = ['en_puesto', 'confirmacion_vencida', 'sin_salida'];
const ahora = () => Date.now() + desfase;

function turnoActual() {
  return turnos.find((t) => ACTIVOS.includes(t.estado))
    || turnos.find((t) => t.estado === 'por_iniciar' || t.estado === 'ausente')
    || turnos.find((t) => t.estado === 'programado')
    || null;
}

// ---------- ubicación ----------
function iniciarGps() {
  if (!navigator.geolocation) { errorGps = 'nodisp'; return pintar(); }
  if (vigilancia != null) navigator.geolocation.clearWatch(vigilancia);
  vigilancia = navigator.geolocation.watchPosition((p) => {
    pos = { lat: p.coords.latitude, lng: p.coords.longitude, precision: Math.round(p.coords.accuracy), ts: Date.now() };
    errorGps = null;
    pintar();
  }, (e) => { errorGps = e.code === 1 ? 'permiso' : 'senal'; pintar(); },
  { enableHighAccuracy: true, maximumAge: 10000, timeout: 30000 });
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

async function enviarPosicion() {
  const t = turnoActual();
  if (t && ACTIVOS.includes(t.estado) && posFresca()) await api('/api/agente/posicion', 'POST', pos).catch(() => {});
}

// ---------- datos ----------
async function cargar() {
  try {
    const d = await api('/api/agente/turnos');
    turnos = d.turnos;
    desfase = d.ahora - Date.now();
    ultimaCarga = Date.now();
    if (mensaje?.[2]) mensaje = null; // volvió la conexión: se quita el aviso
  } catch (e) { mensaje = ['mal', 'Sin conexión con el servidor. Reintentando…', true]; }
  pintar();
  pantallaEncendida();
}

async function fichar(tipo) {
  const t = turnoActual();
  if (!t || ocupado) return;
  if (!posFresca()) { mensaje = ['mal', 'Todavía no tenemos tu ubicación. Esperá unos segundos con el GPS encendido.']; return pintar(); }
  if (tipo === 'salida' && !confirm('¿Fichar la salida y terminar el turno?')) return;
  if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission().catch(() => {});
  ocupado = true; pintar();
  try {
    await api('/api/agente/fichar', 'POST', { asignacion_id: t.asignacion_id, fecha: t.fecha, tipo, ...pos });
    mensaje = ['ok', { entrada: 'Entrada registrada.', confirmacion: 'Presencia confirmada.', salida: 'Salida registrada. ¡Buen descanso!' }[tipo]];
  } catch (e) { mensaje = ['mal', e.message]; }
  ocupado = false;
  await cargar();
}

// ---------- pantalla ----------
function pintar() {
  const gps = $('#gps');
  if (errorGps) {
    gps.className = 'aviso mal pasos'; gps.hidden = false;
    gps.innerHTML = ayudaGps() + '<button id="b-gps">Reintentar</button>';
    $('#b-gps').onclick = () => { errorGps = null; pos = null; pintar(); iniciarGps(); };
  }
  else if (!pos) { gps.className = 'aviso info'; gps.textContent = 'Buscando tu ubicación…'; gps.hidden = false; }
  else gps.hidden = true;

  const t = turnoActual();
  const caja = $('#turno');
  if (!t) {
    const hechos = turnos.filter((x) => x.estado === 'finalizado').length;
    caja.innerHTML = `<div class="tarjeta"><h2>Sin turnos pendientes</h2><p class="gris">${hechos ? 'Ya completaste tu turno de hoy.' : 'No tenés puestos asignados para hoy.'}</p></div>`;
    pintarMapa(null);
  } else {
    const dist = pos ? distanciaM(pos.lat, pos.lng, t.puesto.lat, t.puesto.lng) : null;
    const dentro = dist != null && dist <= t.puesto.radio + Math.min(pos.precision || 0, yo.cfg.margenGps);
    const n = ahora();
    let aviso = '', boton = '', extra = '';
    relojHasta = null;

    if (t.estado === 'programado') {
      aviso = `<div class="aviso info">Tu turno empieza a las ${hora(t.inicio)}. Vas a poder fichar ${yo.cfg.anticipo} minutos antes.</div>`;
    } else if (t.estado === 'por_iniciar' || t.estado === 'ausente') {
      if (t.estado === 'ausente') aviso = `<div class="aviso mal">Tu turno empezó a las ${hora(t.inicio)} y todavía no fichaste.</div>`;
      boton = `<button class="pri grande" data-f="entrada">Fichar entrada</button>`;
    } else if (t.estado === 'sin_salida') {
      aviso = `<div class="aviso alerta">El turno terminó a las ${hora(t.fin)}. Fichá la salida.</div>`;
      boton = `<button class="pri grande" data-f="salida">Fichar salida</button>`;
    } else {
      if (t.puedeConfirmar) {
        const vencida = t.estado === 'confirmacion_vencida';
        const limite = t.proxima + yo.cfg.gracia * 60000;
        if (!vencida) relojHasta = limite;
        aviso = vencida
          ? '<div class="aviso mal">Se venció la confirmación de presencia. Confirmá ahora desde el puesto.</div>'
          : `<div class="cuenta urgente"><span>Confirmá tu presencia antes de las ${hora(limite)}</span><b id="reloj">--:--</b><small>Hacelo desde el puesto</small></div>`;
        boton = `<button class="pri grande" data-f="confirmacion">Confirmar presencia</button>`;
      } else if (t.proxima) {
        relojHasta = t.proxima;
        aviso = `<div class="cuenta"><span>Próxima confirmación en</span><b id="reloj">--:--</b><small>A las ${hora(t.proxima)}. Te avisamos ${yo.cfg.ventanaConfirmar} minutos antes.</small></div>`;
      } else {
        aviso = `<div class="aviso ok">Última hora del turno. Al terminar, fichá la salida.</div>`;
      }
      extra = `<button class="grande peligro" data-f="salida" style="font-size:15px;padding:11px">Fichar salida</button>`;
    }

    let lugar = '';
    if (dist != null && t.estado !== 'programado') {
      lugar = dentro
        ? `<div class="aviso ok">Estás en el puesto (a ${metros(dist)}).</div>`
        : `<div class="aviso alerta">Estás a ${metros(dist)} del puesto. Acercate a menos de ${t.puesto.radio} m para fichar.</div>`;
    }

    caja.innerHTML = `<div class="tarjeta">
      <div class="fila"><span class="gris">${t.fijo ? 'Puesto fijo' : 'Puesto del día'}</span>${chip(t.estado)}</div>
      <h2>${esc(t.puesto.nombre)}</h2>
      <div class="gris">${esc(t.puesto.direccion || '')}</div>
      ${t.notas ? `<p style="margin:8px 0 0">${esc(t.notas)}</p>` : ''}
      <div class="datos">
        <div><b>${hora(t.inicio)}</b><span>Inicio</span></div>
        <div><b>${hora(t.fin)}</b><span>Fin</span></div>
        <div><b>${t.entrada ? hora(t.entrada) : '—'}</b><span>Entrada</span></div>
      </div>
      ${mensaje ? `<div class="aviso ${mensaje[0]}">${esc(mensaje[1])}</div>` : ''}
      ${aviso}${lugar}${boton}${extra}
      <p class="ayuda">${t.confirmaciones.length ? 'Confirmaciones: ' + t.confirmaciones.map(hora).join(' · ') : ''}</p>
      ${ACTIVOS.includes(t.estado) && 'wakeLock' in navigator ? '<p class="ayuda">Durante el turno la pantalla queda encendida para que te llegue el aviso. Dejá esta página abierta.</p>' : ''}
    </div>`;
    caja.querySelectorAll('[data-f]').forEach((b) => { b.disabled = ocupado; b.onclick = () => fichar(b.dataset.f); });
    pintarMapa(t);

    // Aviso (vibración + notificación) cuando toca confirmar.
    const clave = t.puedeConfirmar ? `${t.asignacion_id}-${t.proxima}` : null;
    if (clave && clave !== avisado) avisar(t);
    avisado = clave;
    tic();
  }

  const resto = turnos.filter((x) => x !== t);
  $('#otros').innerHTML = resto.length ? `<div class="tarjeta"><b>Otros turnos de hoy</b><ul class="otros">${resto.map((x) =>
    `<li><span>${hora(x.inicio)}–${hora(x.fin)} · ${esc(x.puesto.nombre)}</span>${chip(x.estado)}</li>`).join('')}</ul></div>` : '';
}

let encuadre = null;
function pintarMapa(t) {
  const caja = $('#caja-mapa');
  caja.hidden = !t || !window.L;
  if (caja.hidden) return;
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
    const b = L.latLng(t.puesto.lat, t.puesto.lng).toBounds(t.puesto.radio * 2.4);
    if (pos) b.extend([pos.lat, pos.lng]);
    mapa.fitBounds(b, { padding: [20, 20], maxZoom: 17 });
  }
}

// ---------- avisos y reloj ----------
function avisar(t) {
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
  if ('Notification' in window && Notification.permission === 'granted') {
    try { new Notification('Confirmá tu presencia', { body: t.puesto.nombre, tag: 'confirmar' }); } catch {}
  }
}

// Corre cada segundo: actualiza el reloj sin redibujar la pantalla.
function tic() {
  const reloj = $('#reloj');
  if (reloj && relojHasta) {
    const s = Math.max(0, Math.round((relojHasta - ahora()) / 1000));
    reloj.textContent = s >= 3600 ? `${Math.floor(s / 3600)}:${p2(Math.floor((s % 3600) / 60))}:${p2(s % 60)}` : `${p2(Math.floor(s / 60))}:${p2(s % 60)}`;
  }
  const t = turnoActual();
  if (!t || !yo) return;
  const hace5s = Date.now() - ultimaCarga > 5000;
  // Al llegar el momento de confirmar (o al vencer el plazo) se consulta de nuevo al servidor.
  if (hace5s && t.proxima && ACTIVOS.includes(t.estado)) {
    const umbral = t.puedeConfirmar ? t.proxima + yo.cfg.gracia * 60000 : t.proxima - yo.cfg.ventanaConfirmar * 60000;
    if (ahora() >= umbral && (!t.puedeConfirmar || t.estado === 'en_puesto')) cargar();
  }
  // Mientras siga pendiente, se repite el aviso una vez por minuto.
  if (t.puedeConfirmar && Date.now() - ultimoAviso > 60000) avisar(t);
}

// Mantiene la pantalla encendida mientras hay un turno en curso (si el teléfono lo permite).
async function pantallaEncendida() {
  const t = turnoActual();
  const enCurso = !!t && (t.estado === 'en_puesto' || t.estado === 'confirmacion_vencida');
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

async function verAgenda() {
  const caja = $('#v-agenda');
  if (!caja.innerHTML) caja.innerHTML = '<div class="tarjeta gris">Cargando tu agenda…</div>';
  let ag;
  try { ag = await api('/api/agente/agenda'); } catch (e) { caja.innerHTML = `<div class="aviso mal">${esc(e.message)}</div>`; return; }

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

  caja.innerHTML = `<h2 class="seccion">Próximos ${ag.diasAgenda} días</h2>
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
  const e = await pushEstado(yo.push).catch(() => 'nodisp');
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
      <p>Te avisamos cuando empieza el turno y cada vez que toca confirmar presencia, aunque tengas la pantalla bloqueada o la app cerrada.</p>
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
      const k = Math.min(1, 1280 / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(img.src);
      ok(c.toDataURL('image/jpeg', 0.7));
    };
    img.onerror = () => ok(null);
    img.src = URL.createObjectURL(archivo);
  });
}

async function cargarIncidentes() {
  const lista = await api('/api/incidentes').catch(() => []);
  const nombres = { abierto: ['Abierto', '#dc2626'], en_curso: ['En curso', '#d97706'], resuelto: ['Resuelto', '#15803d'] };
  $('#mis-incidentes').innerHTML = lista.length ? `<div class="tarjeta"><b>Mis reportes</b><ul class="otros">${lista.slice(0, 5).map((i) => {
    const [txt, c] = nombres[i.estado];
    return `<li><span>${esc(i.tipo)}<br><small class="gris">${hace(i.ts)}</small></span><span class="chip" style="--c:${c}">${txt}</span></li>`;
  }).join('')}</ul></div>` : '';
}

function prepararIncidentes() {
  const dlg = $('#dlg-incidente');
  $('#i-tipo').innerHTML = '<option value="">Elegir…</option>' + yo.tiposIncidente.map((t) => `<option>${esc(t)}</option>`).join('');
  $('#btn-incidente').onclick = () => {
    $('#f-incidente').reset(); $('#i-err').textContent = '';
    $('#i-ubic').textContent = posFresca() ? 'Se va a adjuntar tu ubicación actual.' : 'Sin ubicación: el reporte se enviará sin punto en el mapa.';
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
      await api('/api/incidentes', 'POST', {
        tipo: $('#i-tipo').value, descripcion: $('#i-desc').value, foto,
        ...(posFresca() ? { lat: pos.lat, lng: pos.lng } : {}),
      });
      dlg.close();
      mensaje = ['ok', 'Incidente reportado. La central ya lo ve.'];
      pintar(); cargarIncidentes();
    } catch (err) { $('#i-err').textContent = err.message; }
    btn.disabled = false;
  };
}

// ---------- arranque ----------
(async () => {
  yo = await api('/api/yo');
  if (yo.rol !== 'agente') { location.href = '/panel.html'; return; }
  $('#quien').textContent = `${yo.nombre} · Leg. ${yo.legajo}`;
  prepararIncidentes();
  iniciarGps();
  await cargar();
  cargarIncidentes();
  setInterval(cargar, 30000);
  setInterval(enviarPosicion, 60000);
  setTimeout(enviarPosicion, 8000);
  setInterval(tic, 1000);
  pintarInstalar();
  pintarAvisos();
  document.querySelectorAll('#vistas button').forEach((b) => { b.onclick = () => elegirVista(b.dataset.v); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { cargar(); enviarPosicion(); } });
})();
