// Carga datos de DEMOSTRACIÓN (borra todo lo que haya). Uso: npm run seed
// Las coordenadas de los puestos son aproximadas: corregirlas desde el panel (Puestos > Editar).
process.env.TZ = process.env.TZ || 'America/Argentina/Tucuman';
const { q, q1, prepararBase, cerrar, enSupabase } = require('./db');

// Los agentes de demo NO tienen cuenta de ingreso: sirven para ver el panel con datos.
// Los usuarios reales (autorizados desde Supabase Auth) no se tocan.

const MIN = 60_000;
const ahora = Date.now();
const p2 = (n) => String(n).padStart(2, '0');
const hhmm = (ms) => { const d = new Date(ms); return `${p2(d.getHours())}:${p2(d.getMinutes())}`; };
const fecha = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`; };

async function main() {
  await prepararBase();
  await q('TRUNCATE incidentes, posiciones, fichajes, asignaciones, puestos RESTART IDENTITY CASCADE');
  await q('DELETE FROM sesiones WHERE usuario_id IN (SELECT id FROM usuarios WHERE auth_id IS NULL)');
  await q('DELETE FROM usuarios WHERE auth_id IS NULL');

  const usuario = async (legajo, nombre, rol) =>
    (await q1('INSERT INTO usuarios (legajo, nombre, telefono, rol) VALUES (?, ?, ?, ?) RETURNING id', ['DEMO-' + legajo, nombre, '', rol])).id;
  const agentes = [];
  for (const [i, n] of ['Juan Pérez', 'María Gómez', 'Carlos Díaz', 'Lucía Fernández', 'Ramón Sosa', 'Ana Ruiz', 'Diego Medina', 'Sofía Núñez'].entries()) {
    agentes.push(await usuario(String(1001 + i), n, 'agente'));
  }

  const puestos = [];
  for (const p of [
    ['Plaza Independencia', '25 de Mayo y San Martín', -26.8303, -65.2038, 100, 'fijo'],
    ['Casa Histórica', 'Congreso 141', -26.8333, -65.2037, 80, 'fijo'],
    ['Mercado del Norte', 'Mendoza y Maipú', -26.8278, -65.2066, 80, 'fijo'],
    ['Plaza Urquiza', '25 de Mayo y Santa Fe', -26.8203, -65.2032, 100, 'fijo'],
    ['Terminal de Ómnibus', 'Av. Brígido Terán 350', -26.8362, -65.1958, 120, 'fijo'],
    ['Av. Mate de Luna y Av. Colón', 'Av. Mate de Luna 2400', -26.8280, -65.2310, 80, 'fijo'],
    ['Parque 9 de Julio', 'Av. Soldati y Av. Gobernador del Campo', -26.8290, -65.1905, 120, 'variable'],
    ['Operativo escuela', 'Av. Sarmiento 800', -26.8187, -65.2060, 80, 'variable'],
  ]) {
    const r = await q1('INSERT INTO puestos (nombre, direccion, lat, lng, radio, tipo) VALUES (?, ?, ?, ?, ?, ?) RETURNING id', p);
    puestos.push({ id: r.id, lat: p[2], lng: p[3] });
  }

  const asignar = async (...v) =>
    (await q1('INSERT INTO asignaciones (agente_id, puesto_id, hora_inicio, hora_fin, fecha, dias, notas) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id', v)).id;

  // Turno puntual de hoy que arranca hace `desde` minutos y dura 6 h.
  async function turnoHoy(i, desde, fichajes = [], posicion) {
    const inicio = Math.floor((ahora - desde * MIN) / (5 * MIN)) * 5 * MIN;
    const f = fecha(inicio), p = puestos[i], ag = agentes[i];
    const id = await asignar(ag, p.id, hhmm(inicio), hhmm(inicio + 360 * MIN), f, null, 'Turno de demostración');
    for (const [tipo, hace] of fichajes) {
      await q(`INSERT INTO fichajes (asignacion_id, fecha, agente_id, tipo, ts, lat, lng, "precision", distancia, dentro)
        VALUES (?, ?, ?, ?, ?, ?, ?, 10, 5, 1)`, [id, f, ag, tipo, ahora - hace * MIN, p.lat, p.lng]);
    }
    if (posicion) {
      await q('INSERT INTO posiciones (agente_id, ts, lat, lng, "precision") VALUES (?, ?, ?, ?, 10)',
        [ag, ahora - posicion.hace * MIN, p.lat + (posicion.corrimiento || 0), p.lng]);
    }
  }

  await turnoHoy(0, 125, [['entrada', 122], ['confirmacion', 62], ['confirmacion', 4]], { hace: 1 });   // en puesto, al día
  await turnoHoy(1, 110, [['entrada', 108]], { hace: 40 });                                           // confirmación vencida
  await turnoHoy(2, 95);                                                                              // ausente
  await turnoHoy(3, 60, [['entrada', 58], ['confirmacion', 2]], { hace: 1, corrimiento: 0.004 });     // fichó pero se alejó ~450 m
  await turnoHoy(4, -10);                                                                             // por iniciar
  await turnoHoy(5, 240, [['entrada', 238], ['confirmacion', 178], ['confirmacion', 118], ['salida', 60]]); // finalizado

  // Turnos fijos (ejemplo de grilla estable).
  await asignar(agentes[6], puestos[0].id, '07:00', '13:00', null, '12345', '');
  await asignar(agentes[7], puestos[4].id, '13:00', '19:00', null, '12345', '');
  await asignar(agentes[6], puestos[6].id, '16:00', '20:00', null, '06', 'Refuerzo fin de semana');

  const incidente = (...v) => q('INSERT INTO incidentes (agente_id, ts, tipo, descripcion, lat, lng) VALUES (?, ?, ?, ?, ?, ?)', v);
  await incidente(agentes[0], ahora - 25 * MIN, 'Semáforo fuera de servicio', 'Semáforo en intermitente sobre 25 de Mayo.', -26.8296, -65.2036);
  await incidente(agentes[3], ahora - 70 * MIN, 'Vehículo mal estacionado', 'Camioneta en doble fila frente a la plaza.', -26.8206, -65.2029);

  console.log(`Datos de demostración cargados en ${enSupabase ? 'Supabase' : 'la base local (data/pg)'}.`);
  console.log('  8 agentes de demostración (legajos DEMO-1001 a DEMO-1008), sin cuenta de ingreso.');
  console.log('  Los usuarios reales autorizados no se modificaron.');
  await cerrar();
}

main().catch((e) => { console.error('No se pudo cargar la demo:', e.message); process.exit(1); });
