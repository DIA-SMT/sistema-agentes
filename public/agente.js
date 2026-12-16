// App del agente: turno del día, fichaje con geolocalización, confirmación horaria e incidentes.
let yo, turnos = [], desfase = 0, pos = null, errorGps = null, mapa, capas, avisado = null, ocupado = false, mensaje = null;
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
  if (!navigator.geolocation) { errorGps = 'Este teléfono o navegador no permite obtener la ubicación.'; return pintar(); }
  navigator.geolocation.watchPosition((p) => {
    pos = { lat: p.coords.latitude, lng: p.coords.longitude, precision: Math.round(p.coords.accuracy), ts: Date.now() };
    errorGps = null;
    pintar();
  }, (e) => {
    errorGps = e.code === 1
      ? 'Tenés que permitir el acceso a la ubicación para poder fichar. Revisá los permisos del navegador.'
      : 'No se pudo obtener tu ubicación. Verificá que el GPS esté encendido.';
    pintar();
  }, { enableHighAccuracy: true, maximumAge: 10000, timeout: 30000 });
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
    if (mensaje?.[2]) mensaje = null; // volvió la conexión: se quita el aviso
  } catch (e) { mensaje = ['mal', 'Sin conexión con el servidor. Reintentando…', true]; }
  pintar();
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
  if (errorGps) { gps.className = 'aviso mal'; gps.textContent = errorGps; gps.hidden = false; }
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
        aviso = `<div class="aviso ${vencida ? 'mal' : 'alerta'}">${vencida ? 'Se venció la confirmación de presencia.' : 'Es momento de confirmar tu presencia.'} Hacelo desde el puesto.</div>`;
        boton = `<button class="pri grande" data-f="confirmacion">Confirmar presencia</button>`;
      } else if (t.proxima) {
        const falta = Math.max(0, Math.round((t.proxima - n) / 60000));
        aviso = `<div class="aviso ok">Todo en orden. Próxima confirmación a las ${hora(t.proxima)} (en ${falta} min).</div>`;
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
    </div>`;
    caja.querySelectorAll('[data-f]').forEach((b) => { b.disabled = ocupado; b.onclick = () => fichar(b.dataset.f); });
    pintarMapa(t);

    // Aviso (vibración + notificación) cuando toca confirmar.
    const clave = t.puedeConfirmar ? `${t.asignacion_id}-${t.proxima}` : null;
    if (clave && clave !== avisado) {
      navigator.vibrate?.([300, 150, 300, 150, 300]);
      if ('Notification' in window && Notification.permission === 'granted') {
        try { new Notification('Confirmá tu presencia', { body: t.puesto.nombre, tag: 'confirmar' }); } catch {}
      }
    }
    avisado = clave;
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
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { cargar(); enviarPosicion(); } });
})();
