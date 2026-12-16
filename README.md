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
| `OPENROUTER_API_KEY` | Activa el asistente con IA del panel. Sin ella, la solapa avisa que no está configurado. |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | Par de claves para las notificaciones push. Se genera una sola vez con `npx web-push generate-vapid-keys`. Si se cambia, todos tienen que volver a activar los avisos. |
| `VAPID_SUBJECT` | Dirección `https://` del sitio publicado (la piden los servicios de push). |
| `AVISOS_PUSH` | `1` solo en el servidor publicado: es el que manda los avisos automáticos de turnos. En desarrollo se deja sin definir para no duplicarlos. |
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

- **Agente** (`/agente.html`, pensado para el celular): su puesto del día, fichar entrada, confirmar presencia cada hora, fichar salida y reportar incidentes con foto.
- **Supervisor / Administrador** (`/panel.html`): mapa en vivo, estado de cada turno, incidentes, y altas de puestos, asignaciones (fijas por día de semana o puntuales por fecha) y personal. Solo el administrador gestiona supervisores.

## Reglas de fichaje

Están en `CFG`, al comienzo de `server.js`: confirmación cada 60 min, 10 min de tolerancia,
entrada habilitada 15 min antes, radio propio de cada puesto.

## Publicación

Corre como un servicio Node detrás de nginx con HTTPS, con las mismas variables de entorno.
Los scripts y datos del servidor están en la carpeta `deploy/`, que **no se versiona** (ver `deploy/LEEME.md` en la máquina de trabajo).

## Para usarlo en la calle

- Los celulares solo entregan la ubicación a sitios con **HTTPS**: usar siempre la dirección publicada, no la IP.
- Es una app web: reporta la ubicación mientras está abierta en pantalla. El seguimiento continuo con el teléfono bloqueado requiere una app nativa.
