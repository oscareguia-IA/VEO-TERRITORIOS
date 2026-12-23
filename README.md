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
| `CRON_SECRET` | Agente de monitoreo: secreto (≥ 16 caracteres) que Vercel manda a su tarea programada |
| `AGENTE_TRIGGER_TOKEN` | Agente de monitoreo: secreto (≥ 16 caracteres) del disparador de GitHub Actions; el mismo valor va como secreto del repositorio en GitHub |
| `RESEND_API_KEY` | Agente de monitoreo: clave de Resend para mandar el correo |
| `VEO_AGENTE_DE` | Agente de monitoreo (opcional): remitente con dominio validado en Resend, p. ej. `VEO Territorios <alertas@tudominio.mx>`. Sin ella sale de `onboarding@resend.dev` (remitente de pruebas) |
| `VEO_AGENTE_PARA` | Agente de monitoreo (respaldo): destinatarios separados por coma; sólo se usa si falla la lista administrada desde la app |
| `VEO_AGENTE_ESPERA_HOY_MIN` | Agente de monitoreo (opcional, 15 por omisión): minutos después de las 8:00 que el agente vuelve a revisar una lectura incompleta antes de retener el correo y avisar al administrador |
| `VEO_AGENTE_PUNTOS` | Agente de monitoreo (opcional): `0` quita del envío diario el resumen nuevo de «Puntos de atención» (por omisión va incluido) |
| `VANTA_ELECTRICO_URL` | Opcional (por omisión `https://vanta-electrico.vercel.app`): de ahí sale la **Potencia promedio (kW)** de cada pantalla (`lib/electrico.js`): el último intervalo de 15 min de su medidor Eyedro (Wh × 0.004). Un medidor por sitio: las dos vistas de Ruiz Cortines comparten la misma medición, igual que las dos de Abraham Lincoln (se asocian por los códigos de Navori RC_ORI/RC_PON y LIN_ORI/LIN_PON que guarda cada sitio en Vanta Eléctrico). Sin llaves: `GET /api/datos` es público. |

### Agente de monitoreo (resumen diario por correo)

`lib/agente.js`. Cada mañana revisa pantallas (Navori, día anterior, y pauta de hoy), cámaras (Hik-Connect), CRM y expedientes, y manda el resumen por correo con Resend. De la base sólo escribe su candado del día (`veo_agente_envios`) y el registro de la revisión previa (`veo_agente_revisiones`).

**Hora de envío: 8:00:00 en punto, programado en Resend.** GitHub no es confiable para la hora (el 16 dic las corridas llegaron con ~10 h de retraso) y el cron de Vercel en plan Hobby corre en cualquier minuto de su hora. Por eso el cron de Vercel de las 7 (`5 13 * * *`, llega entre 7:00 y 7:59) revisa la lectura y, si está completa, deja el correo de cada destinatario **programado en Resend (`scheduled_at`) para las 8:00:00**: responde `estado: "programado"` y los disparadores de las 8:00 reciben `ya_enviado`. Si a esa hora la lectura no está completa, no programa nada y a las 8:00 sigue el flujo de siempre (espera hasta las 8:15 y, si sigue mal, retiene). Antes de las 7:00 el envío diario responde `temprano`. La **✉ Prueba** también va programada (llega en 1 minuto) para probar el mismo camino.

Además (respaldo, y para la revisión previa): Dos disparadores llaman `GET /api/agente/diario`:

- **GitHub Actions** (`.github/workflows/agente-diario.yml`), el principal. GitHub arranca las tareas programadas con retraso (la de las 5:17 arranca entre 6:12 y 6:54), así que hay corridas programadas desde las 3:07 de Monterrey (3:07, 3:43, 4:19, 4:53, 5:17, 6:41, 7:23 y 8:09). Cada una hace la **revisión previa** de 6:00 a 7:50 (ver abajo), luego espera hasta las 8:00:00 en punto, llama, e **insiste cada 45 s** hasta que el agente responda que el correo del día ya salió. Si a las 11:00 no lo logra, la corrida falla y GitHub avisa por correo al dueño del repositorio.
- **Cron de Vercel** (`vercel.json`, 14:20 UTC = 8:20), respaldo tardío: corre después del margen de espera de la lectura de hoy; si GitHub ya envió, no hace nada.

Que varios disparadores lleguen a la vez no duplica correos:

- **Candado diario** (`veo_agente_envios`, una fila por día). El primero que lo toma envía; los demás reciben `estado: "en_curso"` o `"ya_enviado"`. Si un intento muere a medias (Vercel corta a los 60 s), el candado vence a los 3 min y el siguiente intento lo retoma.
- **Llave de Resend por día y destinatario** (`Idempotency-Key: veo-agente/AAAA-MM-DD/correo`). Aunque se reintente, nadie recibe el correo dos veces. Si un destinatario falla, los demás lo reciben igual y el reintento sólo le llega a quien faltó.
- **Horario.** Antes de las 7:00 el envío diario no corre (`estado: "temprano"`); de 7:00 a 7:59 programa; desde las 8:00 envía.

**Revisión previa (6:00–6:15): aviso temprano para reaccionar antes de las 8:00.** `GET /api/agente/revision` (mismos tokens). Desde las 6:00 el disparador de GitHub llama cada minuto (y el cron de Vercel a las 12:15 UTC = 6:15, de respaldo). El agente hace la misma revisión de la tabla de abajo:

- Lectura completa → `ok` (ya no vuelve a revisar ese día; a las 8:00 el envío diario revisa otra vez).
- Incompleta antes de las 6:15 → `observando` (vuelve a revisar al minuto).
- Incompleta a las 6:15 (o en la primera revisión después) → manda **una sola vez** un aviso «🔎 Revisión previa: posible falla en la lectura de hoy» a quienes tienen la casilla **🔎 Revisión previa 6:15 a.m.** en su tarjeta (aunque estén pausados para el resumen; si nadie la tiene, a los administradores 🛡️) → `avisado`. No le llega nada a nadie más ni cambia el envío de las 8:00: si para entonces los datos cuadran, sale normal; si no, se retiene.
- Desde las 7:55 no corre (`fuera_de_horario`): la revisión la hace el envío diario.

Ojo: las cifras de hoy son reproducciones que Navori va subiendo durante el día. Si las pantallas encienden cerca de las 6:00, a las 6:15 la lectura de hoy puede venir incompleta aunque nada esté mal; si eso pasa seguido, conviene mover el aviso más tarde (`HORA_REVISION` / `MARGEN_REVISION_MIN` en `lib/agente.js`).

**Lectura de hoy: el agente revisa más de una vez.** A las 8:00 Navori puede no haber subido todavía las reproducciones del día (el 13 de diciembre el correo informó «0 de 48 vendidos» y «4 pantallas con incidencia» cuando la pauta sí tenía clientes). Ahora:

- Si la primera lectura de hoy viene vacía, la vuelve a leer a los 5 s (sin caché).
- Si sigue vacía, no envía: responde `estado: "esperando_datos"` y el disparador vuelve a revisar cada 45 s, hasta 15 min después de las 8:00 (`VEO_AGENTE_ESPERA_HOY_MIN`).
**El correo a todos sólo sale si el agente confirma que leyó bien.** Antes de enviar revisa su propia lectura:

| Revisión | Qué exige |
|---|---|
| Cierre de ayer | Corte de las 23:59 con datos de todas las pantallas y cifras posibles (≤ 24 h por día) |
| Lectura de hoy | Navori ya reporta reproducciones de hoy en todas las pantallas |
| Sincronización de Navori | Terminó bien en las últimas 30 h |
| CRM | Predios, movimientos y solicitudes leídos sin error |

- Si alguna falla antes de las 8:15, no envía y vuelve a revisar (`esperando_datos`).
- Si a las 8:15 sigue fallando, **retiene el correo**: no le llega a nadie. Sólo los **administradores del agente** (casilla 🛡️ en su tarjeta de destinatario) reciben un aviso con lo que falló y lo que leyó. El administrador revisa en la app y, si todo cuadra, lo envía con **Enviar ahora a todos**.
- «Enviar ahora» no revisa ni espera: es decisión del administrador. La **✉ Prueba** siempre sale y trae arriba la revisión de la lectura (✔/✖) para ver qué leyó el agente.

Respuesta de `/api/agente/diario`: `estado` = `enviado` | `ya_enviado` (terminado; también el día que se retuvo) · `retenido` (se avisó al administrador) · `en_curso` | `temprano` | `esperando_datos` (reintentar) · HTTP ≠ 200 si falló (reintentar).

**Destinatarios:** la lista que Administración y DG gestionan en la app (tabla `veo_agente_destinatarios`). Cada persona recibe un correo con sus secciones y, si lo activó, el reporte ejecutivo en PDF adjunto. Extras por tarjeta: 🛡️ Administrador del agente (`aviso_admin`: aviso de correo retenido a las 8:15) y 🔎 Revisión previa (`revision_previa`: aviso de las 6:15). (El recorrido de mercado se envía aparte, abajo.) Sólo si esa lista falla se usa `VEO_AGENTE_PARA`.

**Recorrido de mercado (envío manual, aparte del correo diario).** En Agente → «📍 Recorrido de mercado · envío manual»: 1) se carga el PDF del levantamiento (máx. 25 MB y 12 páginas): el navegador convierte cada página en una imagen JPEG de 1600 px con pdf.js (copiado por `scripts/build.mjs` a `/assets/vendor/pdfjs/`) y extrae su texto; 2) el administrador elige a quién (casillas con la lista del agente y/u otros correos; la última selección se recuerda en la columna `recorridos`); 3) envía. **Nunca sale solo** y no tiene que ver con las casillas del correo diario de las 8:00. «Enviarme una prueba» va sólo a los administradores 🛡️. El correo (asunto «Recorrido de Mercado») muestra las páginas **tal cual** como imágenes en línea (cid, sin PDF adjunto) y al final la «Recomendación y análisis del agente»: totales, marcas que más se repiten (prospectos), puntos con más actividad e instituciones/partidos aparte (`inventarioRecorrido`/`analisisRecorrido` en `lib/agente.js`; lee ubicaciones «NN Nombre (n)» o «n anuncios» con anunciantes separados por «•» o numerados). Un recorrido ya enviado pide confirmación para reenviarse. **Calendario/registro** (sólo Admin/DG, en la misma sección): cada PDF se guarda con su «Fecha del recorrido» (columna `fecha`, AAAA-MM-DD; no se aceptan fechas futuras), también con «💾 Guardar en el calendario» sin enviarlo; el calendario marca los días (morado guardado, verde enviado) y por día muestra archivo, quién lo cargó, a quién se envió, «Ver PDF», «Enviar» (a los elegidos del paso 2) y borrar. Archivos en el Space privado (`agente-recorridos/<uuid>.pdf` y `-pN.jpg`), historial en `veo_agente_recorridos` (`db/migraciones/20261217_agente_recorridos.sql`). Rutas (sólo Admin/DG): `/api/agente/recorridos` (GET lista, POST alta), `/texto`, `/firma`, `/:id/enviar`, `/:id/pdf`, DELETE `/:id`.

**Otras formas de dispararlo:**

- **Vista previa sin mandar correo:** `/api/agente/vista-previa` (o `?fecha=AAAA-MM-DD`), con sesión de Administración o DG.
- **«Enviar ahora»** desde el panel de destinatarios: manda de inmediato a todos, sin horario ni candado.
- **«✉ Prueba»** en cada destinatario (Administración y DG): manda el correo de hoy sólo a esa persona, con sus secciones. No toca el candado: el envío de las 8:00 no cambia.
- **Prueba a un solo correo:** `/api/agente/diario?solo=correo@…` (más `&adjunto=1` para el PDF), con el token del disparador.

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
  El navegador sube y descarga con URL firmadas de 15 min; el Space necesita CORS para `https://veocrm.vercel.app` y `https://veo-territorios.vercel.app` (GET, PUT, HEAD). La app agrega sola el origen que falte (copiando la regla existente) la primera vez que un administrador abre el Agente; si las llaves no tienen permiso para cambiar el CORS, queda en los logs como `VEO_SPACES cors` y se agrega a mano en DigitalOcean → Spaces → dooh-media → Settings → CORS.
- **Esquema**: `db/esquema_digitalocean.sql` (idempotente). Cambios futuros: archivos nuevos en `db/migraciones/`, sólo aditivos.
- **Volver a Supabase** en una emergencia: en Vercel poner `VEO_DB_PROVIDER=supabase` y redeploy (los datos nuevos de DigitalOcean habría que copiarlos de regreso).
- **VS Code**: abrir esta carpeta, instalar las extensiones recomendadas (SQLTools + driver PostgreSQL) y conectar a
  «VEO · Producción (DigitalOcean)» desde el panel de SQLTools; pide la contraseña al conectar.
- **Prueba de integración** contra una base de pruebas (nunca `defaultdb`):
  `VEO_TEST_DATABASE_URL=postgres://…/veo_pruebas node --test tests/integracion-pg.cjs`
- **Guardia de conexiones** (`db/migraciones/20261201_guardia_conexiones.sql`): cada minuto, pg_cron cierra las conexiones
  *inactivas* de VEO (>10 min; o >30 s si el servidor llega a 15 conexiones). Historial: `select * from veo_conn_guard_log order by id desc;`
  Ejecuciones: `select * from cron.job_run_details order by start_time desc limit 20;`
