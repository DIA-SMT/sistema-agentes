// Fotos de incidentes. Con Supabase configurado van a un bucket privado de Storage;
// sin Supabase quedan en data/fotos (solo desarrollo).
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DATA } = require('./db');

const SB_URL = (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '').replace(/\/+$/, '');
const SB_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const enStorage = !!(SB_URL && SB_KEY);
const BUCKET = 'incidentes';
const LOCAL = path.join(DATA, 'fotos');
const cabeceras = { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}` };
const NOMBRE_VALIDO = /^[a-f0-9]{32}\.jpg$/;

async function prepararFotos() {
  if (!enStorage) { fs.mkdirSync(LOCAL, { recursive: true }); return; }
  const r = await fetch(`${SB_URL}/storage/v1/bucket`, {
    method: 'POST', headers: { ...cabeceras, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: BUCKET, name: BUCKET, public: false }),
  });
  if (r.ok) return;
  const texto = await r.text();
  if (!/already exists|Duplicate/i.test(texto)) console.warn(`Aviso: no se pudo preparar el bucket de fotos (${r.status}): ${texto.slice(0, 200)}`);
}

async function guardarFoto(buffer) {
  const nombre = crypto.randomBytes(16).toString('hex') + '.jpg';
  if (!enStorage) { fs.writeFileSync(path.join(LOCAL, nombre), buffer); return nombre; }
  const r = await fetch(`${SB_URL}/storage/v1/object/${BUCKET}/${nombre}`, {
    method: 'POST', headers: { ...cabeceras, 'Content-Type': 'image/jpeg' }, body: buffer,
  });
  if (!r.ok) throw new Error(`No se pudo guardar la foto (${r.status}): ${(await r.text()).slice(0, 200)}`);
  return nombre;
}

// Devuelve el contenido de la foto o null si no existe.
async function leerFoto(nombre) {
  if (!NOMBRE_VALIDO.test(nombre)) return null;
  if (!enStorage) {
    const archivo = path.join(LOCAL, nombre);
    return fs.existsSync(archivo) ? fs.readFileSync(archivo) : null;
  }
  const r = await fetch(`${SB_URL}/storage/v1/object/${BUCKET}/${nombre}`, { headers: cabeceras });
  return r.ok ? Buffer.from(await r.arrayBuffer()) : null;
}

module.exports = { prepararFotos, guardarFoto, leerFoto, enStorage };
