// Cola de envíos de la app del agente. Todo lo que hace (fichar, reportar, posiciones) se guarda primero
// en el celular y después se manda: si no hay señal queda esperando y sale solo cuando vuelve.
// La usan la página y el service worker (que puede enviar aunque la app esté cerrada, en Android).
// Cada envío lleva un identificador único, así el servidor no lo registra dos veces si se reintenta.
const COLA = 'cola', COLA_TANDA = 100;

function colaBase() {
  return new Promise((ok, mal) => {
    const r = indexedDB.open('transito', 1);
    r.onupgradeneeded = () => r.result.createObjectStore(COLA, { keyPath: 'n', autoIncrement: true });
    r.onsuccess = () => ok(r.result);
    r.onerror = () => mal(r.error);
  });
}

async function colaHacer(modo, fn) {
  const base = await colaBase();
  try {
    return await new Promise((ok, mal) => {
      const tx = base.transaction(COLA, modo), pedido = fn(tx.objectStore(COLA));
      tx.oncomplete = () => ok(pedido?.result);
      tx.onerror = tx.onabort = () => mal(tx.error);
    });
  } finally { base.close(); }
}

// tipo: 'fichaje' | 'posicion' | 'incidente'. ts: momento en que pasó, con la hora del servidor.
async function colaAgregar(usuario, tipo, ts, datos) {
  const uid = crypto.randomUUID();
  await colaHacer('readwrite', (t) => t.add({ uid, usuario, tipo, ts, datos }));
  return uid;
}
const colaLeer = async (usuario) => (await colaHacer('readonly', (t) => t.getAll())).filter((x) => usuario == null || x.usuario === usuario);
const colaQuitar = (items) => colaHacer('readwrite', (t) => { for (const i of items) t.delete(i.n); });

// Manda lo pendiente en orden. Devuelve { estado, resultados, respuesta }:
//   'ok' (no queda nada), 'sinred' (se reintenta después) o 'sesion' (hay que volver a ingresar).
async function colaEnviarAhora(usuario) {
  const resultados = [];
  let respuesta = null;
  for (;;) {
    const todos = await colaLeer(usuario);
    if (!todos.length) return { estado: 'ok', resultados, respuesta };
    const mios = todos.filter((x) => x.usuario === todos[0].usuario);
    // Los incidentes pueden llevar foto y pesar bastante: van de a uno.
    const corte = mios.findIndex((x) => x.tipo === 'incidente');
    const tanda = corte === 0 ? mios.slice(0, 1) : mios.slice(0, corte < 0 ? COLA_TANDA : Math.min(corte, COLA_TANDA));
    let r, d;
    try {
      r = await fetch('/api/agente/sincronizar', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ usuario: mios[0].usuario, items: tanda.map(({ uid, tipo, ts, datos }) => ({ uid, tipo, ts, datos })) }),
        signal: AbortSignal.timeout(corte === 0 ? 90_000 : 25_000),
      });
      d = await r.json();
    } catch { return { estado: 'sinred', resultados, respuesta }; }
    if (r.status === 401 || r.status === 409) return { estado: 'sesion', resultados, respuesta };
    if (r.status >= 500) return { estado: 'sinred', resultados, respuesta };
    await colaQuitar(tanda);
    if (r.ok) { resultados.push(...d.resultados); respuesta = d; }
    else resultados.push(...tanda.map((x) => ({ uid: x.uid, tipo: x.tipo, ok: false, error: d.error || 'No se pudo registrar.' })));
  }
}

// Un solo envío a la vez, aunque la página y el service worker lo intenten juntos.
const colaEnviar = (usuario) => (navigator.locks ? navigator.locks.request('transito-cola', () => colaEnviarAhora(usuario)) : colaEnviarAhora(usuario));
