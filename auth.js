// Cuentas de usuario en Supabase Auth (email y contraseña).
// Supabase verifica la contraseña; este sistema decide quién está autorizado y con qué rol
// (tabla usuarios, vinculada por auth_id). Una cuenta de Auth sin autorizar no puede entrar.
const SB_URL = (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '').replace(/\/+$/, '');
const CLAVE_SERVICIO = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const CLAVE_PUBLICA = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY || CLAVE_SERVICIO;
const configurado = !!(SB_URL && CLAVE_SERVICIO);

const error = (status, msg) => Object.assign(new Error(msg), { status });
const esEmail = (s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s || '') && s.length <= 120;

async function llamar(ruta, { metodo = 'GET', cuerpo, admin = false } = {}) {
  if (!configurado) throw error(503, 'Falta configurar Supabase (URL y clave de servicio) para manejar usuarios.');
  const clave = admin ? CLAVE_SERVICIO : CLAVE_PUBLICA;
  let r;
  try {
    r = await fetch(`${SB_URL}/auth/v1${ruta}`, {
      method: metodo,
      headers: { apikey: clave, Authorization: `Bearer ${clave}`, 'Content-Type': 'application/json' },
      body: cuerpo ? JSON.stringify(cuerpo) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
  } catch { throw error(502, 'No se pudo conectar con el servicio de cuentas. Probá de nuevo en un momento.'); }
  const d = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, d, codigo: d.error_code || d.code || '', msg: d.msg || d.message || d.error_description || '' };
}

// Verifica email y contraseña. Devuelve { id, email } de la cuenta de Auth.
async function ingresar(email, password) {
  const r = await llamar('/token?grant_type=password', { metodo: 'POST', cuerpo: { email, password } });
  if (r.ok && r.d.user?.id) return { id: r.d.user.id, email: r.d.user.email };
  if (r.codigo === 'email_not_confirmed') throw error(403, 'Tu email todavía no está confirmado. Pedile al administrador que confirme la cuenta.');
  if (r.status === 429) throw error(429, 'Demasiados intentos. Probá de nuevo en unos minutos.');
  if (r.status >= 500) throw error(502, 'El servicio de cuentas no responde. Probá de nuevo en un momento.');
  throw error(401, 'Email o contraseña incorrectos.');
}

// Todas las cuentas de Auth (hasta 1000): [{ id, email, creado, confirmado, ultimo_ingreso }]
async function listarCuentas() {
  const r = await llamar('/admin/users?per_page=1000', { admin: true });
  if (!r.ok) throw error(502, 'No se pudieron leer las cuentas de Supabase Auth.');
  return (r.d.users || []).map((u) => ({
    id: u.id, email: u.email, creado: Date.parse(u.created_at) || null,
    confirmado: !!u.email_confirmed_at, ultimo_ingreso: u.last_sign_in_at ? Date.parse(u.last_sign_in_at) : null,
  }));
}

async function crearCuenta(email, password) {
  const r = await llamar('/admin/users', { metodo: 'POST', admin: true, cuerpo: { email, password, email_confirm: true } });
  if (r.ok && r.d.id) return { id: r.d.id, email: r.d.email };
  if (r.codigo === 'email_exists' || /already.*registered|already exists/i.test(r.msg)) {
    throw error(400, 'Ya existe una cuenta con ese email. Si todavía no está autorizada, autorizala desde «Cuentas sin autorizar».');
  }
  if (r.codigo === 'weak_password' || /password/i.test(r.msg)) throw error(400, 'Supabase rechazó la contraseña: usá una más larga o menos común.');
  console.error('Auth crearCuenta:', r.status, r.codigo, r.msg);
  throw error(502, 'No se pudo crear la cuenta en Supabase Auth.');
}

// cambios: { password } y/o { email_confirm: true }
async function actualizarCuenta(id, cambios) {
  const r = await llamar(`/admin/users/${id}`, { metodo: 'PUT', admin: true, cuerpo: cambios });
  if (r.ok) return;
  if (r.codigo === 'weak_password' || /password/i.test(r.msg)) throw error(400, 'Supabase rechazó la contraseña: usá una más larga o menos común.');
  console.error('Auth actualizarCuenta:', r.status, r.codigo, r.msg);
  throw error(502, 'No se pudo actualizar la cuenta en Supabase Auth.');
}

module.exports = { ingresar, listarCuentas, crearCuenta, actualizarCuenta, esEmail, configurado };
