# VEO Territorios

CRM de adquisición de sitios DOOH (publicidad exterior digital) en Monterrey y su área metropolitana.

- **Producción:** https://veocrm.vercel.app
- **Frontend:** `public/` (HTML, CSS y JavaScript sin compilación)
- **API:** `api/main.js` (función de Vercel, Node ≥ 20)
- **Base de datos y archivos:** Supabase (`supabase/migrations/`)

## Cómo se publica

Cada `git push` a `main` se publica automáticamente en producción en Vercel.
Cualquier otra rama genera un *preview* privado para probar antes.

## Variables de entorno (en Vercel, nunca en el repo)

Ver `.env.example`:

| Variable | Para qué |
|---|---|
| `SUPABASE_URL` | URL del proyecto Supabase |
| `SUPABASE_SECRET_KEY` | Clave secreta `sb_secret_…` (solo servidor) |
| `VEO_SESSION_SECRET` | Firma de las sesiones (≥ 32 caracteres) |
| `VEO_GOOGLE_MAPS_KEY` | Clave de Google Maps JavaScript API (restringida por dominio) |
| `CRON_SECRET` | Agente de monitoreo: secreto (≥ 16 caracteres) que Vercel manda a la tarea programada |
| `RESEND_API_KEY` | Agente de monitoreo: clave de Resend para mandar el correo |
| `VEO_AGENTE_PARA` | Agente de monitoreo: destinatarios, separados por coma |
| `VEO_AGENTE_DE` | Agente de monitoreo (opcional): remitente con dominio validado en Resend, p. ej. `VEO Territorios <alertas@tudominio.mx>` |

### Agente de monitoreo (resumen diario por correo)

`lib/agente.js`. La tarea programada de `vercel.json` llama `GET /api/agente/diario` todos los días a las 14:00 UTC (8:00 en Monterrey). Revisa pantallas (Navori, día anterior), cámaras, CRM y expedientes, y manda un correo con Resend. Sólo lee datos. Vista previa sin mandar correo: `/api/agente/vista-previa` (o `?fecha=AAAA-MM-DD` para otro día) con sesión de Administración o DG.

Ojo con Navori: la sincronización vuelve a bajar cada día la noche siguiente y le suma las reproducciones del día nuevo, así que en la base los días ya cerrados quedan al doble (más de 24 h por pantalla). A las 8:00 el día de ayer todavía tiene su lectura buena de las 23:00; el agente marca como «no confiable» cualquier día con más de 24 h. Para que el correo muestre exactamente lo que había a las 23:59, pg_cron guarda cada noche un corte en `veo_navori_cierre` (`db/migraciones/20261208_corte_navori.sql`); el agente lee ese corte y, si no existe, usa la lectura actual y lo avisa.

## Base de datos

Las migraciones en `supabase/migrations/` se ejecutan en orden en el SQL Editor de Supabase.
Los usuarios se crean desde la app (**Gestión de credenciales**), no por SQL.


## Base de datos (PostgreSQL en DigitalOcean) · desde 2026-12-01

- **Datos**: PostgreSQL 18 en DigitalOcean, base `defaultdb`. La app se conecta con la variable `DATABASE_URL` en Vercel
  (sólo existe ahí; nunca en el código). El acceso va por `lib/pgrest.js`, que traduce las consultas de `api/main.js` a SQL parametrizado,
  con TLS verificado contra la CA del proyecto de DigitalOcean.
- **Archivos** (fotos, PDF, videos): DigitalOcean Spaces, bucket privado `dooh-media` (nyc3), carpeta `veo/` (`lib/spaces.js`, firma S3 v4 propia).
  Variables en Vercel: `SPACES_ACCESS_KEY_ID`, `SPACES_SECRET_ACCESS_KEY`, `SPACES_BUCKET`, `SPACES_REGION`, `SPACES_PREFIX`. Sin ellas se usa Supabase Storage.
  El navegador sube y descarga con URL firmadas de 15 min; el Space necesita CORS para `https://veocrm.vercel.app` (GET, PUT, HEAD).
- **Esquema**: `db/esquema_digitalocean.sql` (idempotente). Cambios futuros: archivos nuevos en `db/migraciones/`, sólo aditivos.
- **Volver a Supabase** en una emergencia: en Vercel poner `VEO_DB_PROVIDER=supabase` y redeploy (los datos nuevos de DigitalOcean habría que copiarlos de regreso).
- **VS Code**: abrir esta carpeta, instalar las extensiones recomendadas (SQLTools + driver PostgreSQL) y conectar a
  «VEO · Producción (DigitalOcean)» desde el panel de SQLTools; pide la contraseña al conectar.
- **Prueba de integración** contra una base de pruebas (nunca `defaultdb`):
  `VEO_TEST_DATABASE_URL=postgres://…/veo_pruebas node --test tests/integracion-pg.cjs`
- **Guardia de conexiones** (`db/migraciones/20261201_guardia_conexiones.sql`): cada minuto, pg_cron cierra las conexiones
  *inactivas* de VEO (>10 min; o >30 s si el servidor llega a 15 conexiones). Historial: `select * from veo_conn_guard_log order by id desc;`
  Ejecuciones: `select * from cron.job_run_details order by start_time desc limit 20;`
