# Sistema de Tránsito SMT

Control de agentes de tránsito: fichaje con geolocalización, confirmación horaria de presencia,
mapa en vivo, incidentes y gestión de puestos, asignaciones y personal.

## Cómo correrlo

Requiere Node 22.5 o superior.

```
npm install
npm run seed    # opcional: carga datos de demostración (BORRA lo que haya)
npm start       # http://localhost:3300
```

## Base de datos (Supabase)

Variables en `.env.local` (no se sube al repositorio):

| Variable | Para qué |
| --- | --- |
| `DATABASE_URL` | Cadena de conexión a Postgres. En Supabase: botón **Connect** > **Session pooler** > copiar la URI y reemplazar `[YOUR-PASSWORD]` por la contraseña de la base. |
| `NEXT_PUBLIC_SUPABASE_URL` y `SUPABASE_SERVICE_ROLE_KEY` | Administrar las cuentas de Supabase Auth y guardar las fotos de incidentes en Storage (bucket privado `incidentes`). |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | Verificar email y contraseña contra Supabase Auth. |
| `ADMIN_EMAIL` | Email (o varios, separados por coma) que se autoriza solo como administrador en su primer ingreso. |
| `OPENROUTER_API_KEY` | Activa el asistente con IA y las sugerencias de turnos. Sin ella, esas solapas avisan que no está configurado. |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | Par de claves para las notificaciones push. Se genera una sola vez con `npx web-push generate-vapid-keys`. Si se cambia, todos tienen que volver a activar los avisos. |
| `VAPID_SUBJECT` | Dirección `https://` del sitio publicado (la piden los servicios de push). |
| `AVISOS_PUSH` | `1` solo en el servidor publicado: es el que manda los avisos automáticos y, si está elegido, cierra los turnos de quienes se alejan y no vuelven. En desarrollo se deja sin definir para no duplicarlos. |
| `OPENROUTER_MODEL` | Opcional. Modelo a usar; por defecto `anthropic/claude-sonnet-5.5`. |

En el servidor publicado estas variables van en su archivo de entorno y hay que reiniciar el servicio para que las tome.

Las tablas se crean solas al arrancar. Tienen RLS activado sin políticas: no son accesibles con la clave pública de Supabase, solo a través de este servidor.

Sin `DATABASE_URL` el sistema usa un Postgres embebido en `data/pg`, útil solo para desarrollo en una máquina (en ese modo hay que detener el servidor antes de correr `npm run seed`).

## Usuarios e ingreso

Se ingresa con **email y contraseña**. Las cuentas viven en **Supabase Auth**; este sistema guarda quién está autorizado y con qué rol.

- **Primer administrador:** crear la cuenta en Supabase (Authentication > Users > Add user, con «Auto Confirm User») y poner ese email en la variable `ADMIN_EMAIL`. En su primer ingreso queda como administrador.
- **Resto de la gente:** el administrador los crea desde **Personal > Nuevo usuario** (crea la cuenta en Supabase Auth y la autoriza en un paso). Si la cuenta se creó directamente en Supabase, aparece en **Personal > Cuentas sin autorizar** hasta que el administrador la autorice y le asigne rol.
- Una cuenta de Supabase Auth sin autorizar **no puede entrar**. Solo el administrador crea, autoriza, edita y desactiva usuarios.
- `npm run seed` carga agentes de demostración **sin cuenta de ingreso** y no toca a los usuarios reales.

## Quién ve qué

- **Agente** (`/agente.html`, pensado para el celular): su puesto del día, checklist antes de empezar, fichar entrada, confirmar presencia cada hora, fichar salida, su agenda, reportar incidentes con foto y ubicación, y avisarle a su supervisor si tiene un problema («Tengo un problema»). Funciona sin conexión.
- **Supervisor / Administrador** (`/panel.html`): mapa en vivo, estado de cada turno, incidentes con el punto en el mapa, mensajes de los agentes, sugerencias de refuerzos con IA, y altas de puestos, asignaciones (fijas por día de semana o puntuales por fecha) y personal. Solo el administrador gestiona supervisores.

## Reglas de fichaje

Los números están en `CFG`, al comienzo de `server.js`: confirmación cada 60 min, 10 min de tolerancia,
entrada habilitada 15 min antes, radio propio de cada puesto. El cálculo del estado de un turno está en
`public/reglas.js` y lo comparten el servidor y el celular.

**Alejarse del puesto.** Con un turno en curso, si la posición queda a más de `radio + margenFuera` (50 m) durante
`confirmarAlejado` (20 s), se avisa al agente y a quienes supervisan. Lo que pasa después lo elige el administrador desde
En vivo (abajo del mapa, «Cambiar»), y queda guardado en la tabla `ajustes`:

- **Solo avisar** (lo que viene elegido, pensado para el piloto): el turno sigue. Si a los `margenAlejado` (10 min) no volvió,
  se repite el aviso a los dos.
- **Cerrar el turno**: si no vuelve en `margenAlejado` minutos, el turno se da por terminado. Quien supervisa lo puede reabrir
  desde el detalle del turno, y se reabre solo si después llega una posición que muestra que había vuelto a tiempo sin señal.

Queda todo en el historial.

## Mensajes de los agentes

Desde «Tengo un problema» el agente avisa que no le anda la app o el GPS, que se quedó sin datos o batería, que no puede llegar
o se tiene que retirar, que el puesto está mal cargado, o deja una sugerencia. Los tres primeros, si son por un turno que no
terminó, les llegan al momento a quienes supervisan. Los problemas técnicos llevan datos del celular (sistema, navegador,
batería, señal, GPS) para entenderlos sin preguntar. Se ven y se responden en la solapa Mensajes, y la respuesta le llega al
agente como aviso. Sin señal, el mensaje espera en la cola como el resto.

## Sin conexión

- `public/sw.js` guarda la app en el celular: después de abrirla una vez con internet, abre sin señal.
- Los turnos de hoy y los próximos dos días quedan guardados, y también la agenda.
- Todo lo que hace el agente (fichajes, posiciones, incidentes con foto) pasa por la cola de `public/cola.js` y se envía a
  `/api/agente/sincronizar` cuando hay señal, con la hora en que pasó. Cada registro lleva un identificador, así un reenvío no lo duplica.
- Lo que llegó más de 3 minutos tarde se muestra en el panel como «sin conexión», con la hora de llegada: esa hora la declara el celular.
- El mapa no se carga hasta que el agente lo pide: en su lugar hay un dibujo con la distancia y el rumbo al puesto.

## Sugerencias con IA

`sugerencias.js` junta las últimas 10 semanas de turnos, ausencias e incidentes, los feriados, los lugares a reforzar que carga la
Dirección (escuelas, eventos, obras) y lo que antes se aceptó o descartó, y propone refuerzos para una semana. No crea turnos
hasta que una persona los acepta. A la IA se le mandan códigos en lugar de nombres y legajos.

## Publicación

Corre como un servicio Node detrás de nginx con HTTPS, con las mismas variables de entorno.
Los scripts y datos del servidor están en la carpeta `deploy/`, que **no se versiona** (ver `deploy/LEEME.md` en la máquina de trabajo).

## Para usarlo en la calle

- Los celulares solo entregan la ubicación a sitios con **HTTPS**: usar siempre la dirección publicada, no la IP.
- Es una app web: reporta la ubicación mientras está abierta en pantalla. El seguimiento continuo con el teléfono bloqueado requiere una app nativa.
