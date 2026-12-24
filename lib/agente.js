/* VEO Territorios · Agente de monitoreo: resumen diario por correo.
 *
 * Disparadores (los dos llaman GET /api/agente/diario; el correo debe salir lo más cerca posible de las 8:00 de Monterrey):
 *   · GitHub Actions (.github/workflows/agente-diario.yml, «Authorization: Bearer AGENTE_TRIGGER_TOKEN»): el principal.
 *     GitHub arranca las tareas programadas con retraso (a veces más de 1 h), así que se programan varias corridas de
 *     madrugada; cada una espera hasta las 8:00:00 en punto y llama, e INSISTE (reintenta cada ~45 s) hasta que el
 *     correo del día conste como enviado.
 *   · Cron de Vercel (vercel.json → crons, 14:20 UTC = 8:20, «Authorization: Bearer CRON_SECRET»): respaldo tardío,
 *     después del margen de espera de la lectura de hoy (si GitHub ya envió, sólo recibe «ya_enviado»).
 * El correo a todos sólo sale si el agente confirma que leyó bien (validarLectura: cierre de ayer, lectura de hoy,
 * sincronización de Navori y CRM). Si no, responde «esperando_datos» y el disparador vuelve a revisar hasta las 8:15;
 * si sigue mal, RETIENE el correo: no le llega a nadie y sólo se avisa a los administradores (aviso_admin), que revisan
 * y lo envían a mano con «Enviar ahora».
 * Envío PROGRAMADO (desde 2026-12-17): si el envío diario corre entre las 7:00 y las 7:59 (cron de Vercel de las 7) y la
 * lectura está completa, deja el correo de cada destinatario programado en Resend (scheduled_at) para las 8:00:00 en
 * punto. Así la hora exacta no depende de que GitHub o Vercel lleguen puntuales (el 16 dic GitHub llegó 10 h tarde).
 * Si a esa hora la lectura no está completa, no programa nada y a las 8:00 sigue el flujo normal (espera / retiene).
 * Revisión previa (GET /api/agente/revision, mismos disparadores y tokens): desde las 6:00 el agente revisa la misma
 * lectura cada ~minuto; si a las 6:15 todavía no puede confirmarla, avisa por correo a quienes tienen marcada la casilla
 * «Revisión previa» (revision_previa; si nadie la tiene, a los administradores) para que alcancen a corregir antes de
 * las 8:00. No le manda nada a nadie más y no toca el envío diario. Registro del día: tabla veo_agente_revisiones.
 * El candado veo_agente_envios (una fila por día) evita duplicados entre disparadores; si un intento muere a medias
 * (p. ej. Vercel lo corta a los 60 s), el candado vence a los CANDADO_MIN minutos y el siguiente intento lo retoma. Cada
 * correo del envío diario lleva una «Idempotency-Key» de Resend por día y destinatario: un reintento nunca le manda
 * dos veces el correo a la misma persona. Antes de las 7:55 el envío diario no corre (responde «temprano»).
 * El agente lee la base de datos, revisa las cámaras y manda el correo con Resend; de la base sólo escribe su candado.
 *
 * Qué vigila:
 *   · Pantallas (Navori, día de ayer): ocupación del día (VENTA + FILLER contra 6,480 slots) y clientes de pauta
 *     vendida y de filler con spots y slots, igual que la vista de la app; pantallas sin datos o con pocas horas
 *     reproducidas, sincronización atrasada o con fallas, y datos imposibles (más de 24 h en un día).
 *     Ojo: la sincronización de Navori vuelve a bajar cada día a la noche siguiente y entonces le suma las
 *     reproducciones del día nuevo (los días cerrados quedan al doble). A las 8:00 el día de ayer todavía conserva
 *     su lectura buena de la noche anterior, por eso aquí no se compara contra días previos.
 *     Las cifras de pantallas salen del corte de las 23:59 (tabla veo_navori_cierre, la llena pg_cron: ver
 *     db/migraciones/20261208_corte_navori.sql): lo que mostraba la app al cierre del día. Si no hay corte, se usa
 *     la lectura actual de Navori y se avisa en el correo.
 *   · Cámaras: que Hik-Connect entregue la liga en vivo de cada una.
 *   · CRM: predios activos por fase, movimientos de las últimas 24 h, solicitudes de avance pendientes, predios
 *     sin movimiento.
 *   · Predios y documentos: expediente de cierre incompleto, permiso municipal rechazado, predios sin broker.
 *
 * Destinatarios: la lista que Administración/DG administra en la app (tabla veo_agente_destinatarios; cada quien con
 * sus secciones y, si lo activó, el reporte ejecutivo en PDF adjunto). Sólo si esa lista no existe o falla se usa la
 * variable VEO_AGENTE_PARA (un correo a todos con todas las secciones).
 *
 * Variables (sólo en Vercel): RESEND_API_KEY, CRON_SECRET, AGENTE_TRIGGER_TOKEN (el mismo valor que el secreto de
 * GitHub), VEO_AGENTE_DE (opcional; remitente con dominio validado en Resend), VEO_AGENTE_PARA (respaldo),
 * VEO_AGENTE_PUNTOS=0 (opcional: quita el resumen nuevo de «Puntos de atención» del envío diario),
 * VEO_AGENTE_ESPERA_HOY_MIN (opcional, 15 por omisión: minutos después de las 8:00 que se espera la lectura de hoy).
 */
'use strict';
const pgrest = require('./pgrest.js');
const hik = require('./hikconnect.js');
const navori = require('./navori.js');
const { CAPACIDAD_SLOTS } = navori;
const LOGO = require('./logo-veo.js'); // logo de VEO embebido (para incrustarlo en el correo)
const LOGO_CID = 'logo-veo'; // identificador del adjunto en línea (cid:logo-veo)

const src = { db: pgrest, hik, navori, vnnox: require('./vnnox'), electrico: require('./electrico'), fetch: (...a) => fetch(...a), now: () => new Date(), dormir: ms => new Promise(r => setTimeout(r, ms)),
  // Genera el PDF del reporte ejecutivo con un navegador headless (las pruebas lo sustituyen).
  reportePdf: () => require('./reporte-pdf').generarPdf({ base: APP_URL, token: String(process.env.AGENTE_TRIGGER_TOKEN || process.env.CRON_SECRET || '').trim() }) };
const TZ = 'America/Monterrey';
const APP_URL = 'https://veocrm.vercel.app';
const REMITENTE_PRUEBA = 'VEO Territorios <onboarding@resend.dev>';
// Secciones (tableros) del correo que cada destinatario puede recibir (columnas ver_* en veo_agente_destinatarios).
const SECCIONES = ['alertas', 'cierre', 'hoy', 'estatus', 'crm', 'predios'];
const TODAS_SECCIONES = Object.fromEntries(SECCIONES.map(k => [k, true]));

// Primer nombre a partir del correo (oscar_eguia@vantamedia.mx → «Oscar»), para un saludo personalizado.
function nombreDeEmail(email) {
  const local = String(email || '').split('@')[0] || '';
  const first = local.split(/[._+\-]/).filter(Boolean)[0] || '';
  return first ? first.charAt(0).toUpperCase() + first.slice(1).toLowerCase() : '';
}

// Frase del día: cambia cada día (determinista por fecha) para que el saludo no sea siempre igual.
// Mezcla frases positivas con algunas según la temporada en Monterrey (frío dic–feb, calor jun–sep).
const FRASES_GENERALES = [
  'Espero que tengas un excelente día.',
  'Que hoy sea un día productivo y con buenas noticias.',
  'Arranquemos con todo: hoy será un gran día.',
  'Que te rinda el día y todo fluya con calma.',
  'Un día más para construir algo grande. ¡Ánimo!',
  'Pequeños pasos, grandes resultados. ¡Vamos!',
  'Que la energía buena te acompañe toda la jornada.',
  'Gracias por tu esfuerzo; hoy promete.',
  'Respira, enfócate y disfruta el día.',
  'Hoy acuérdate de hacer una pausa y cuidarte.',
  'Que no falten los buenos momentos hoy.',
  'Con actitud positiva todo sale mejor. ¡A darle!',
  'Que hoy encuentres una razón para sonreír.',
  'Paso a paso llegamos lejos. ¡Buen día!',
  'Hoy es un buen día para lograr cosas buenas.',
];
const FRASES_FRIO = [
  'Abrígate bien, que la mañana viene fresca. ¡Cuídate!',
  'Hoy hará fresco: un café calientito y con todo.',
  'Cúbrete del frío y arranca con energía.',
  'Temporada de frentes fríos: ponte algo abrigador hoy.',
];
const FRASES_CALOR = [
  'Hidrátate bien, que el día viene caluroso. ¡Cuídate!',
  'Con este calor, no olvides tomar agua y buscar sombra.',
  'Día caluroso: mantente fresco y con buena actitud.',
];
function fraseDelDia(fecha) {
  const ymd = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(fecha));
  const [y, m, d] = ymd.split('-').map(Number);
  const idx = Math.floor(Date.UTC(y, m - 1, d) / 86400000);
  const pool = (m === 12 || m <= 2) ? FRASES_GENERALES.concat(FRASES_FRIO)
    : (m >= 6 && m <= 9) ? FRASES_GENERALES.concat(FRASES_CALOR)
    : FRASES_GENERALES;
  return pool[((idx % pool.length) + pool.length) % pool.length];
}
// Fecha calendario en Monterrey (YYYY-MM-DD): llave del candado diario.
function fechaMonterrey(fecha) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(fecha));
}
// Minutos transcurridos del día en Monterrey (0-1439).
function minutosMonterrey(fecha) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(fecha)).map(x => [x.type, x.value]));
  return Number(p.hour) * 60 + Number(p.minute);
}
const HORA_ENVIO = 8 * 60; // 8:00 en Monterrey
const HORA_PROGRAMAR = 7 * 60; // de 7:00 a 7:59 el envío diario se PROGRAMA en Resend para las 8:00:00; antes responde «temprano»
const TOLERANCIA_MIN = 5;  // la revisión previa deja de correr a las 7:55
// Las 8:00:00 de Monterrey de un día (Monterrey es UTC-6 todo el año: sin horario de verano desde 2022).
const ochoEnPunto = ymd => new Date(`${ymd}T14:00:00.000Z`).toISOString();
const CANDADO_MIN = 3;     // un candado sin resend_id más viejo que esto es de un intento que murió (Vercel corta a los 60 s)
// Lectura de hoy: si a las 8:00 Navori todavía no reporta reproducciones del día, el envío diario NO informa «0 vendidos»:
// responde «esperando_datos» y el disparador vuelve a preguntar (cada ~45 s) hasta VEO_AGENTE_ESPERA_HOY_MIN minutos
// después de las 8:00 (15 por omisión). Pasado ese margen manda el correo marcando la lectura de hoy como pendiente.
const esperaHoyMin = () => { const n = Number(String(process.env.VEO_AGENTE_ESPERA_HOY_MIN ?? '').trim() || 15); return Number.isFinite(n) ? Math.max(0, Math.min(120, Math.round(n))) : 15; };
// Revisión previa: empieza a las 6:00; si a las 6:15 (o en la primera revisión después) la lectura sigue incompleta,
// avisa una sola vez a los revisores. Desde las 7:55 ya no corre: la revisión la hace el envío diario.
const HORA_REVISION = 6 * 60;
const MARGEN_REVISION_MIN = 15;
const REINTENTO_HOY_MS = 5000; // dentro de una misma revisión, una segunda lectura de Navori antes de darla por vacía
const PHASE_LABEL = { BUSQUEDA_FACTIBILIDAD: 'Búsqueda / Factibilidad', PRIMER_CONTACTO: 'Primer contacto', SEGUIMIENTO: 'Seguimiento', CIERRE: 'Cierre', EN_OPERACION: 'En operación' };
const PHASES = Object.keys(PHASE_LABEL);
const PERMISO = { no_iniciado: 'no iniciado', en_tramite: 'en trámite', autorizado: 'autorizado', rechazado: 'rechazado' };
const EXPEDIENTE = [['contrato', 'Contrato'], ['memoria_calculo', 'Memoria de cálculo'], ['factibilidad_electrica', 'Factibilidad eléctrica'], ['programa_obra', 'Programa de obra']];
// Umbrales
const DIAS_SIN_MOVIMIENTO = 14;
const HORAS_SOLICITUD = 48;
const HORAS_SYNC = 30;
const HORAS_MINIMAS = 10; // un día normal suma ~16-17 h de contenido por pantalla (sin «Default media»)

// ── Consultas fijas (sin texto del usuario) ──
const NAVORI_AYER = `
with ref as (select $1::date as ayer),
uno as (
  -- una fila por creativo y pantalla (mismo criterio que lib/navori.js)
  select a.group_name as g, a.content_name as n,
         lower(coalesce(nullif(max(a.media_tags),''), nullif(max(a.tags),''), '')) as t,
         coalesce(nullif(trim(max(a.customer_name)),''), 'Sin cliente') as c,
         max(a.impressions) as i,
         greatest(1, round(coalesce(max(a.duration_ms),10000) / 10000.0))::int as s,
         coalesce(max(a.duration_ms),10000) as ms,
         max(a.synced_at) as sy
    from navori_analytics a, ref
   where a.report_date = ref.ayer
     and lower(trim(coalesce(a.content_name,''))) <> 'default media'
   group by a.group_name, a.content_name)`;
const SQL_PANTALLAS = `${NAVORI_AYER}
select g as pantalla, round(sum(i::numeric*ms)/3600000, 1)::float as horas, max(sy) as sincronizado
  from uno group by 1 order by 1`;
const SQL_CLIENTES = `${NAVORI_AYER}
select g as pantalla, case when t like '%venta%' then 'venta' else 'filler' end as tipo, c as cliente,
       sum(i)::bigint as spots, sum(i*s)::bigint as slots
  from uno
 where t like '%venta%' or t like '%filler%'
 group by 1,2,3
 order by 1, 2 desc, 4 desc, 3`;
// Corte de las 23:59 (db/migraciones/20261208_corte_navori.sql): lo que mostraba la app al cierre del día.
const SQL_CORTE = `select pantalla, horas::float as horas, sincronizado, capturado_at, clientes from veo_navori_cierre where fecha = $1::date order by pantalla`;
const SQL_AYER = `select ((now() at time zone '${TZ}')::date - 1)::text as ayer`;
const SQL_SYNC = `
select max(finished_at) filter (where status='SUCCESS') as ultimo_ok,
       count(*) filter (where status<>'SUCCESS' and started_at > now() - interval '24 hours')::int as fallas,
       max(left(error_message,200)) filter (where status<>'SUCCESS' and started_at > now() - interval '24 hours') as error
  from navori_sync_log`;
// Clientes de pauta vendida de un día, por pantalla (respaldo cuando no hay corte de las 23:59).
const SQL_VENDIDOS_DIA = `${NAVORI_AYER}
select g as pantalla, array_agg(distinct c order by c) as vendidos_dia from uno where t like '%venta%' group by g order by g`;
// Cancelado / On Hold se leen vía to_jsonb para no fallar si la columna aún no existe en la base.
const SQL_PREDIOS = `
select p.id, p.code, p.alias, p.phase, p.permiso_status, p.clausula_condicional, p.broker_id, u.display_name as broker,
       coalesce((to_jsonb(p)->>'cancelled')::boolean, false) as cancelled, to_jsonb(p)->>'cancelled_reason' as cancelled_reason,
       coalesce((to_jsonb(p)->>'on_hold')::boolean, false) as on_hold, to_jsonb(p)->>'on_hold_reason' as on_hold_reason,
       greatest(p.updated_at, (select max(a.created_at) from veo_activity a where a.predio_id = p.id)) as ultimo_movimiento,
       array(select distinct d.doc_type from veo_documents d where d.predio_id = p.id) as docs
  from veo_predios p left join veo_users u on u.id = p.broker_id
 where p.active
 order by p.code`;
const SQL_ACTIVIDAD = `
select a.kind, a.detail, a.user_name, a.created_at, p.code, p.alias
  from veo_activity a left join veo_predios p on p.id = a.predio_id
 where a.created_at > now() - interval '24 hours' and a.kind <> 'credenciales'
 order by a.created_at desc`;
const SQL_SOLICITUDES = `
select code, alias, from_phase, to_phase, requester_name, created_at
  from veo_requests where status = 'pendiente' order by created_at`;

// ── Recolección ──
async function seguro(etiqueta, fn, errores) {
  try { return await fn(); } catch (e) { console.error('VEO_AGENTE', etiqueta, String(e && e.message || e).slice(0, 160)); errores.push(etiqueta); return null; }
}
// `fecha` (AAAA-MM-DD, opcional): día de pantallas a revisar; por omisión, ayer en Monterrey.
async function recolectar(fecha) {
  const db = src.db, errores = [];
  const ayer = /^\d{4}-\d{2}-\d{2}$/.test(String(fecha || '')) ? String(fecha) : await seguro('fecha', async () => (await db.raw(SQL_AYER))[0].ayer, errores);
  const [nav, antier, hoy, sync, predios, actividad, solicitudes, camaras] = await Promise.all([
    ayer ? seguro('Navori', () => leerNavori(ayer), errores) : null,
    ayer ? seguro('Navori (día anterior)', () => vendidosDia(diaAnterior(ayer)), errores) : null,
    seguro('Navori (hoy)', leerHoy, errores),
    seguro('Navori (sincronización)', async () => (await db.raw(SQL_SYNC))[0] || null, errores),
    seguro('predios', () => db.raw(SQL_PREDIOS), errores),
    seguro('actividad', () => db.raw(SQL_ACTIVIDAD), errores),
    seguro('solicitudes', () => db.raw(SQL_SOLICITUDES), errores),
    seguro('cámaras', revisarCamaras, errores),
  ]);
  return { ayer, ...(nav || { pantallas: null, clientes: null, fuente: null }), antier, hoy, sync, predios, actividad, solicitudes, camaras, errores, generado: src.now().toISOString() };
}
// Pauta de hoy, sin caché y leída más de una vez: si la primera lectura viene vacía, se vuelve a leer a los 5 s.
const hoyVacio = h => !!h && !Object.values(h.pantallas || {}).some(p => (p.venta || []).length || (p.filler || []).length);
async function leerHoy() {
  const leer = async () => { if (typeof src.navori._reset === 'function') src.navori._reset(); return src.navori.pauta(); };
  let h = await leer();
  if (hoyVacio(h)) { await src.dormir(REINTENTO_HOY_MS); h = await leer(); }
  return h;
}
// Día calendario anterior (AAAA-MM-DD).
function diaAnterior(ymd) { return new Date(new Date(ymd + 'T12:00:00Z').getTime() - 86400000).toISOString().slice(0, 10); }
// Clientes de pauta vendida por pantalla de un día: { RC_ORI: ['Cliente', ...], ... }. Primero el corte de las 23:59
// (los nombres de clientes no cambian aunque la re-sincronización duplique reproducciones). null si no hay datos.
async function vendidosDia(fecha) {
  const db = src.db;
  let corte = [];
  try { corte = await db.raw(SQL_CORTE, [fecha]); } catch (e) { if (e && e.code !== '42P01') throw e; }
  const mapa = corte.length
    ? Object.fromEntries(corte.map(r => [r.pantalla, (typeof r.clientes === 'string' ? JSON.parse(r.clientes) : r.clientes || []).filter(c => c.tipo === 'venta').map(c => c.cliente)]))
    : Object.fromEntries((await db.raw(SQL_VENDIDOS_DIA, [fecha])).filter(r => r.pantalla).map(r => [r.pantalla, r.vendidos_dia || []]));
  return Object.keys(mapa).length ? mapa : null;
}
// Primero el corte de las 23:59. Si ese día no hay corte (o la tabla aún no existe), la lectura actual de Navori.
async function leerNavori(fecha) {
  const db = src.db;
  let corte = [];
  try { corte = await db.raw(SQL_CORTE, [fecha]); } catch (e) { if (e && e.code !== '42P01') throw e; }
  if (corte.length) return {
    fuente: 'corte', capturado: corte.reduce((m, r) => (!m || r.capturado_at > m ? r.capturado_at : m), null),
    pantallas: corte.map(r => ({ pantalla: r.pantalla, horas: r.horas, sincronizado: r.sincronizado })),
    clientes: corte.flatMap(r => (typeof r.clientes === 'string' ? JSON.parse(r.clientes) : r.clientes || []).map(c => ({ pantalla: r.pantalla, ...c }))),
  };
  const [pantallas, clientes] = await Promise.all([db.raw(SQL_PANTALLAS, [fecha]), db.raw(SQL_CLIENTES, [fecha])]);
  return { fuente: 'actual', pantallas, clientes };
}
async function revisarCamaras() {
  if (!src.hik.configured()) return null;
  const [tel, pot, r] = await Promise.all([src.vnnox.conTelemetria(src.hik.cameraList()), src.electrico.potencia(), Promise.all(src.hik.cameraList().map(c => src.hik.getCameraStream(c.id, 'sub')))]);
  const lista = await src.electrico.conPotencia(tel, pot);
  return lista.map((c, i) => ({ id: c.id, nombre: `${c.site} · ${c.view}`, pantalla: c.navori, ok: r[i]?.source === 'live', info: c.info || null }));
}

// ── Análisis ──
const horasDesde = (iso, now) => (now - new Date(iso)) / 3600000;
// Arma una pantalla con sus totales de VENTA/FILLER y su ocupación, igual que la vista de la app.
function armarPantalla(g, nombre, venta, filler, horas) {
  const suma = (l, k) => l.reduce((t, x) => t + Number(x[k] || 0), 0);
  const tv = { spots: suma(venta, 'spots'), slots: suma(venta, 'slots') };
  const tf = { spots: suma(filler, 'spots'), slots: suma(filler, 'slots') };
  const usados = tv.slots + tf.slots, pct = Math.round(100 * usados / CAPACIDAD_SLOTS);
  const h = horas == null ? null : Number(horas), confiable = h == null ? true : h <= 24;
  return {
    pantalla: g, nombre: nombre || '', venta, filler, totalVenta: tv, totalFiller: tf,
    totalSpots: tv.spots + tf.spots, usados, libre: Math.max(0, CAPACIDAD_SLOTS - usados), pct, horas: h, confiable,
  };
}
function analizar(d) {
  const now = new Date(d.generado), alertas = [];
  const alerta = (nivel, area, texto) => alertas.push({ nivel, area, texto });

  // Pantallas (Navori): ocupación del día y clientes de VENTA y FILLER, como en la app
  const pantallas = [];
  if (d.pantallas) {
    const nombre = Object.fromEntries(src.hik.cameraList().map(c => [c.navori, `${c.site} · ${c.view}`]));
    const grupos = [...new Set([...Object.keys(nombre), ...d.pantallas.map(r => r.pantalla)])].filter(Boolean).sort();
    const imposibles = [];
    for (const g of grupos) {
      const fila = d.pantallas.find(r => r.pantalla === g), base = { pantalla: g, nombre: nombre[g] || '' };
      if (!fila) { pantallas.push({ ...base, sinDatos: true }); alerta('alta', 'Pantallas', `${g}: Navori no tiene reproducciones de ayer. Puede estar apagada o sin sincronizar.`); continue; }
      const lista = tipo => (d.clientes || []).filter(c => c.pantalla === g && c.tipo === tipo).map(c => ({ cliente: c.cliente, spots: Number(c.spots), slots: Number(c.slots) }));
      const p = { ...base, ...armarPantalla(g, base.nombre, lista('venta'), lista('filler'), fila.horas), sincronizado: fila.sincronizado };
      pantallas.push(p);
      const horas = p.horas;
      if (!p.confiable) imposibles.push(`${g} (${horas} h)`);
      else if (p.pct > 100) alerta('media', 'Pantallas', `${g}: programación al ${p.pct} % de su capacidad (${fmt(p.usados)} de ${fmt(CAPACIDAD_SLOTS)} slots).`);
      if (horas < HORAS_MINIMAS) alerta('alta', 'Pantallas', `${g}: ayer sólo reprodujo ${horas} h de contenido (un día normal ronda 16-17 h). Puede haber estado apagada parte del día.`);
    }
    if (d.fuente === 'actual') alerta('media', 'Pantallas', `No hay corte de las 23:59 del ${diaLargo(d.ayer)}; las cifras de pantallas son la lectura actual de Navori y pueden no coincidir con el cierre del día.`);
    if (imposibles.length) alerta('media', 'Pantallas', `Navori reporta más de 24 horas reproducidas en un día: ${imposibles.join(', ')}. La sincronización sumó dos días y la ocupación no es confiable.`);
  }
  // Pantallas hoy: la lectura en vivo de la app (misma fuente que la vista «hoy»), con corte a esta mañana.
  let pantallasHoy = null, hoyActualizado = null;
  if (d.hoy && d.hoy.pantallas) {
    hoyActualizado = d.hoy.periodo && d.hoy.periodo.actualizado;
    const nombre = Object.fromEntries(src.hik.cameraList().map(c => [c.navori, `${c.site} · ${c.view}`]));
    const grupos = [...new Set([...Object.keys(nombre), ...Object.keys(d.hoy.pantallas)])].filter(Boolean).sort();
    pantallasHoy = grupos.map(g => {
      const pr = d.hoy.pantallas[g];
      return pr ? armarPantalla(g, nombre[g], pr.venta || [], pr.filler || [], null) : { pantalla: g, nombre: nombre[g] || '', sinDatos: true };
    });
  }

  // Lectura de hoy pendiente: Navori respondió pero aún no tiene ninguna reproducción del día (o la lectura falló).
  // No es una falla de las pantallas: no se reporta «0 vendidos» ni «sin datos» como incidencia.
  const hoyPendiente = (d.errores || []).includes('Navori (hoy)') || hoyVacio(d.hoy);
  if (hoyPendiente) pantallasHoy = null;

  if (d.sync) {
    if (!d.sync.ultimo_ok || horasDesde(d.sync.ultimo_ok, now) > HORAS_SYNC) alerta('alta', 'Pantallas', `La sincronización de Navori no ha terminado bien desde ${d.sync.ultimo_ok ? fecha(d.sync.ultimo_ok) : 'nunca'}`);
    if (d.sync.fallas > 0) alerta('media', 'Pantallas', `La sincronización de Navori falló ${d.sync.fallas} ${d.sync.fallas === 1 ? 'vez' : 'veces'} en las últimas 24 h${d.sync.error ? `: ${d.sync.error}` : ''}.`);
  }
  for (const c of d.camaras || []) if (!c.ok) alerta('alta', 'Cámaras', `${c.nombre}: Hik-Connect no entregó la señal en vivo.`);

  // CRM (los predios cancelados no cuentan en el total ni en las fases; los que están en pausa no son "estancados")
  const todos = d.predios || [];
  const predios = todos.filter(p => !p.cancelled);
  const porFase = PHASES.map(f => ({ fase: f, etiqueta: PHASE_LABEL[f], n: predios.filter(p => p.phase === f).length }));
  const solicitudes = (d.solicitudes || []).map(s => ({ ...s, horas: Math.round(horasDesde(s.created_at, now)) }));
  for (const s of solicitudes) if (s.horas > HORAS_SOLICITUD) alerta('media', 'CRM', `${s.code || ''} ${s.alias || ''}: solicitud de ${s.requester_name || 'un broker'} para pasar a ${PHASE_LABEL[s.to_phase] || s.to_phase} lleva ${Math.round(s.horas / 24)} días sin respuesta.`);
  const estancados = predios.filter(p => p.phase !== 'EN_OPERACION' && !p.on_hold && p.ultimo_movimiento && horasDesde(p.ultimo_movimiento, now) > DIAS_SIN_MOVIMIENTO * 24)
    .map(p => ({ ...p, dias: Math.floor(horasDesde(p.ultimo_movimiento, now) / 24) })).sort((a, b) => b.dias - a.dias);
  if (estancados.length) alerta('media', 'CRM', `${estancados.length} ${estancados.length === 1 ? 'predio lleva' : 'predios llevan'} más de ${DIAS_SIN_MOVIMIENTO} días sin movimiento.`);

  // Predios y documentos
  const expedientes = [];
  for (const p of predios) {
    const docs = new Set(p.docs || []);
    if (['CIERRE', 'EN_OPERACION'].includes(p.phase)) {
      const faltan = EXPEDIENTE.filter(([k]) => !docs.has(k)).map(([, l]) => l);
      if (p.permiso_status !== 'autorizado') faltan.push(`Permiso municipal (${PERMISO[p.permiso_status] || p.permiso_status || 'sin dato'})`);
      if (!p.clausula_condicional) faltan.push('Cláusula suspensiva');
      if (faltan.length) {
        expedientes.push({ code: p.code, alias: p.alias, fase: PHASE_LABEL[p.phase], faltan });
        if (p.phase === 'EN_OPERACION') alerta('alta', 'Predios', `${p.code} ${p.alias || ''} está EN OPERACIÓN con el expediente incompleto: falta ${faltan.join(', ')}.`);
      }
    }
    if (p.permiso_status === 'rechazado') alerta('alta', 'Predios', `${p.code} ${p.alias || ''}: el permiso municipal fue rechazado.`);
    if (!p.broker_id) alerta('media', 'Predios', `${p.code} ${p.alias || ''} no tiene broker asignado.`);
  }

  for (const e of d.errores || []) alerta('alta', 'Agente', `No se pudo revisar: ${e}.`);
  alertas.sort((a, b) => (a.nivel === b.nivel ? 0 : a.nivel === 'alta' ? -1 : 1));
  const actividad = d.actividad || [];
  const puntos = puntosAtencion({ pantallas, pantallasHoy, antier: d.antier, camaras: d.camaras, todos, actividad, estancados, solicitudes, hayNavori: !!d.pantallas });
  if (hoyPendiente) puntos.hoy = { pendiente: true, ultimoSync: (d.sync && d.sync.ultimo_ok) || null };
  return { ayer: d.ayer, generado: d.generado, fuente: d.fuente, capturado: d.capturado, errores: d.errores || [], alertas, pantallas, pantallasHoy, hoyActualizado, hoyPendiente, camaras: d.camaras, sync: d.sync, porFase, total: predios.length, actividad, solicitudes, estancados, expedientes, puntos };
}

// ── Validación de la lectura: el correo a todos sólo sale si el agente confirma que leyó bien ──
// Cada revisión: { nombre, ok, detalle }. Si alguna falla, el envío diario espera (hasta las 8:15) y, si sigue mal,
// se RETIENE: no le llega a nadie y sólo se avisa a los administradores (aviso_admin), que revisan y envían a mano.
function validarLectura(r) {
  const esperadas = [...new Set(src.hik.cameraList().map(c => c.navori).filter(Boolean))];
  const err = new Set(r.errores || []);
  const checks = [];
  const faltan = (lista, sin) => esperadas.filter(g => { const p = (lista || []).find(x => x.pantalla === g); return !p || sin(p); });
  // Cierre de ayer: corte de las 23:59, todas las pantallas con datos y cifras posibles (≤ 24 h).
  if (err.has('Navori') || !r.pantallas || !r.pantallas.length) checks.push({ nombre: 'Cierre de ayer', ok: false, detalle: 'No se pudo leer el cierre de ayer de Navori.' });
  else {
    const sin = faltan(r.pantallas, p => p.sinDatos), raras = r.pantallas.filter(p => p.confiable === false).map(p => `${p.pantalla} (${p.horas} h)`);
    const prob = [sin.length && `sin datos en ${listaY(sin)}`, r.fuente !== 'corte' && 'no hay corte de las 23:59 (se usó la lectura actual)', raras.length && `cifras imposibles en ${listaY(raras)}`].filter(Boolean);
    checks.push({ nombre: 'Cierre de ayer', ok: !prob.length, detalle: prob.length ? capital(prob.join('; ')) + '.' : `Corte de las 23:59 con datos de las ${esperadas.length} pantallas.` });
  }
  // Lectura de hoy: Navori ya reporta reproducciones de hoy en todas las pantallas.
  if (err.has('Navori (hoy)') || r.hoyPendiente) checks.push({ nombre: 'Lectura de hoy', ok: false, detalle: 'Navori todavía no reporta reproducciones de hoy.' });
  else if (!r.pantallasHoy) checks.push({ nombre: 'Lectura de hoy', ok: false, detalle: 'No se pudo leer la pauta de hoy.' });
  else {
    const sin = faltan(r.pantallasHoy, p => p.sinDatos);
    checks.push({ nombre: 'Lectura de hoy', ok: !sin.length, detalle: sin.length ? `Sin datos de hoy en ${listaY(sin)}.` : `Datos de hoy en las ${esperadas.length} pantallas${r.hoyActualizado ? ` (sincronizado ${fecha(r.hoyActualizado)})` : ''}.` });
  }
  // Sincronización de Navori reciente.
  const ult = r.sync && r.sync.ultimo_ok;
  const syncOk = !err.has('Navori (sincronización)') && ult && horasDesde(ult, new Date(r.generado)) <= HORAS_SYNC;
  checks.push({ nombre: 'Sincronización de Navori', ok: !!syncOk, detalle: syncOk ? `Última sincronización correcta: ${fecha(ult)}.` : `La sincronización no ha terminado bien desde ${ult ? fecha(ult) : 'hace más de un día'}.` });
  // CRM: predios, movimientos y solicitudes leídos sin error.
  const crmErr = ['predios', 'actividad', 'solicitudes'].filter(k => err.has(k));
  checks.push({ nombre: 'CRM', ok: !crmErr.length, detalle: crmErr.length ? `No se pudo leer: ${listaY(crmErr)}.` : `${r.total} predios activos leídos.` });
  for (const c of checks) c.detalle = c.detalle.replace(/\.\.$/, '.'); // «8:13 a.m..» → «8:13 a.m.»
  return { ok: checks.every(c => c.ok), checks };
}

// ── Puntos de atención: análisis del agente (meta: 12 clientes vendidos por pantalla) ──
const META_CLIENTES = 12;
const normCliente = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toUpperCase();
const listaY = xs => (xs.length <= 1 ? (xs[0] || '') : `${xs.slice(0, -1).join(', ')} y ${xs[xs.length - 1]}`);
const plural = (n, uno, varios) => `${n} ${n === 1 ? uno : varios}`;
const sitioDe = nombre => String(nombre || '').split(' · ')[0];

// Clientes vendidos por pantalla contra la meta de 12, comparados con un día previo ({pantalla: [clientes]} o null).
function resumenClientes(pantallas, previo) {
  if (!pantallas || !pantallas.length) return null;
  const filas = pantallas.map(p => {
    if (p.sinDatos) return { pantalla: p.pantalla, nombre: p.nombre, sinDatos: true, vendidos: 0, clientes: [] };
    const clientes = [...new Map(p.venta.map(x => [normCliente(x.cliente), x.cliente])).values()];
    const vendidos = clientes.length, antes = previo && previo[p.pantalla];
    const fila = { pantalla: p.pantalla, nombre: p.nombre, clientes, vendidos, filler: Math.max(0, META_CLIENTES - vendidos), pct: Math.round(100 * Math.min(vendidos, META_CLIENTES) / META_CLIENTES) };
    if (antes) {
      const a = new Set(antes.map(normCliente)), b = new Set(clientes.map(normCliente));
      fila.antes = new Set(antes.map(normCliente)).size;
      fila.entraron = clientes.filter(c => !a.has(normCliente(c)));
      fila.salieron = [...new Map(antes.filter(c => !b.has(normCliente(c))).map(c => [normCliente(c), c])).values()];
    }
    return fila;
  });
  const meta = META_CLIENTES * filas.length;
  const total = filas.reduce((t, f) => t + f.vendidos, 0);
  const haciaMeta = filas.reduce((t, f) => t + Math.min(f.vendidos, META_CLIENTES), 0);
  const comparables = filas.filter(f => f.antes != null);
  const totalPrevio = previo && comparables.length ? comparables.reduce((t, f) => t + f.antes, 0) + filas.filter(f => !f.sinDatos && f.antes == null).reduce((t, f) => t + f.vendidos, 0) : null;
  return { filas, meta, total, pct: Math.round(100 * haciaMeta / meta), falta: Math.max(0, meta - haciaMeta), totalPrevio, delta: totalPrevio == null ? null : total - totalPrevio };
}
// Clientes que compraron algunas pantallas pero no todas: oportunidad de venta cruzada.
function ventaCruzada(R) {
  const filas = R.filas.filter(f => !f.sinDatos && f.vendidos < META_CLIENTES);
  const todas = R.filas.filter(f => !f.sinDatos);
  const mapa = new Map();
  for (const f of todas) for (const c of f.clientes) { const k = normCliente(c); if (!mapa.has(k)) mapa.set(k, { cliente: c, en: [] }); mapa.get(k).en.push(f.pantalla); }
  return [...mapa.values()].map(x => ({ ...x, faltan: filas.map(f => f.pantalla).filter(g => !x.en.includes(g)) }))
    .filter(x => x.faltan.length && x.en.length).sort((a, b) => b.en.length - a.en.length || a.cliente.localeCompare(b.cliente));
}
// verboSale: [singular, plural, preposición], p. ej. ['salió', 'salieron', 'de'] o ['aún no aparece', 'aún no aparecen', 'en'].
function movimientosClientes(R, verboSale) {
  const m = [], nombres = xs => `${listaY(xs.slice(0, 3))}${xs.length > 3 ? ` y ${xs.length - 3} más` : ''}`;
  // Un cliente que sale de una pantalla y entra en otra es un cambio de pantalla, no una baja más un alta.
  const entra = R.filas.flatMap(f => (f.entraron || []).map(c => ({ c, g: f.pantalla })));
  const sale = R.filas.flatMap(f => (f.salieron || []).map(c => ({ c, g: f.pantalla })));
  const usados = new Set();
  for (const s of sale) {
    const e = entra.find(x => !usados.has(x) && normCliente(x.c) === normCliente(s.c));
    if (e) { usados.add(e); usados.add(s); m.push(`${e.c} se cambió de ${s.g} a ${e.g}`); }
  }
  for (const f of R.filas) {
    const ent = entra.filter(x => x.g === f.pantalla && !usados.has(x)).map(x => x.c);
    const sal = sale.filter(x => x.g === f.pantalla && !usados.has(x)).map(x => x.c);
    if (ent.length) m.push(`${ent.length > 1 ? 'entraron' : 'entró'} ${nombres(ent)} en ${f.pantalla}`);
    if (sal.length) m.push(`${sal.length > 1 ? verboSale[1] : verboSale[0]} ${nombres(sal)} ${verboSale[2]} ${f.pantalla}`);
  }
  return m;
}
const capital = s => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
function tonoDe(delta) { return delta == null ? 'igual' : delta > 0 ? 'sube' : delta < 0 ? 'baja' : 'igual'; }
// Consejo común: dónde está la mayor oportunidad (pantallas en 0 o la más baja) y cuánto falta para la meta.
function consejoPantallas(R, enfoque) {
  const c = [], con = R.filas.filter(f => !f.sinDatos);
  const ceros = con.filter(f => f.vendidos === 0);
  if (ceros.length) {
    const sitios = [...new Set(ceros.map(f => sitioDe(f.nombre)).filter(Boolean))];
    c.push(`${listaY(ceros.map(f => f.pantalla))} ${ceros.length > 1 ? 'siguen' : 'sigue'} con 0 de ${META_CLIENTES} clientes vendidos: ahí está la mayor oportunidad${sitios.length ? `; prioricemos la venta en ${listaY(sitios)}` : ''}.`);
  } else if (con.length) {
    const baja = [...con].sort((a, b) => a.vendidos - b.vendidos)[0];
    if (baja.vendidos < META_CLIENTES) c.push(`${baja.pantalla} es la pantalla con menos venta (${baja.vendidos} de ${META_CLIENTES}): enfoquemos la prospección ahí.`);
  }
  if (enfoque === 'cruzada') {
    const vc = ventaCruzada(R).slice(0, 2);
    for (const x of vc) c.push(`${x.cliente} ya compró ${listaY(x.en)}: ofrécele también ${listaY(x.faltan)}.`);
  }
  c.push(R.falta ? `Faltan ${plural(R.falta, 'cliente', 'clientes')} para la meta de ${R.meta} (${META_CLIENTES} por pantalla).` : `¡Meta cumplida: ${META_CLIENTES} clientes vendidos en todas las pantallas! El reto ahora es sostenerla.`);
  return c.join(' ');
}
function comentarioAyer(R) {
  const base = `${R.total} de ${R.meta} clientes vendidos (${R.pct} %)`;
  const t = [R.delta == null ? `Cerramos ayer con ${base}.` : R.delta > 0 ? `¡Crecimos! Cerramos ayer con ${base}, ${plural(R.delta, 'cliente', 'clientes')} más que el día anterior.`
    : R.delta < 0 ? `Decrecimos: cerramos ayer con ${base}, ${plural(-R.delta, 'cliente', 'clientes')} menos que el día anterior.` : `Nos mantuvimos: cerramos ayer con ${base}, igual que el día anterior.`];
  const mov = movimientosClientes(R, ['salió', 'salieron', 'de']);
  if (mov.length) t.push(capital(mov.join('; ')) + '.');
  const con = R.filas.filter(f => !f.sinDatos && f.vendidos > 0);
  if (con.length) { const top = [...con].sort((a, b) => b.vendidos - a.vendidos)[0]; t.push(`${top.pantalla} es la más fuerte con ${top.vendidos} de ${META_CLIENTES} (${top.pct} %).`); }
  return { tono: tonoDe(R.delta), texto: t.join(' '), consejo: consejoPantallas(R, 'foco') };
}
function comentarioHoy(R) {
  const base = `${R.total} de ${R.meta} clientes vendidos (${R.pct} %)`;
  const t = [R.delta == null ? `Hoy llevamos ${base}.` : R.delta > 0 ? `¡Crecimos! Hoy llevamos ${base}, ${plural(R.delta, 'cliente', 'clientes')} más que al cierre de ayer.`
    : R.delta < 0 ? `Hoy llevamos ${base}, ${plural(-R.delta, 'cliente', 'clientes')} menos que al cierre de ayer.` : `Hoy llevamos ${base}, igual que al cierre de ayer.`];
  const mov = movimientosClientes(R, ['aún no aparece', 'aún no aparecen', 'en']);
  if (mov.length) t.push(capital(mov.join('; ')) + '.');
  else if (R.delta === 0) t.push('Sin altas ni bajas de clientes.');
  if (R.filas.some(f => f.salieron && f.salieron.length)) t.push('Puede que aún no salgan al aire a esta hora: confirmémoslo con programación.');
  if (R.delta > 0) t.push('¡Excelente trabajo del equipo comercial!');
  return { tono: tonoDe(R.delta), texto: t.join(' '), consejo: consejoPantallas(R, 'cruzada') };
}

// CRM: sólo lo que cambió de ayer a hoy (últimas 24 h), con el motivo de cancelaciones y pausas.
function resumenCrm({ todos, actividad, estancados, solicitudes }) {
  const activos = todos.filter(p => !p.cancelled);
  const pipeline = activos.filter(p => p.phase !== 'EN_OPERACION').length, operacion = activos.length - pipeline;
  const faseDe = Object.fromEntries(todos.map(p => [p.code, p.phase]));
  const enPipeline = code => (faseDe[code] ? faseDe[code] !== 'EN_OPERACION' : true);
  const motivo = det => { const m = String(det || '').split(/Motivo:\s*/i)[1]; return m ? m.replace(/\s+/g, ' ').trim() : ''; };
  const eventos = []; let neto = 0;
  for (const a of [...actividad].reverse()) { // del más antiguo al más reciente
    const predio = [a.code, a.alias].filter(Boolean).join(' · ') || 'un predio', det = String(a.detail || ''), quien = a.user_name || '';
    if (a.kind === 'cancelacion') {
      if (/^Reactiv/i.test(det)) { eventos.push({ tipo: 'reactivado', predio, quien }); if (enPipeline(a.code)) neto++; }
      else { eventos.push({ tipo: 'cancelado', predio, quien, motivo: motivo(det) }); if (enPipeline(a.code)) neto--; }
    } else if (a.kind === 'on_hold') {
      eventos.push(/^Quit/i.test(det) ? { tipo: 'sin_pausa', predio, quien } : { tipo: 'pausa', predio, quien, motivo: motivo(det) });
    } else if (a.kind === 'alta') { eventos.push({ tipo: 'alta', predio, quien }); neto++; }
    else if (a.kind === 'fase') {
      const ok = det.match(/Aprobó el avance a ([^.]+)/i), no = det.match(/Rechazó el avance a ([^.]+)/i);
      if (ok) { eventos.push({ tipo: 'avance', predio, quien, fase: ok[1].trim() }); if (/operaci/i.test(ok[1])) neto--; }
      else if (no) eventos.push({ tipo: 'rechazo', predio, quien, fase: no[1].trim(), motivo: motivo(det) });
    } else if (a.kind === 'archivo') {
      if (/Restaur/i.test(det)) { eventos.push({ tipo: 'restaurado', predio, quien }); neto++; } else { eventos.push({ tipo: 'archivado', predio, quien }); neto--; }
    } else if (a.kind === 'eliminacion_permanente') { eventos.push({ tipo: 'eliminado', predio: det.replace(/^.*expediente\s*/i, '') || predio, quien }); neto--; }
  }
  const pipelineAyer = pipeline - neto;
  const n = t => eventos.filter(e => e.tipo === t).length;
  const causas = [n('cancelado') && plural(n('cancelado'), 'cancelación', 'cancelaciones'), n('archivado') && plural(n('archivado'), 'predio archivado', 'predios archivados'),
    n('eliminado') && plural(n('eliminado'), 'eliminación', 'eliminaciones'), n('alta') && plural(n('alta'), 'alta nueva', 'altas nuevas'),
    eventos.some(e => e.tipo === 'avance' && /operaci/i.test(e.fase)) && 'avance a operación', n('reactivado') && plural(n('reactivado'), 'reactivación', 'reactivaciones')].filter(Boolean);
  const delta = pipeline - pipelineAyer;
  const texto = delta > 0 ? `El pipeline creció: hoy tenemos ${pipeline} predios (ayer ${pipelineAyer})${causas.length ? `, por ${listaY(causas)}` : ''}.`
    : delta < 0 ? `El pipeline decreció: hoy tenemos ${pipeline} predios (ayer ${pipelineAyer})${causas.length ? `, por ${listaY(causas)}` : ''}.`
    : `El pipeline se mantiene en ${pipeline} predios${eventos.length ? '' : ' y no hubo cambios en los expedientes'}.`;
  const consejo = [];
  if (n('cancelado')) consejo.push(`Repongamos ${plural(n('cancelado'), 'prospecto', 'prospectos')} para compensar ${n('cancelado') === 1 ? 'la cancelación' : 'las cancelaciones'} y usemos el motivo para filtrar casos similares desde la factibilidad.`);
  for (const e of eventos.filter(x => x.tipo === 'pausa')) consejo.push(`Agendemos la fecha para retomar ${e.predio} y no perder la negociación.`);
  if (estancados.length) consejo.push(`Demos seguimiento a ${listaY(estancados.slice(0, 3).map(p => p.alias || p.code))}${estancados.length > 3 ? ` y ${estancados.length - 3} más` : ''}: ${estancados.length === 1 ? 'lleva' : 'llevan'} más de ${DIAS_SIN_MOVIMIENTO} días sin movimiento.`);
  if (solicitudes.length) consejo.push(`Hay ${plural(solicitudes.length, 'solicitud de avance', 'solicitudes de avance')} esperando aprobación.`);
  if (!consejo.length) consejo.push('Sin pendientes urgentes: mantengamos el ritmo de prospección para hacer crecer el pipeline.');
  return { pipeline, pipelineAyer, delta, operacion, eventos, enPausa: activos.filter(p => p.on_hold), estancados, solicitudes, tono: tonoDe(delta), texto, consejo: consejo.join(' ') };
}

const tonoEstado = v => { const e = String(v || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase(); return /sin alarma|operaci|normal|\bok\b|activo|online|en linea/.test(e) ? 'ok' : /alarma|falla|offline|fuera de linea|error|apagad|sin senal/.test(e) ? 'mal' : 'revisar'; };
// Estatus operativo por pantalla: «Sin problema» o el problema concreto detectado.
function estatusOperativo({ pantallas, pantallasHoy, camaras, hayNavori }) {
  const grupos = [...new Set([...(pantallas || []).map(p => p.pantalla), ...(camaras || []).map(c => c.pantalla), ...(pantallasHoy || []).map(p => p.pantalla)])].filter(Boolean);
  const orden = src.hik.cameraList().map(c => c.navori), pos = g => (orden.indexOf(g) < 0 ? 99 : orden.indexOf(g));
  grupos.sort((a, b) => pos(a) - pos(b) || a.localeCompare(b));
  return grupos.map(g => {
    const p = (pantallas || []).find(x => x.pantalla === g), h = (pantallasHoy || []).find(x => x.pantalla === g), cams = (camaras || []).filter(c => c.pantalla === g);
    const problemas = [];
    if (cams.some(c => !c.ok)) problemas.push('Sin señal de video en la cámara');
    if (hayNavori && (!p || p.sinDatos)) problemas.push('Sin reproducciones ayer');
    else if (p && p.horas != null && p.horas < HORAS_MINIMAS) problemas.push(`Ayer sólo reprodujo ${p.horas} h`);
    for (const c of cams) {
      const i = c.info || {};
      if (i.player && i.player.estado && tonoEstado(i.player.estado) === 'mal') problemas.push(`Player: ${i.player.estado}`);
      if (i.procesador && i.procesador.estado && tonoEstado(i.procesador.estado) === 'mal') problemas.push(`Procesador: ${i.procesador.estado}`);
      for (const t of (i.tarjetas && i.tarjetas.problemas) || []) problemas.push(`Tarjeta receptora · ${t}`);
    }
    if (h && h.sinDatos) problemas.push('Sin datos de hoy en Navori');
    return { pantalla: g, nombre: (p && p.nombre) || (cams[0] && cams[0].nombre) || (h && h.nombre) || '', ok: !problemas.length, problemas: [...new Set(problemas)] };
  });
}

function puntosAtencion({ pantallas: p0, pantallasHoy: h0, antier, camaras, todos, actividad, estancados, solicitudes, hayNavori }) {
  // Mismo orden que las cámaras (RC_ORI, RC_PON, LIN_ORI, LIN_PON); lo demás, alfabético al final.
  const orden = src.hik.cameraList().map(c => c.navori), pos = g => (orden.indexOf(g) < 0 ? 99 : orden.indexOf(g));
  const ordenar = l => l && [...l].sort((a, b) => pos(a.pantalla) - pos(b.pantalla) || String(a.pantalla).localeCompare(String(b.pantalla)));
  const pantallas = ordenar(p0), pantallasHoy = ordenar(h0);
  const ayer = resumenClientes(pantallas, antier);
  const mapaAyer = pantallas && pantallas.length ? Object.fromEntries(pantallas.filter(p => !p.sinDatos).map(p => [p.pantalla, p.venta.map(x => x.cliente)])) : null;
  const hoy = resumenClientes(pantallasHoy, mapaAyer);
  return {
    ayer: ayer && { ...ayer, comentario: comentarioAyer(ayer) },
    hoy: hoy && { ...hoy, comentario: comentarioHoy(hoy) },
    crm: resumenCrm({ todos, actividad, estancados, solicitudes }),
    estatus: estatusOperativo({ pantallas, pantallasHoy, camaras, hayNavori }),
  };
}

// ── Formato ──
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = n => Number(n || 0).toLocaleString('es-MX');
const fecha = iso => new Intl.DateTimeFormat('es-MX', { timeZone: TZ, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(iso));
const diaLargo = ymd => ymd ? new Intl.DateTimeFormat('es-MX', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long' }).format(new Date(ymd + 'T12:00:00Z')) : 'ayer';
const KIND = { alta: 'Alta', fase: 'Fase', solicitud: 'Solicitud', documento: 'Documento', edicion: 'Edición', comentario: 'Comentario', archivo: 'Archivo', desbloqueo: 'Desbloqueo', eliminacion_permanente: 'Eliminación' };

function asunto(r) {
  const altas = r.alertas.filter(a => a.nivel === 'alta').length, n = r.alertas.length;
  const hoy = new Intl.DateTimeFormat('es-MX', { timeZone: TZ, day: 'numeric', month: 'short' }).format(new Date(r.generado));
  if (r.aviso && r.aviso.tipo === 'revision') return `🔎 VEO · Revisión previa (${hoy}): posible falla en la lectura, aún hay tiempo antes del envío de las 8:00`;
  if (r.aviso && r.aviso.tipo === 'retenido') return `⚠️ VEO · Correo del agente retenido (${hoy}): revisa los datos antes de enviarlo`;
  return `VEO Territorios · Resumen del ${hoy} · ${n ? `${n} ${n === 1 ? 'alerta' : 'alertas'}${altas ? ` (${altas} ${altas === 1 ? 'urgente' : 'urgentes'})` : ''}` : 'sin alertas'}`;
}

// ── Identidad visual de VEO (fondo siempre blanco): marino para textos; rosa, cian y morado institucionales ──
const C = { tinta: '#0a1b36', texto: '#33445c', gris: '#6b7a90', linea: '#e6ebf2', fondo: '#ffffff', tarjeta: '#ffffff', cab: '#f5f8fc', rojo: '#e0245e', ambar: '#b45309', verde: '#0f9d6e', cian: '#0b93a8', rosa: '#fb3a78', cianVivo: '#20d8e9', morado: '#8e76fb', naranja: '#ff7a00' };
const FUENTE = "'DM Sans',-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif";
const JUST = 'text-align:justify;text-justify:inter-word;hyphens:manual';
const SOMBRA = 'box-shadow:0 1px 2px rgba(10,27,54,.04),0 8px 24px rgba(10,27,54,.06)';
const th = t => `<th align="left" style="padding:9px 10px;font-size:10.5px;letter-spacing:.6px;color:${C.gris};font-weight:700;text-transform:uppercase">${t}</th>`;
const td = (t, x = '') => `<td style="padding:9px 10px;border-bottom:1px solid ${C.linea};font-size:13px;line-height:1.45;color:${C.texto};${x}">${t}</td>`;
const tabla = (cab, filas) => `<table cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;margin:4px 0 8px"><tr style="background:${C.cab}">${cab.map(th).join('')}</tr>${filas.join('')}</table>`;
// Título de sección con barra rosa y una línea de contexto (kicker) en cian.
const h2 = (t, k) => `<table cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;margin:38px 0 12px"><tr><td style="width:4px;background:${C.rosa};border-radius:4px;font-size:0;line-height:0">&nbsp;</td><td style="padding:1px 0 1px 12px">${k ? `<p style="margin:0 0 3px;font-size:10.5px;letter-spacing:1.4px;text-transform:uppercase;font-weight:800;color:${C.cian}">${k}</p>` : ''}<p style="margin:0;font-size:19px;font-weight:800;color:${C.tinta};letter-spacing:-.2px;line-height:1.25">${t}</p></td></tr></table>`;
const nota = t => `<p style="font-size:12.5px;color:${C.gris};margin:4px 0 12px;line-height:1.6;${JUST}">${t}</p>`;
const tarjeta = inner => `<div style="background:${C.tarjeta};border:1px solid ${C.linea};border-radius:16px;padding:18px 20px;margin:12px 0;${SOMBRA}">${inner}</div>`;
// Franja de marca (rosa → cian → morado), segura para correo.
const franja = (alto = 4) => `<table cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse"><tr>${[[50, C.rosa], [30, C.cianVivo], [20, C.morado]].map(([w, c]) => `<td width="${w}%" style="background:${c};height:${alto}px;font-size:0;line-height:0">&nbsp;</td>`).join('')}</tr></table>`;
const horaMin = iso => new Intl.DateTimeFormat('es-MX', { timeZone: TZ, hour: '2-digit', minute: '2-digit' }).format(new Date(iso));

const COLOR = { venta: C.rosa, filler: C.cianVivo, libre: '#e6ebf2' };
function barra(p) {
  const base = Math.max(CAPACIDAD_SLOTS, p.usados), w = n => Math.round(1000 * n / base) / 10;
  const celdas = [[p.totalVenta.slots, COLOR.venta], [p.totalFiller.slots, COLOR.filler], [p.libre, COLOR.libre]].filter(([n]) => n > 0);
  const last = celdas.length - 1, rad = i => i === 0 && i === last ? '7px' : i === 0 ? '7px 0 0 7px' : i === last ? '0 7px 7px 0' : '0';
  return `<table cellpadding="0" cellspacing="0" width="100%" style="border-collapse:separate;border-spacing:0;margin:4px 0 2px"><tr>${celdas.map(([n, c], i) => `<td width="${w(n)}%" style="background:${c};height:12px;font-size:0;line-height:0;border-radius:${rad(i)}">&nbsp;</td>`).join('')}</tr></table>`;
}
function tablaClientes(titulo, etiqueta, color, filas, total, meta) {
  const head = `<p style="margin:0 0 2px;font-size:11px;letter-spacing:.8px;font-weight:800;text-transform:uppercase;color:${C.gris}">${etiqueta} · <span style="color:${color}">${titulo}</span></p>`
    + `<p style="margin:0 0 12px;font-size:11.5px;color:${C.gris}">${filas.length} ${filas.length === 1 ? 'cliente' : 'clientes'} · spots y slots de 10 s${meta ? ` · ${meta}` : ''}</p>`;
  if (!filas.length) return tarjeta(head + `<p style="margin:0;font-size:13px;color:${C.gris}">Sin spots.</p>`);
  const thr = t => `<th align="right" style="padding:9px 10px;font-size:10.5px;letter-spacing:.6px;color:${C.gris};font-weight:700;text-transform:uppercase">${t}</th>`;
  const f = filas.map(x => `<tr>${td(esc(x.cliente), `font-weight:600;color:${C.tinta}`)}${td(fmt(x.spots), 'text-align:right')}${td(fmt(x.slots), 'text-align:right')}</tr>`);
  f.push(`<tr>${td(`Total ${titulo}`, `color:${color};font-weight:800;border-bottom:none`)}${td(fmt(total.spots), `text-align:right;color:${color};font-weight:800;border-bottom:none`)}${td(fmt(total.slots), `text-align:right;color:${color};font-weight:800;border-bottom:none`)}</tr>`);
  const table = `<table cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse"><tr style="background:${C.cab}">${th('Cliente')}${thr('Spots')}${thr('Slots')}</tr>${f.join('')}</table>`;
  return tarjeta(head + table);
}
function bloquePantalla(p) {
  const titulo = `<p style="margin:26px 0 2px;font-size:16px;color:${C.tinta}"><b>${esc(p.pantalla)}</b> <span style="color:${C.gris};font-weight:400">· ${esc(p.nombre)}</span></p>`;
  if (p.sinDatos) return titulo + tarjeta(`<p style="margin:0;font-size:13px;color:${C.rojo}">Sin datos de Navori.</p>`);
  const meta = p.sincronizado ? `act. ${esc(horaMin(p.sincronizado))}` : '';
  const ocup = `<p style="margin:0 0 10px;font-size:11px;letter-spacing:.8px;color:${C.gris};font-weight:800;text-transform:uppercase">Ocupación del día · <span style="color:${C.cian}">${fmt(CAPACIDAD_SLOTS)} slots</span></p>`
    + barra(p)
    + `<p style="margin:12px 0 0;font-size:14px;color:${C.texto}"><b style="font-size:24px;color:${C.tinta}">${fmt(p.usados)}</b> de ${fmt(CAPACIDAD_SLOTS)} slots · <b style="color:${C.tinta}">${p.pct} %</b>${p.confiable ? '' : ` <span style="color:${C.ambar}">(no confiable: ${p.horas} h en un día)</span>`}</p>`
    + `<p style="margin:8px 0 0;font-size:12px;color:${C.gris}"><span style="color:${COLOR.venta}">■</span> Venta ${fmt(p.totalVenta.slots)} &nbsp; <span style="color:${COLOR.filler}">■</span> Filler ${fmt(p.totalFiller.slots)} &nbsp; <span style="color:#c5cfdb">■</span> Libre ${fmt(p.libre)}</p>`;
  return titulo + tarjeta(ocup)
    + tablaClientes('VENTA', 'Clientes de pauta vendida', C.rosa, p.venta, p.totalVenta, meta)
    + tablaClientes('FILLER', 'Clientes', C.cian, p.filler, p.totalFiller, meta);
}

// ── Puntos de atención: piezas visuales ──
const PA = { vendido: C.rosa, vendidoTxt: '#ffffff', filler: '#c9f2f7', fillerTxt: '#0b7f91', fillerLinea: C.cianVivo, ok: '#e7f8f1', okTxt: '#0b7a52', mal: '#ffe9f0', malTxt: '#c81e52' };
const TONO = { sube: { color: C.verde, bg: '#ecf9f3', ico: '▲' }, baja: { color: C.rojo, bg: '#fff1f5', ico: '▼' }, igual: { color: C.cian, bg: '#ebf9fb', ico: '●' } };
const chip = (tono, txt) => { const t = TONO[tono] || TONO.igual; return `<span style="display:inline-block;padding:2px 9px;border-radius:999px;background:${t.bg};color:${t.color};font-size:11.5px;font-weight:800;white-space:nowrap">${t.ico} ${txt}</span>`; };
const conSigno = n => `${n > 0 ? '+' : ''}${n}`;
function saludoDelDia(iso) {
  const h = Number(new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', hourCycle: 'h23' }).format(new Date(iso)));
  return h < 12 ? 'Buenos días' : h < 19 ? 'Buenas tardes' : 'Buenas noches';
}
// Tres indicadores rápidos bajo el saludo: clientes vendidos hoy, pipeline y salud de las pantallas.
// Fila fluida: en computadora los bloques van lado a lado y a todo lo ancho; en tablet y celular se apilan solos.
// Capas: flex-wrap (Outlook iOS/Android y la mayoría), media query .flx (Gmail, Apple Mail), tabla fantasma
// para Outlook de Windows (mso) e inline-block como último respaldo. No depende de un solo método.
function filaFluida(items, base, gap = 12, clase = '') {
  const w = Math.floor(100 / items.length), mso = x => `<!--[if mso]>${x}<![endif]-->`;
  return mso('<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>')
    + `<div class="flx${clase ? ' ' + clase : ''}" style="display:flex;flex-wrap:wrap;margin:0 -${gap / 2}px;font-size:0;line-height:0">`
    + items.map(it => mso(`<td width="${w}%" valign="top">`)
      + `<div class="fli" style="display:inline-block;vertical-align:top;width:${w}%;flex-grow:1;flex-shrink:1;flex-basis:${base}px;min-width:0;box-sizing:border-box;padding:0 ${gap / 2}px ${gap}px;font-size:14px;line-height:1.4;text-align:left">${it}</div>`
      + mso('</td>')).join('')
    + `</div>` + mso('</tr></table>');
}
function resumenKpis(P) {
  const tile = (k, v, sub) => `<div style="border:1px solid ${C.linea};border-radius:14px;padding:14px 16px;background:#fff">`
    + `<p style="margin:0;font-size:10.5px;letter-spacing:.9px;text-transform:uppercase;font-weight:800;color:${C.gris}">${k}</p>`
    + `<p style="margin:6px 0 6px;font-size:28px;font-weight:800;color:${C.tinta};line-height:1;letter-spacing:-.5px;white-space:nowrap">${v}</p>${sub}</div>`;
  const t = [];
  const hoyOk = P.hoy && !P.hoy.pendiente, R = hoyOk ? P.hoy : P.ayer;
  if (R) t.push(tile(hoyOk ? 'Vendidos hoy' : 'Vendidos al cierre de ayer', `${R.total}<span style="font-size:15px;color:${C.gris};font-weight:700">/${R.meta}</span>`, R.delta == null ? `<span style="font-size:12px;color:${C.gris}">${R.pct} % de la meta</span>` : chip(tonoDe(R.delta), `${conSigno(R.delta)} · ${R.pct} %`)));
  t.push(tile('Pipeline', `${P.crm.pipeline}<span style="font-size:15px;color:${C.gris};font-weight:700"> predios</span>`, chip(P.crm.tono, `${conSigno(P.crm.delta)} vs. ayer`)));
  const ok = P.estatus.filter(x => x.ok).length, n = P.estatus.length;
  if (n) t.push(tile('Pantallas', `${ok}<span style="font-size:15px;color:${C.gris};font-weight:700">/${n}</span>`, ok === n ? chip('sube', 'sin problema').replace('▲ ', '● ') : chip('baja', `${n - ok} con incidencia`).replace('▼ ', '● ')));
  return `<div style="margin:20px 0 0">${filaFluida(t, 180, 10)}</div>`;
}
// Saludo inicial del agente: tarjeta blanca con la franja de marca, el logo y un mensaje cálido.
function saludo(r, nombre, logoSrc) {
  const hora = horaMin(r.horaEnvio || r.generado); // correo programado: muestra la hora en que llega (8:00)
  const dia = new Intl.DateTimeFormat('es-MX', { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long' }).format(new Date(r.generado));
  return `<div style="background:#fff;border:1px solid ${C.linea};border-radius:20px;overflow:hidden;margin:0 0 6px;${SOMBRA}">${franja(5)}<div style="padding:22px 24px 20px">`
    + `<table cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse"><tr><td valign="middle"><img src="${logoSrc || LOGO.dataUri}" alt="VEO CRM" width="80" height="64" style="display:block;width:80px;height:64px;border:0;outline:none;text-decoration:none"></td>`
    + `<td valign="middle" align="right" style="font-size:11.5px;line-height:1.5;color:${C.gris}"><b style="color:${C.tinta}">Resumen diario · VEO Territorios</b><br>${esc(capital(dia))} · ${esc(hora).replace(':', '&zwnj;:&zwnj;')}</td></tr></table>`
    + `<p style="margin:18px 0 0;font-size:11px;letter-spacing:1.6px;text-transform:uppercase;color:${C.rosa};font-weight:800">Tu agente operativo VEO</p>`
    + `<p style="margin:8px 0 0;font-size:25px;font-weight:800;color:${C.tinta};line-height:1.2;letter-spacing:-.4px">¡Hola${nombre ? ', ' + esc(nombre) : ''}! ${saludoDelDia(r.generado)} 👋</p>`
    + `<p style="margin:12px 0 0;font-size:14.5px;line-height:1.65;color:${C.texto};${JUST}">${esc(fraseDelDia(r.generado))} Ya revisé por ti el cierre de ayer, la lectura de hoy, los movimientos del CRM y la salud de nuestras pantallas. Aquí tienes lo más importante para arrancar con claridad.</p>`
    + (r.verPuntos && r.puntos ? resumenKpis(r.puntos) : '')
    + `</div></div>`;
}
// Gráfica de total de spots por pantalla (barras VENTA + FILLER, segura para correo).
function graficaSpots(pantallas) {
  const list = (pantallas || []).filter(p => !p.sinDatos);
  if (!list.length) return '';
  const max = Math.max(1, ...list.map(p => p.totalSpots));
  const filas = list.map(p => {
    const wv = Math.round(100 * p.totalVenta.spots / max), wf = Math.round(100 * p.totalFiller.spots / max);
    const barra = `<table cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse"><tr>`
      + (wv ? `<td width="${wv}%" style="background:${COLOR.venta};height:14px;border-radius:4px 0 0 4px;font-size:0;line-height:0">&nbsp;</td>` : '')
      + (wf ? `<td width="${wf}%" style="background:${COLOR.filler};height:14px;font-size:0;line-height:0">&nbsp;</td>` : '')
      + (wv + wf < 100 ? `<td width="${100 - wv - wf}%" style="font-size:0;line-height:0">&nbsp;</td>` : '')
      + `<td width="92" style="padding-left:8px;font-size:12px;white-space:nowrap;color:${C.tinta}"><b>${fmt(p.totalSpots)}</b> spots</td></tr></table>`;
    return `<tr><td width="64" style="padding:7px 10px 7px 0;font-size:12px;white-space:nowrap;vertical-align:middle"><b style="color:${C.tinta}">${esc(p.pantalla)}</b></td><td style="padding:7px 0;vertical-align:middle">${barra}</td></tr>`;
  });
  return `<table cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;margin:6px 0 6px">${filas.join('')}</table>`
    + `<p style="font-size:12px;color:${C.gris};margin:2px 0 10px"><span style="color:${COLOR.venta}">■</span> Venta &nbsp; <span style="color:${COLOR.filler}">■</span> Filler · total de spots reproducidos por pantalla</p>`;
}
// Estatus operativo de cada pantalla: video, brillo, player, procesador/alarmas, tarjetas, temperatura y potencia.
// Potencia de Vanta Eléctrico: «22.61» y «de 2:30 a 2:45 p. m.» (hora de Monterrey).
const kwTexto = kw => Number(kw).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const horaMty = iso => new Date(iso).toLocaleTimeString('es-MX', { hour: 'numeric', minute: '2-digit', timeZone: 'America/Monterrey' });
const intervaloPotencia = p => `de ${horaMty(p.inicio)} a ${horaMty(p.fin)}`;
function estatusPantallas(camaras) {
  if (!camaras || !camaras.length) return nota('No hay cámaras configuradas para revisar el estatus.');
  const tono = v => ({ ok: C.verde, mal: C.rojo, revisar: C.ambar }[tonoEstado(v)]);
  return camaras.map(c => {
    const info = c.info || {};
    const campos = [['Señal de video', c.ok ? `<span style="color:${C.verde}">● En línea</span>` : `<span style="color:${C.rojo}">● Sin señal</span>`]];
    if (info.brillo != null) campos.push(['Brillo de pantalla', `${Math.round(info.brillo)} %`]);
    if (info.player && info.player.estado) campos.push(['Player', `<span style="color:${tono(info.player.estado)};font-weight:600">${esc(info.player.estado)}</span>`]);
    if (info.procesador && info.procesador.estado) campos.push(['Procesador / alarmas', `<span style="color:${tono(info.procesador.estado)};font-weight:600">${esc(info.procesador.estado)}</span>`]);
    const tj = info.tarjetas;
    if (tj && tj.total) campos.push(['Tarjetas receptoras', `<span style="color:${tj.conProblema ? C.rojo : C.verde};font-weight:600">${tj.ok} de ${tj.total} OK</span>`
      + (tj.problemas && tj.problemas.length ? tj.problemas.map(p => `<br><span style="font-size:12px;font-weight:400;color:${C.rojo}">${esc(p)}</span>`).join('') : '')]);
    if (info.temperatura && info.temperatura.max != null) campos.push(['Temperatura máxima', `<span style="color:${info.temperatura.alta ? C.ambar : C.tinta}">${info.temperatura.max} °C</span>`]);
    if (info.potencia && info.potencia.kw != null) campos.push(['Potencia promedio', `${esc(kwTexto(info.potencia.kw))} kW<br><span style="font-size:12px;font-weight:400;color:${C.gris}">${esc(intervaloPotencia(info.potencia))} · medidor del sitio</span>`]);
    const celdas = campos.map(([k, v]) => `<tr>${td(k, `color:${C.gris};width:50%`)}${td(v, `text-align:right;font-weight:600;color:${C.tinta}`)}</tr>`).join('');
    return tarjeta(`<p style="margin:0 0 8px;font-size:14px;color:${C.tinta}"><b>${esc(c.pantalla || '')}</b> <span style="color:${C.gris};font-weight:400">· ${esc(c.nombre)}</span></p>`
      + `<table cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse">${celdas}</table>`);
  }).join('');
}

// Tarjeta de los Puntos de atención: borde superior del color de su tema, kicker, título y subtítulo.
function tarjetaPA(color, kicker, titulo, sub, inner) {
  return `<div class="tpa" style="background:#fff;border:1px solid ${C.linea};border-top:3px solid ${color};border-radius:16px;padding:16px 16px 14px;${SOMBRA}">`
    + `<p style="margin:0;font-size:10.5px;letter-spacing:1.2px;text-transform:uppercase;font-weight:800;color:${color}">${kicker}</p>`
    + `<p style="margin:4px 0 0;font-size:16px;font-weight:800;color:${C.tinta};letter-spacing:-.2px">${titulo}</p>`
    + `<p style="margin:2px 0 12px;font-size:11.5px;color:${C.gris}">${sub}</p>${inner}</div>`;
}
// Barra de avance de una pantalla: rosa = vendidos / 12 (la meta), cian = lugares que hoy cubre el filler.
function barraClientes(f) {
  if (f.sinDatos) return `<table cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse"><tr><td style="background:${C.cab};height:14px;font-size:0;line-height:0;border-radius:7px">&nbsp;</td></tr></table>`;
  const wv = Math.round(100 * Math.min(f.vendidos, META_CLIENTES) / META_CLIENTES), wf = 100 - wv;
  const seg = (w, bg, rad) => `<td width="${w}%" style="background:${bg};height:14px;font-size:0;line-height:0;border-radius:${rad}">&nbsp;</td>`;
  const tds = wv === 0 ? seg(100, PA.filler, '7px') : wf <= 0 ? seg(100, PA.vendido, '7px') : seg(wv, PA.vendido, '7px 0 0 7px') + seg(wf, PA.filler, '0 7px 7px 0');
  return `<table cellpadding="0" cellspacing="0" width="100%" style="border-collapse:separate;border-spacing:0"><tr>${tds}</tr></table>`;
}
// Celda numérica con el mismo color que su columna (y que su parte de la barra).
const numCelda = (n, bg, color) => `<span class="num" style="display:inline-block;min-width:26px;padding:5px 7px;border-radius:8px;background:${bg};color:${color};font-size:15px;font-weight:800;line-height:1;text-align:center">${n}</span>`;
function cajaComentario(com) {
  const t = TONO[com.tono] || TONO.igual;
  return `<div style="margin:14px 0 0;background:${t.bg};border-left:4px solid ${t.color};border-radius:12px;padding:12px 14px">`
    + `<p style="margin:0 0 6px;font-size:10.5px;letter-spacing:1px;text-transform:uppercase;font-weight:800;color:${t.color}">${t.ico} Comentario del agente</p>`
    + `<p style="margin:0;font-size:13px;line-height:1.6;color:${C.texto};${JUST}">${esc(com.texto)}</p>`
    + `<p style="margin:8px 0 0;font-size:13px;line-height:1.6;color:${C.texto};${JUST}"><b style="color:${C.tinta}">💡 Consejo:</b> ${esc(com.consejo)}</p></div>`;
}
function tarjetaClientes(color, kicker, sub, R) {
  const titulo = 'Clientes vendidos por pantalla';
  if (R && R.pendiente) return tarjetaPA(color, kicker, titulo, sub, `<div style="background:#fff8eb;border-radius:12px;padding:14px 16px;border-left:4px solid ${C.ambar}">`
    + `<p style="margin:0 0 6px;font-size:11px;letter-spacing:1px;text-transform:uppercase;font-weight:800;color:${C.ambar}">⏳ Lectura de hoy pendiente</p>`
    + `<p style="margin:0;font-size:14px;line-height:1.6;color:${C.texto};${JUST}">${esc(textoHoyPendiente(R))}</p></div>`);
  if (!R) return tarjetaPA(color, kicker, titulo, sub, `<p style="margin:0;font-size:13px;color:${C.gris}">Sin datos de Navori.</p>`);
  // Encabezado de cada columna en el color de lo que muestra, con su línea del mismo color.
  const cab = (t, col, linea, al = 'left', w = '') => `<td align="${al}"${w ? ` width="${w}"` : ''} style="padding:0 4px 7px;font-size:10px;font-weight:800;letter-spacing:.3px;color:${col};${al === 'left' && t.startsWith('Avance') ? '' : 'white-space:nowrap;'}border-bottom:3px solid ${linea};vertical-align:bottom">${t}</td>`;
  const celda = (inner, al = 'left', x = '') => `<td align="${al}" style="padding:8px 4px;border-bottom:1px solid ${C.linea};vertical-align:middle;${x}">${inner}</td>`;
  const colPct = f => f.sinDatos ? C.gris : f.pct >= 100 ? C.verde : f.pct >= 50 ? C.tinta : C.rosa;
  const filas = R.filas.map(f => `<tr>`
    + celda(`<b style="font-size:13.5px;color:${C.tinta}">${esc(f.pantalla)}</b>`, 'left', 'white-space:nowrap')
    + celda(f.sinDatos ? `<span style="color:${C.gris}">—</span>` : numCelda(f.vendidos, PA.vendido, PA.vendidoTxt), 'center')
    + celda(f.sinDatos ? `<span style="color:${C.gris}">—</span>` : numCelda(f.filler, PA.filler, PA.fillerTxt), 'center')
    + celda(barraClientes(f), 'left', 'width:100%')
    + celda(`<b style="font-size:13px;color:${colPct(f)}">${f.sinDatos ? '—' : f.pct + '%'}</b>`, 'right', 'white-space:nowrap')
    + `</tr>`).join('');
  const conDatos = R.filas.filter(f => !f.sinDatos);
  const fillerTotal = conDatos.reduce((a, f) => a + f.filler, 0);
  const pie = (inner, al = 'left', x = '') => `<td align="${al}" style="padding:12px 4px 2px;vertical-align:middle;${x}">${inner}</td>`;
  const total = `<tr>`
    + pie(`<span style="font-size:11px;font-weight:800;letter-spacing:.8px;color:${C.tinta}">TOTAL</span>`)
    + pie(`<b style="font-size:16px;color:${C.rosa}">${R.total}</b>`, 'center')
    + pie(`<b style="font-size:16px;color:${PA.fillerTxt}">${fillerTotal}</b>`, 'center')
    + pie(`<span style="font-size:13px;color:${C.texto}"><b style="color:${C.tinta}">${R.total}</b> de ${R.meta} vendidos</span>${R.delta == null ? '' : ` ${chip(tonoDe(R.delta), conSigno(R.delta))}`}`)
    + pie(`<b style="font-size:14px;color:${C.tinta}">${R.pct}%</b>`, 'right', 'white-space:nowrap')
    + `</tr>`;
  const tabla = `<table class="pa" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse"><tr>`
    + cab('Pantalla', C.tinta, C.tinta) + cab('Vendido', C.rosa, PA.vendido, 'center') + cab('Filler', PA.fillerTxt, PA.fillerLinea, 'center')
    + cab(`Avance (meta ${META_CLIENTES})`, C.tinta, `${C.linea}`) + cab('%', C.tinta, C.linea, 'right')
    + `</tr>${filas}${total}</table>`;
  const cuadro = bg => `<span style="display:inline-block;width:10px;height:10px;background:${bg};border-radius:3px;vertical-align:-1px"></span>`;
  const leyenda = `<p style="margin:12px 0 0;font-size:11px;line-height:1.6;color:${C.gris}">${cuadro(PA.vendido)} <b style="color:${C.rosa}">Vendido</b>: clientes con pauta vendida &nbsp; ${cuadro(PA.fillerLinea)} <b style="color:${PA.fillerTxt}">Filler</b>: lugares por vender de ${META_CLIENTES} &nbsp; La barra muestra vendidos ÷ ${META_CLIENTES}.</p>`;
  return tarjetaPA(color, kicker, titulo, sub, tabla + cajaComentario(R.comentario) + leyenda);
}
// Aviso al administrador (correo retenido) o revisión de la lectura (correo de prueba), arriba de todo el correo.
function bloqueAviso(a) {
  const ret = a.tipo === 'retenido', rev = a.tipo === 'revision';
  const col = ret ? C.rojo : rev ? '#c2410c' : C.cian, bg = ret ? '#fff1f5' : rev ? '#fff4e8' : '#ebf9fb';
  const filas = a.checks.map(c => `<tr><td style="padding:7px 8px 7px 0;vertical-align:top;font-size:15px;color:${c.ok ? C.verde : C.rojo}">${c.ok ? '✔' : '✖'}</td>`
    + `<td style="padding:7px 10px 7px 0;vertical-align:top;font-size:13px;font-weight:800;color:${C.tinta};white-space:nowrap">${esc(c.nombre)}</td>`
    + `<td style="padding:7px 0;vertical-align:top;font-size:13px;color:${C.texto}">${esc(c.detalle)}</td></tr>`).join('');
  const titulo = ret ? '⚠️ Correo retenido: no se envió a los destinatarios' : rev ? '🔎 Revisión previa: posible falla en la lectura de hoy' : (a.ok ? '✔ Revisión de la lectura: todo correcto' : '✖ Revisión de la lectura: hay datos incompletos');
  const intro = ret
    ? `Revisé la lectura varias veces desde las 8:00 y no pude confirmar que los datos estén completos, así que <b>no le mandé el resumen a nadie</b> para no informar mal. Revisa en la app y, cuando todo cuadre, envíalo desde <b>Panel del agente → Destinatarios → Enviar ahora a todos</b>. Abajo va lo que leí.`
    : rev ? `Empecé a revisar la lectura a las 6:00 y${a.hora ? ` a las ${esc(a.hora)}` : ''} todavía no puedo confirmar que los datos estén completos. <b>No se ha enviado nada a nadie</b> y aún hay tiempo antes del envío de las 8:00: revisa la posible falla en la app (o con quien opera Navori). Si a las 8:00 los datos ya cuadran, el resumen sale normal a todos; si no, lo retendré y avisaré al administrador. Abajo va lo que leí.`
    : (a.ok ? 'Así revisó el agente su propia lectura. Con este resultado, el envío diario sale a todos.' : 'Así revisó el agente su propia lectura. Con este resultado, el envío diario se retendría y sólo se avisaría al administrador.');
  return `<div style="margin:0 0 18px;border-radius:16px;border:2px solid ${col};background:${bg};padding:16px 18px">`
    + `<p style="margin:0 0 8px;font-size:16px;font-weight:800;color:${col}">${titulo}</p>`
    + `<p style="margin:0 0 10px;font-size:13.5px;line-height:1.6;color:${C.texto}">${intro}</p>`
    + `<table cellpadding="0" cellspacing="0" style="border-collapse:collapse">${filas}</table>`
    + (ret || rev ? `<p style="margin:12px 0 0"><a href="${APP_URL}" style="display:inline-block;background:${C.rosa};color:#fff;text-decoration:none;font-weight:800;font-size:13px;padding:10px 16px;border-radius:10px">Abrir VEO Territorios</a></p>` : '')
    + `</div>`;
}
function lineasAviso(a) {
  const l = [a.tipo === 'retenido' ? '*** CORREO RETENIDO: no se envió a los destinatarios. Revisa en la app y envíalo desde Panel del agente → Destinatarios → Enviar ahora a todos. ***'
    : a.tipo === 'revision' ? `*** REVISIÓN PREVIA${a.hora ? ` (${a.hora})` : ''}: posible falla en la lectura de hoy. No se ha enviado nada a nadie; el resumen sale a las 8:00. Revisa en la app. ***`
    : `REVISIÓN DE LA LECTURA: ${a.ok ? 'todo correcto' : 'hay datos incompletos'}`];
  for (const c of a.checks) l.push(`  ${c.ok ? '[OK]' : '[X] '} ${c.nombre}: ${c.detalle}`);
  return [...l, ''];
}
function textoHoyPendiente(R) {
  return `${R.esperado ? 'Revisé la lectura de Navori varias veces desde las 8:00 y todavía' : 'Navori todavía'} no reporta reproducciones de hoy, así que no te doy cifras de hoy para no informarte mal. `
    + `${R.ultimoSync ? `Última sincronización de Navori: ${fecha(R.ultimoSync)}. ` : ''}Los clientes vendidos de hoy se ven en la app conforme avanza el día; arriba tienes el cierre de ayer.`;
}
function tarjetaCrm(K) {
  const ICO = { cancelado: ['✕', C.rojo, '#ffe9f0'], pausa: ['⏸', '#e06a00', '#fff1e3'], sin_pausa: ['▶', C.verde, '#e7f8f1'], reactivado: ['↺', C.verde, '#e7f8f1'], alta: ['＋', C.cian, '#e6f8fb'], avance: ['▲', C.verde, '#e7f8f1'], rechazo: ['✕', C.ambar, '#fdf3e2'], archivado: ['▣', C.gris, C.cab], restaurado: ['↺', C.verde, '#e7f8f1'], eliminado: ['✕', C.rojo, '#ffe9f0'] };
  const frase = e => ({ cancelado: `Se <b>canceló</b> ${esc(e.predio)}`, pausa: `Se puso <b>en pausa (On Hold)</b> ${esc(e.predio)}`, sin_pausa: `Se quitó la pausa a ${esc(e.predio)}`,
    reactivado: `Se <b>reactivó</b> ${esc(e.predio)}`, alta: `Nuevo predio: <b>${esc(e.predio)}</b>`, avance: `${esc(e.predio)} <b>avanzó a ${esc(e.fase)}</b>`,
    rechazo: `Se rechazó el avance de ${esc(e.predio)} a ${esc(e.fase)}`, archivado: `Se archivó ${esc(e.predio)}`, restaurado: `Se restauró ${esc(e.predio)}`, eliminado: `Se eliminó ${esc(e.predio)}` }[e.tipo]);
  const items = K.eventos.map(e => { const [ico, col, bg] = ICO[e.tipo] || ['•', C.gris, C.cab];
    return `<tr><td valign="top" style="padding:10px 10px 10px 0;width:28px"><div style="width:26px;height:26px;line-height:26px;border-radius:999px;background:${bg};color:${col};text-align:center;font-size:13px;font-weight:800">${ico}</div></td>`
      + `<td style="padding:10px 0;font-size:13.5px;line-height:1.5;color:${C.tinta};border-bottom:1px solid ${C.linea}">${frase(e)}${e.quien ? ` <span style="color:${C.gris};font-size:12px">· ${esc(e.quien)}</span>` : ''}`
      + `${e.motivo ? `<div style="margin:6px 0 0;padding:8px 11px;background:${C.cab};border-radius:8px;font-size:12.5px;line-height:1.55;color:${C.texto};${JUST}"><b style="color:${C.gris}">Motivo:</b> <i>“${esc(e.motivo)}”</i></div>` : ''}</td></tr>`; }).join('');
  const extra = [];
  const pausaHoy = new Set(K.eventos.filter(e => e.tipo === 'pausa').map(e => e.predio));
  const enPausaPrevias = K.enPausa.filter(p => !pausaHoy.has([p.code, p.alias].filter(Boolean).join(' · ')));
  if (enPausaPrevias.length) extra.push(`<span style="color:#e06a00;font-weight:800">⏸</span> Siguen en pausa: ${esc(listaY(enPausaPrevias.map(p => p.alias || p.code)))}.`);
  if (K.estancados.length) extra.push(`<span style="color:${C.ambar};font-weight:800">◷</span> ${plural(K.estancados.length, 'predio lleva', 'predios llevan')} más de ${DIAS_SIN_MOVIMIENTO} días sin movimiento: ${esc(listaY(K.estancados.slice(0, 4).map(p => `${p.alias || p.code} (${p.dias} d)`)))}${K.estancados.length > 4 ? '…' : ''}.`);
  if (K.solicitudes.length) extra.push(`<span style="color:${C.cian};font-weight:800">↗</span> ${plural(K.solicitudes.length, 'solicitud de avance espera', 'solicitudes de avance esperan')} aprobación.`);
  const kpi = `<table cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:0 0 6px"><tr><td style="font-size:34px;font-weight:800;color:${C.tinta};padding-right:12px;line-height:1;letter-spacing:-.8px">${K.pipeline}</td>`
    + `<td style="font-size:13px;color:${C.texto};line-height:1.5">predios en el pipeline (fases 1 a 4)<br>${chip(K.tono, `${conSigno(K.delta)} vs. ayer (${K.pipelineAyer})`)} <span style="color:${C.gris};font-size:12px">· ${plural(K.operacion, 'sitio', 'sitios')} en operación</span></td></tr></table>`;
  return tarjetaPA(C.morado, 'CRM', 'Lo que cambió de ayer a hoy', 'Movimientos de las últimas 24 horas', kpi
    + (items ? `<table cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse">${items}</table>` : `<p style="margin:6px 0;font-size:13px;color:${C.gris}">Sin cambios en los predios de ayer a hoy.</p>`)
    + (extra.length ? `<p style="margin:12px 0 0;font-size:12.5px;line-height:1.7;color:${C.texto}">${extra.join('<br>')}</p>` : '')
    + cajaComentario(K));
}
function tarjetaEstatus(E) {
  const ok = E.every(x => x.ok);
  const filas = E.map(x => `<tr><td style="padding:9px 10px 9px 0;font-size:13px;white-space:nowrap;border-bottom:1px solid ${C.linea}"><b style="color:${C.tinta}">${esc(x.pantalla)}</b>${x.nombre ? `<br><span style="font-size:11.5px;color:${C.gris}">${esc(x.nombre)}</span>` : ''}</td>`
    + `<td align="right" style="padding:9px 0;border-bottom:1px solid ${C.linea}">${x.ok ? `<span style="display:inline-block;background:${PA.ok};color:${PA.okTxt};font-size:12.5px;font-weight:800;padding:5px 12px;border-radius:999px;white-space:nowrap">● Sin problema</span>`
      : `<span style="display:inline-block;background:${PA.mal};color:${PA.malTxt};font-size:12.5px;font-weight:800;padding:5px 12px;border-radius:12px">● ${esc(x.problemas.join(' · '))}</span>`}</td></tr>`).join('');
  return tarjetaPA(ok ? C.verde : C.rosa, 'Operación', 'Estatus de las pantallas', ok ? 'Todo funcionando con normalidad' : 'Hay pantallas que requieren atención',
    E.length ? `<table cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse">${filas}</table>` : `<p style="margin:0;font-size:13px;color:${C.gris}">Sin pantallas para revisar.</p>`);
}
function htmlPuntos(P, hora) {
  // Computadora: ayer y hoy lado a lado a todo lo ancho. Tablet vertical y celular: una debajo de otra.
  return filaFluida([tarjetaClientes(C.rosa, 'Cierre de ayer · 23&zwnj;:&zwnj;59', 'Comparado con el día anterior', P.ayer),
    tarjetaClientes(C.cian, `Hoy · ${esc(hora).replace(':', '&zwnj;:&zwnj;')}`, 'Comparado con el cierre de ayer', P.hoy)], 430, 12, 'dos')
    + `<div style="margin:0 0 12px">${tarjetaCrm(P.crm)}</div>`
    + `<div style="margin:0 0 12px">${tarjetaEstatus(P.estatus)}</div>`;
}

function html(r, sec, nombre, logoSrc) {
  const S = Object.assign({}, TODAS_SECCIONES, sec);
  const out = [];
  out.push(`<div class="cuerpo" style="font-family:${FUENTE};color:${C.texto};background:${C.fondo};width:100%;box-sizing:border-box;margin:0;padding:24px 2%;-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%">`);
  if (r.aviso) out.push(bloqueAviso(r.aviso));
  out.push(saludo(r, nombre, logoSrc));

  // Alertas
  if (S.alertas) {
  out.push(h2('Puntos de atención', 'Lo que necesitas saber hoy'));
  if (r.verPuntos && r.puntos) {
    out.push(htmlPuntos(r.puntos, horaMin(r.generado)));
    if (r.alertas.length) out.push(`<p style="font-size:11px;letter-spacing:1.2px;text-transform:uppercase;margin:18px 0 6px;font-weight:800;color:${C.rosa}">Alertas del sistema (${r.alertas.length})</p>`);
  }
  if (!r.alertas.length) out.push(`<p style="font-size:13px;color:${PA.okTxt};background:${PA.ok};border-radius:12px;padding:10px 14px;margin:4px 0">Todo en orden: no hay alertas del sistema hoy. 👍</p>`);
  else out.push(tabla(['', 'Área', 'Detalle'], r.alertas.map(a => `<tr>${td(a.nivel === 'alta' ? '●' : '○', `color:${a.nivel === 'alta' ? C.rojo : C.ambar};width:14px`)}${td(esc(a.area), `color:${C.gris};white-space:nowrap`)}${td(esc(a.texto))}</tr>`)));
  if (r.alertas.length) out.push(nota(`<span style="color:${C.rojo}">●</span> urgente &nbsp; <span style="color:${C.ambar}">○</span> revisar`));
  }

  // Pantallas · cierre de ayer (23:59)
  if (S.cierre) {
  out.push(h2('Pantallas · cierre de ayer', `${esc(diaLargo(r.ayer))} · corte de las 23:59`));
  if (r.pantallas && r.pantallas.length) {
    out.push(nota(r.fuente === 'corte' ? `Corte de las 23:59 del ${esc(diaLargo(r.ayer))}: lo que mostraba la app al cierre del día.` : `Lectura actual de Navori (no hay corte de las 23:59 de ese día).`));
    out.push(graficaSpots(r.pantallas));
    for (const p of r.pantallas) out.push(bloquePantalla(p));
    out.push(nota(`Capacidad: ${fmt(CAPACIDAD_SLOTS)} slots de 10 s por pantalla al día. Slots = spots × bloques de 10 s de la duración del spot.${r.sync?.ultimo_ok ? ` Última sincronización de Navori: ${esc(fecha(r.sync.ultimo_ok))}` : ''}`));
  } else out.push(nota('No hay datos de Navori.'));
  }

  // Pantallas · hoy (corte de las 7:59)
  if (S.hoy && r.hoyPendiente && !(r.verPuntos && r.puntos)) {
    out.push(h2('Pantallas · hoy hasta las 8:00', 'Lectura en vivo de esta mañana'));
    out.push(nota(esc(textoHoyPendiente(r.puntos && r.puntos.hoy || {}))));
  }
  if (S.hoy && r.pantallasHoy && r.pantallasHoy.length) {
    out.push(h2('Pantallas · hoy hasta las 8:00', 'Lectura en vivo de esta mañana'));
    out.push(nota(`Lectura en vivo de esta mañana (corte de las 7:59), con los mismos campos que el cierre.${r.hoyActualizado ? ` Última sincronización: ${esc(fecha(r.hoyActualizado))}` : ''}`));
    out.push(graficaSpots(r.pantallasHoy));
    for (const p of r.pantallasHoy) out.push(bloquePantalla(p));
  }

  // Estatus operativo de las pantallas (video, alarmas, potencia)
  if (S.estatus) {
  out.push(h2('Estatus operativo de las pantallas', 'Video, player y alarmas'));
  out.push(estatusPantallas(r.camaras));
  }

  // CRM
  if (S.crm) {
  out.push(h2('Resumen del CRM', 'Pipeline de predios'));
  out.push(tabla(r.porFase.map(f => esc(f.etiqueta)).concat('Total'), [`<tr>${r.porFase.map(f => td(fmt(f.n), `font-size:18px;font-weight:800;color:${C.tinta}`)).join('')}${td(fmt(r.total), `font-size:18px;font-weight:800;color:${C.rosa}`)}</tr>`]));
  if (r.actividad.length) {
    out.push(`<p style="font-size:13px;margin:12px 0 4px;font-weight:600">Movimientos de las últimas 24 horas (${r.actividad.length})</p>`);
    out.push(tabla(['Hora', 'Predio', 'Qué pasó', 'Quién'], r.actividad.slice(0, 25).map(a => `<tr>${td(esc(fecha(a.created_at)), 'white-space:nowrap')}${td(esc([a.code, a.alias].filter(Boolean).join(' · ') || '—'))}${td(esc(a.detail || KIND[a.kind] || a.kind))}${td(esc(a.user_name || ''))}</tr>`)));
    if (r.actividad.length > 25) out.push(nota(`Y ${r.actividad.length - 25} movimientos más en la app.`));
  } else out.push(nota('Sin movimientos en las últimas 24 horas.'));
  if (r.solicitudes.length) {
    out.push(`<p style="font-size:13px;margin:12px 0 4px;font-weight:600">Solicitudes de avance pendientes (${r.solicitudes.length})</p>`);
    out.push(tabla(['Predio', 'Pasar a', 'Pidió', 'Espera'], r.solicitudes.map(s => `<tr>${td(esc([s.code, s.alias].filter(Boolean).join(' · ')))}${td(esc(PHASE_LABEL[s.to_phase] || s.to_phase))}${td(esc(s.requester_name || ''))}${td(s.horas < 24 ? `${s.horas} h` : `${Math.round(s.horas / 24)} días`)}</tr>`)));
  }
  if (r.estancados.length) {
    out.push(`<p style="font-size:13px;margin:12px 0 4px;font-weight:600">Sin movimiento en más de ${DIAS_SIN_MOVIMIENTO} días (${r.estancados.length})</p>`);
    out.push(tabla(['Predio', 'Fase', 'Broker', 'Días'], r.estancados.map(p => `<tr>${td(esc([p.code, p.alias].filter(Boolean).join(' · ')))}${td(esc(PHASE_LABEL[p.phase]))}${td(esc(p.broker || 'Sin broker'))}${td(fmt(p.dias))}</tr>`)));
  }

  }

  // Predios y documentos
  if (S.predios) {
  out.push(h2('Predios y documentos', 'Expedientes'));
  if (r.expedientes.length) {
    out.push(nota('Expedientes de cierre y operación con pendientes:'));
    out.push(tabla(['Predio', 'Fase', 'Falta'], r.expedientes.map(e => `<tr>${td(esc([e.code, e.alias].filter(Boolean).join(' · ')))}${td(esc(e.fase))}${td(esc(e.faltan.join(', ')))}</tr>`)));
  } else out.push(nota('Los expedientes de cierre y operación están completos.'));
  }

  out.push(`<div style="margin:40px 0 0;border-radius:16px;overflow:hidden;border:1px solid ${C.linea}">${franja(3)}<div style="padding:18px 20px">`
    + `<p style="margin:0;font-size:14px;line-height:1.65;color:${C.texto};${JUST}">Eso es todo por hoy. Si algo no te cuadra o quieres que revise algo con más detalle, avísame: estoy pendiente de las pantallas y del CRM las 24 horas para que tú te enfoques en lo importante.</p>`
    + `<p style="margin:12px 0 0;font-size:14px;color:${C.tinta}"><b>— Tu agente de VEO</b> 🤖</p></div></div>`
    + `<p style="font-size:11px;line-height:1.6;color:${C.gris};margin:16px 0 0;text-align:center">Correo automático del agente de monitoreo de VEO Territorios · Se envía todos los días a las 8:00 (hora de Monterrey).</p></div>`);
  // Forzamos SÓLO modo claro: así ningún cliente (Apple Mail, Outlook) invierte el correo a oscuro. Fondo blanco siempre.
  return `<!DOCTYPE html><html lang="es" style="color-scheme:light;background:${C.fondo}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"><style>:root{color-scheme:light}@media only screen and (max-width:900px){.dos{display:block!important;margin:0!important}.dos .fli{display:block!important;width:100%!important;padding:0 0 12px!important}}@media only screen and (max-width:560px){.flx{display:block!important;margin:0!important}.fli{display:block!important;width:100%!important;padding:0 0 10px!important}.cuerpo{padding:16px 12px!important}.pa td{padding-left:3px!important;padding-right:3px!important}.num{min-width:20px!important;padding:5px 6px!important;font-size:14px!important}.tpa{padding:14px 12px 12px!important}}</style><title>${esc(asunto(r))}</title></head><body style="margin:0;background:${C.fondo};color:${C.tinta}">${out.join('')}</body></html>`;
}

function lineasPantalla(l, pantallas) {
  for (const p of pantallas || []) {
    if (p.sinDatos) { l.push('', `${p.pantalla} ${p.nombre}: sin datos`); continue; }
    l.push('', `${p.pantalla} ${p.nombre}: ${fmt(p.usados)} de ${fmt(CAPACIDAD_SLOTS)} slots · ${p.pct} %${p.confiable ? '' : ' (no confiable)'} · ${fmt(p.totalSpots)} spots · Venta ${fmt(p.totalVenta.slots)} · Filler ${fmt(p.totalFiller.slots)} · Libre ${fmt(p.libre)}`);
    for (const [t, lista] of [['VENTA', p.venta], ['FILLER', p.filler]]) for (const x of lista) l.push(`  ${t} · ${x.cliente}: ${fmt(x.spots)} spots · ${fmt(x.slots)} slots`);
  }
}
function texto(r, sec, nombre) {
  const S = Object.assign({}, TODAS_SECCIONES, sec);
  const l = [...(r.aviso ? lineasAviso(r.aviso) : []), `¡Hola${nombre ? ', ' + nombre : ''}! Soy tu agente de VEO. ${fraseDelDia(r.generado)} Aquí va el estatus operativo.`, '', `Resumen diario · VEO Territorios (${diaLargo(r.ayer)})`, ''];
  if (S.alertas && r.verPuntos && r.puntos) {
    const P = r.puntos;
    l.push('PUNTOS DE ATENCIÓN');
    for (const [t, R] of [['Pantallas · cierre de ayer', P.ayer], ['Pantallas · hoy', P.hoy]]) {
      if (!R) continue;
      if (R.pendiente) { l.push('', `${t}: lectura pendiente. ${textoHoyPendiente(R)}`); continue; }
      l.push('', `${t}: ${R.total} de ${R.meta} clientes vendidos (${R.pct} %)`);
      for (const f of R.filas) l.push(f.sinDatos ? `  ${f.pantalla}: sin datos` : `  ${f.pantalla}: ${f.vendidos} vendidos · ${f.filler} filler · ${f.pct} % de ${META_CLIENTES}`);
      l.push(`  Comentario del agente: ${R.comentario.texto}`, `  Consejo: ${R.comentario.consejo}`);
    }
    const K = P.crm;
    l.push('', `CRM: ${K.pipeline} predios en el pipeline (ayer ${K.pipelineAyer}) · ${K.operacion} en operación`);
    for (const e of K.eventos) l.push(`  · ${e.tipo.replace('_', ' ')}: ${e.predio}${e.fase ? ' → ' + e.fase : ''}${e.motivo ? ` · Motivo: ${e.motivo}` : ''}`);
    l.push(`  Comentario del agente: ${K.texto}`, `  Consejo: ${K.consejo}`);
    l.push('', 'Estatus operativo:');
    for (const x of P.estatus) l.push(`  ${x.pantalla}: ${x.ok ? 'Sin problema' : x.problemas.join(' · ')}`);
    l.push('');
  }
  if (S.alertas) {
    l.push(r.alertas.length ? `ALERTAS (${r.alertas.length})` : 'Sin alertas.');
    for (const a of r.alertas) l.push(`${a.nivel === 'alta' ? '[URGENTE]' : '[Revisar]'} ${a.area}: ${a.texto}`);
  }
  if (S.cierre) {
    l.push('', `PANTALLAS · CIERRE DE AYER (${diaLargo(r.ayer)}${r.fuente === 'corte' ? ', corte de las 23:59' : ', lectura actual de Navori'})`);
    lineasPantalla(l, r.pantallas);
  }
  if (S.hoy && r.pantallasHoy && r.pantallasHoy.length) { l.push('', 'PANTALLAS · HOY (corte de las 7:59)'); lineasPantalla(l, r.pantallasHoy); }
  if (S.estatus && r.camaras && r.camaras.length) {
    l.push('', 'ESTATUS OPERATIVO DE PANTALLAS');
    for (const c of r.camaras) {
      const i = c.info || {}, extra = [i.brillo != null ? `brillo ${Math.round(i.brillo)} %` : '', i.player?.estado ? `player ${i.player.estado}` : '', i.procesador?.estado ? `procesador ${i.procesador.estado}` : '', i.tarjetas?.total ? `tarjetas ${i.tarjetas.ok} de ${i.tarjetas.total} OK${i.tarjetas.problemas?.length ? ` (${i.tarjetas.problemas.join('; ')})` : ''}` : '', i.temperatura?.max != null ? `temp. máx. ${i.temperatura.max} °C` : '', i.potencia?.kw != null ? `potencia promedio ${kwTexto(i.potencia.kw)} kW (${intervaloPotencia(i.potencia)}, medidor del sitio)` : ''].filter(Boolean).join(' · ');
      l.push(`  ${c.pantalla} ${c.nombre}: video ${c.ok ? 'en línea' : 'sin señal'}${extra ? ' · ' + extra : ''}`);
    }
  }
  if (S.crm) {
    l.push('', 'CRM: ' + r.porFase.map(f => `${f.etiqueta} ${f.n}`).join(' · ') + ` · Total ${r.total}`);
    l.push(`Movimientos 24 h: ${r.actividad.length} · Solicitudes pendientes: ${r.solicitudes.length} · Sin movimiento: ${r.estancados.length}`);
  }
  l.push('', APP_URL);
  return l.join('\n');
}

// ── Envío ──
const EMAIL_RX = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
// Lista de respaldo: la variable VEO_AGENTE_PARA (correos separados por coma), todas las secciones.
const destinatarios = () => String(process.env.VEO_AGENTE_PARA || '').split(/[,;\s]+/).map(s => s.trim()).filter(s => EMAIL_RX.test(s));
const configured = () => !!(String(process.env.RESEND_API_KEY || '').trim() && destinatarios().length);

// Destinatarios administrados desde la app (tabla veo_agente_destinatarios): cada uno con el nombre y las
// secciones que eligió. Devuelve null si la tabla no existe o falla, para caer al respaldo de la variable.
async function destinatariosApp() {
  try {
    const rows = await src.db.raw('select email, nombre, activo, ver_alertas, ver_cierre, ver_hoy, ver_estatus, ver_crm, ver_predios, adj_reporte from veo_agente_destinatarios where activo = true order by id asc');
    return rows.filter(x => EMAIL_RX.test(String(x.email || ''))).map(x => ({
      email: String(x.email).trim(), nombre: String(x.nombre || '').trim(),
      sec: { alertas: x.ver_alertas, cierre: x.ver_cierre, hoy: x.ver_hoy, estatus: x.ver_estatus, crm: x.ver_crm, predios: x.ver_predios },
      adjReporte: !!x.adj_reporte,
    }));
  } catch (e) { console.error('VEO_AGENTE destinatarios', e.code || '', String(e.message || '').slice(0, 120)); return null; }
}

// Administradores del agente (aviso_admin): reciben el aviso cuando se retiene el correo diario.
async function adminsAviso() {
  try {
    const rows = await src.db.raw('select email, nombre from veo_agente_destinatarios where aviso_admin = true order by id asc');
    return rows.filter(x => EMAIL_RX.test(String(x.email || ''))).map(x => ({ email: String(x.email).trim(), nombre: String(x.nombre || '').trim() }));
  } catch (e) { console.error('VEO_AGENTE admins', e.code || '', String(e.message || '').slice(0, 120)); return []; }
}
// Revisores (casilla «Revisión previa», revision_previa): reciben el aviso de las 6:15 si la lectura viene mal.
// Si nadie tiene la casilla, el aviso va a los administradores del agente.
async function revisoresPrevios() {
  try {
    const rows = await src.db.raw('select email, nombre from veo_agente_destinatarios where revision_previa = true order by id asc');
    const lista = rows.filter(x => EMAIL_RX.test(String(x.email || ''))).map(x => ({ email: String(x.email).trim(), nombre: String(x.nombre || '').trim() }));
    if (lista.length) return lista;
  } catch (e) { console.error('VEO_AGENTE revisores', e.code || '', String(e.message || '').slice(0, 120)); }
  return adminsAviso();
}
function nombrePdf(r) {
  const ymd = fechaMonterrey(r.generado);
  return `Reporte ejecutivo VEO ${ymd}.pdf`;
}
// `idem` (sólo el envío diario): llave de Resend por día y destinatario. Si ese correo ya salió hoy (un intento
// anterior que murió a medias), Resend no lo vuelve a mandar: responde 409 y aquí se cuenta como ya enviado.
// `programado` (ISO): Resend lo entrega a esa hora exacta (scheduled_at) en vez de mandarlo ya.
async function enviarUno(r, { to, subject, sec, nombre, pdf, idem, programado }) {
  const attachments = [{ filename: 'logo-veo.png', content: LOGO.base64, content_id: LOGO_CID, content_type: 'image/png', disposition: 'inline' }];
  // Reporte ejecutivo en PDF: adjunto normal (descargable), sólo para quien lo tenga activado.
  if (pdf) attachments.push({ filename: nombrePdf(r), content: pdf.toString('base64'), content_type: 'application/pdf' });
  const headers = { Authorization: `Bearer ${String(process.env.RESEND_API_KEY).trim()}`, 'Content-Type': 'application/json' };
  if (idem) headers['Idempotency-Key'] = String(idem).slice(0, 256);
  const resp = await src.fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      from: String(process.env.VEO_AGENTE_DE || '').trim() || REMITENTE_PRUEBA, to, subject,
      html: html(r, sec, nombre, `cid:${LOGO_CID}`), text: texto(r, sec, nombre),
      attachments,
      // Si para la hora programada faltan menos de 30 s (p. ej. el cron llegó a las 7:59), sale de inmediato.
      ...(programado && new Date(programado) - src.now() > 30000 ? { scheduled_at: programado } : {}),
    }),
    signal: AbortSignal.timeout(20000),
  });
  const body = await resp.json().catch(() => ({}));
  // invalid_idempotent_request: con esa llave ya salió hoy un correo (con datos de otro momento).
  // concurrent_idempotent_requests: otro intento lo está mandando en este instante.
  if (idem && resp.status === 409 && ['invalid_idempotent_request', 'concurrent_idempotent_requests'].includes(body?.name)) return 'ya-enviado';
  if (!resp.ok) { console.error('VEO_AGENTE resend', resp.status, String(body?.message || '').slice(0, 200)); throw Object.assign(new Error('Resend rechazó el correo: ' + String(body?.message || resp.status).slice(0, 200)), { status: 502 }); }
  return body.id;
}

// Genera el PDF del reporte ejecutivo sin tumbar el envío: si falla, el correo se manda sin adjunto.
async function pdfReporteSeguro() {
  try { const buf = await src.reportePdf(); return Buffer.isBuffer(buf) ? buf : (buf ? Buffer.from(buf) : null); }
  catch (e) { console.error('VEO_AGENTE reporte-pdf', String(e.message || '').slice(0, 160)); return null; }
}
async function enviar(r, opts = {}) {
  if (!String(process.env.RESEND_API_KEY || '').trim()) throw Object.assign(new Error('Agente sin configurar: falta RESEND_API_KEY.'), { status: 503 });
  const subject = asunto(r);
  // Modo prueba: enviar SÓLO a un correo (sus secciones si está dado de alta; si no, todas). No toca a los demás.
  const solo = String(opts.solo || '').trim();
  if (solo) {
    if (!EMAIL_RX.test(solo)) throw Object.assign(new Error('Correo de prueba inválido.'), { status: 400 });
    const lista0 = await destinatariosApp();
    const d = (lista0 || []).find(x => x.email.toLowerCase() === solo.toLowerCase());
    const sec = d ? d.sec : TODAS_SECCIONES;
    // Sin ninguna sección marcada (ni reporte PDF) el correo saldría en blanco: se avisa en vez de mandarlo.
    if (d && !SECCIONES.some(k => d.sec[k]) && !d.adjReporte) throw Object.assign(new Error(`${solo} no tiene ninguna sección marcada en «Qué recibe cada mañana»: el correo saldría en blanco. Marca al menos una y guarda.`), { status: 400 });
    const nombre = (d && d.nombre) || nombreDeEmail(solo);
    const pdf = (opts.adjunto || (d && d.adjReporte)) ? await pdfReporteSeguro() : null;
    const id = await enviarUno(r, { to: [solo], subject, sec, nombre, pdf, programado: opts.programado });
    return { id, para: 1, fuente: 'prueba', solo, adjunto: !!pdf, programado: opts.programado || null };
  }
  const lista = await destinatariosApp();
  // Lista administrada desde la app: un correo personalizado por destinatario (sólo sus secciones).
  if (lista && lista.length) {
    // El reporte ejecutivo en PDF se genera UNA sola vez y se adjunta a quien lo tenga activado.
    const pdf = lista.some(d => d.adjReporte) ? await pdfReporteSeguro() : null;
    const ids = [], fallidos = [];
    for (const d of lista) {
      if (!SECCIONES.some(k => d.sec[k]) && !d.adjReporte) continue; // sin secciones y sin adjunto: nada que mandar
      // Un destinatario que falla no detiene a los demás. Al final, si alguno falló, se lanza el error para que el
      // disparador reintente: gracias a la llave de Resend, el reintento sólo le llega a quien no lo recibió.
      try {
        ids.push(await enviarUno(r, { to: [d.email], subject, sec: d.sec, nombre: d.nombre || nombreDeEmail(d.email), pdf: d.adjReporte ? pdf : null, idem: opts.idem && `${opts.idem}/${d.email.toLowerCase()}`, programado: opts.programado }));
      } catch (e) { fallidos.push({ email: d.email, error: e }); }
    }
    if (fallidos.length) {
      const e = fallidos[0].error;
      e.message = `${e.message} (fallaron ${fallidos.length} de ${fallidos.length + ids.length}: ${fallidos.map(f => f.email).join(', ')})`;
      throw e;
    }
    return { id: ids.find(x => x && x !== 'ya-enviado') || ids[0], para: ids.length, fuente: 'app', adjunto: !!pdf, programado: opts.programado || null };
  }
  // Respaldo: la variable VEO_AGENTE_PARA, un solo correo a todos con todas las secciones.
  const para = destinatarios();
  if (!para.length) throw Object.assign(new Error('Agente sin destinatarios: da de alta correos en la app o configura VEO_AGENTE_PARA.'), { status: 503 });
  const id = await enviarUno(r, { to: para, subject, idem: opts.idem && `${opts.idem}/variable`, programado: opts.programado });
  return { id, para: para.length, fuente: 'variable', programado: opts.programado || null };
}

async function reporte(fecha) { return analizar(await recolectar(fecha)); }
// El resumen nuevo de «Puntos de atención» (KPIs, clientes vs meta, CRM y estatus) va en todos los envíos: diario,
// pruebas y vista previa. Aprobado por DG el 2026-12-12. Para volver al formato anterior: VEO_AGENTE_PUNTOS=0 en Vercel.
const puntosParaTodos = () => String(process.env.VEO_AGENTE_PUNTOS || '').trim() !== '0';
// Respuesta del envío diario: `estado` le dice al disparador si ya terminó o debe reintentar.
//   enviado    → este intento mandó el correo del día.            (terminar)
//   ya_enviado → otro intento ya lo mandó hoy.                     (terminar)
//   en_curso   → otro intento lo está mandando ahora mismo.        (reintentar en un momento)
//   programado → (7:00–7:59) la lectura está completa y el correo quedó programado en Resend para las 8:00:00. (terminar)
//   temprano   → todavía no son las 7:00 en Monterrey.            (reintentar más tarde)
//   esperando_datos → la lectura no está completa todavía.       (reintentar en un momento)
//   retenido   → pasado el margen la lectura seguía incompleta: no se envió a nadie, se avisó al administrador.
//                Las llamadas siguientes del día reciben «ya_enviado» (motivo: retenido).
// Si el envío falla, se lanza el error (HTTP ≠ 200) y el disparador reintenta.
async function tomarCandado(hoy) {
  const db = src.db;
  let claim;
  try {
    claim = await db.raw('insert into veo_agente_envios(fecha) values ($1) on conflict (fecha) do nothing returning fecha', [hoy]);
  } catch (e) {
    // Si el candado falla (p. ej. la tabla no existe aún), mejor enviar que quedarse sin correo.
    console.error('VEO_AGENTE candado', e.code || '', String(e.message || '').slice(0, 120));
    return { tomado: true };
  }
  if (!Array.isArray(claim) || claim.length) return { tomado: true };
  // Ya hay fila del día. Sin resend_id y vieja: es de un intento que murió a medias → se retoma.
  try {
    const retomado = await db.raw(`update veo_agente_envios set enviado_at = now() where fecha = $1 and resend_id is null and enviado_at < now() - interval '${CANDADO_MIN} minutes' returning fecha`, [hoy]);
    if (Array.isArray(retomado) && retomado.length) { console.error('VEO_AGENTE candado vencido retomado', hoy); return { tomado: true }; }
    const fila = (await db.raw('select resend_id from veo_agente_envios where fecha = $1', [hoy]))[0];
    return { tomado: false, estado: fila && fila.resend_id == null ? 'en_curso' : 'ya_enviado', retenido: !!(fila && String(fila.resend_id || '').startsWith('retenido:')), programado: !!(fila && String(fila.resend_id || '').startsWith('programado:')) };
  } catch (e) {
    console.error('VEO_AGENTE candado (revisión)', e.code || '', String(e.message || '').slice(0, 120));
    return { tomado: false, estado: 'en_curso' };
  }
}
async function diario(opts = {}) {
  // Prueba a un solo correo: siempre envía, sin horario, candado ni registro.
  if (opts.solo) {
    const r = await reporte();
    r.verPuntos = true;
    const v = validarLectura(r);
    r.aviso = { tipo: 'prueba', ok: v.ok, checks: v.checks };
    // La prueba también va programada (llega en ~1 min): así prueba el mismo camino que el envío de las 8:00.
    const envio = await enviar(r, { ...opts, programado: new Date(src.now().getTime() + 60000).toISOString() });
    return { ok: true, estado: 'enviado', alertas: r.alertas.length, enviado: envio };
  }
  const ahora = src.now(), hoy = fechaMonterrey(ahora);
  // El envío manual (forzar) se salta horario y candado.
  if (!opts.forzar) {
    if (minutosMonterrey(ahora) < HORA_PROGRAMAR) {
      return { ok: true, estado: 'temprano', enviado: { omitido: true, motivo: 'todavía no son las 7:00 en Monterrey', fecha: hoy } };
    }
    const c = await tomarCandado(hoy);
    if (!c.tomado) {
      const motivo = c.estado === 'en_curso' ? 'otro disparador lo está enviando' : c.retenido ? 'hoy se retuvo por datos incompletos; ya se avisó al administrador' : c.programado ? 'ya quedó programado en Resend para las 8:00:00' : 'ya se envió hoy';
      return { ok: true, estado: c.estado, enviado: { omitido: true, motivo, fecha: hoy } };
    }
  }
  // Entre las 7:00 y las 7:59 no se envía: se programa en Resend para las 8:00:00 (sólo si la lectura está completa).
  const programar = !opts.forzar && minutosMonterrey(ahora) < HORA_ENVIO;
  try {
    const r = await reporte();
    r.verPuntos = puntosParaTodos();
    // El agente revisa su propia lectura. Si no puede confirmar que leyó bien, NO informa a nadie:
    // dentro del margen (hasta las 8:15) suelta el candado y el disparador vuelve a revisar; pasado el margen,
    // retiene el correo y sólo avisa a los administradores. «Enviar ahora» (forzar) lo decide el administrador.
    if (!opts.forzar) {
      const v = validarLectura(r);
      if (!v.ok) {
        if (programar || minutosMonterrey(src.now()) < HORA_ENVIO + esperaHoyMin()) {
          try { await src.db.raw('delete from veo_agente_envios where fecha = $1 and resend_id is null', [hoy]); } catch (_) {}
          return { ok: true, estado: 'esperando_datos', revision: v.checks, enviado: { omitido: true, motivo: 'La lectura no está completa; vuelvo a revisar', fecha: hoy } };
        }
        if (r.puntos && r.puntos.hoy) r.puntos.hoy.esperado = true;
        r.aviso = { tipo: 'retenido', ok: false, checks: v.checks };
        const admins = await adminsAviso();
        if (!admins.length) throw Object.assign(new Error('Correo retenido por datos incompletos y no hay administrador del agente marcado para avisarle.'), { status: 503 });
        const ids = [];
        for (const a of admins) ids.push(await enviarUno(r, { to: [a.email], subject: asunto(r), nombre: a.nombre || nombreDeEmail(a.email), idem: `veo-agente/${hoy}/retenido/${a.email.toLowerCase()}` }));
        try {
          await src.db.raw('insert into veo_agente_envios(fecha, para, resend_id, enviado_at) values ($1,$2,$3, now()) on conflict (fecha) do update set para = excluded.para, resend_id = excluded.resend_id, enviado_at = now()', [hoy, 0, 'retenido:' + String(ids[0] || 'sin-id')]);
        } catch (e) { console.error('VEO_AGENTE registro retenido', String(e.message || '').slice(0, 120)); }
        return { ok: true, estado: 'retenido', revision: v.checks, alertas: r.alertas.length, enviado: { retenido: true, admins: admins.length, fecha: hoy } };
      }
    }
    // Llave de Resend por día (y destinatario, ver enviar): un reintento no duplica correos. «Enviar ahora» no la usa.
    // Misma llave al programar y al enviar: si quedó programado para alguien, un reintento después no se lo duplica.
    if (programar) r.horaEnvio = ochoEnPunto(hoy);
    const envio = await enviar(r, opts.forzar ? opts : { ...opts, idem: `veo-agente/${hoy}`, programado: programar ? r.horaEnvio : undefined });
    // Registra el envío del día (crea o actualiza la fila del candado). resend_id nunca queda vacío al terminar bien:
    // una fila sin resend_id significa «en curso».
    try {
      await src.db.raw('insert into veo_agente_envios(fecha, para, resend_id, enviado_at) values ($1,$2,$3, now()) on conflict (fecha) do update set para = excluded.para, resend_id = excluded.resend_id, enviado_at = now()', [hoy, Number(envio.para) || 0, (programar ? 'programado:' : '') + String(envio.id || 'sin-id')]);
    } catch (e) { console.error('VEO_AGENTE registro', String(e.message || '').slice(0, 120)); }
    return { ok: true, estado: programar ? 'programado' : 'enviado', alertas: r.alertas.length, enviado: envio };
  } catch (e) {
    // El envío falló: libera el candado para que el siguiente intento lo retome de inmediato.
    if (!opts.forzar) { try { await src.db.raw('delete from veo_agente_envios where fecha = $1 and resend_id is null', [hoy]); } catch (_) {} }
    throw e;
  }
}
// ── Revisión previa (6:00–7:55) ──
// Respuesta: `estado` le dice al disparador si ya terminó o debe volver a preguntar.
//   temprano          → todavía no son las 6:00.                                   (reintentar más tarde)
//   observando        → la lectura no está completa, pero aún no son las 6:15.    (reintentar en un minuto)
//   ok / ya_revisado  → la lectura está completa.                                  (terminar)
//   avisado / ya_avisado → a las 6:15 seguía incompleta y se avisó a los revisores. (terminar)
//   sin_destinatarios → nadie tiene «Revisión previa» ni es administrador.         (terminar)
//   fuera_de_horario  → ya son las 7:55: la revisión la hace el envío diario.     (terminar)
const horaMonterrey = f => new Intl.DateTimeFormat('es-MX', { timeZone: TZ, hour: 'numeric', minute: '2-digit' }).format(new Date(f));
async function estadoRevision(hoy) {
  try { return (await src.db.raw('select estado from veo_agente_revisiones where fecha = $1', [hoy]))[0] || null; }
  catch (e) { console.error('VEO_AGENTE revisión (lectura)', e.code || '', String(e.message || '').slice(0, 120)); return null; }
}
async function guardarRevision(hoy, estado, resendId = null) {
  try {
    await src.db.raw(`insert into veo_agente_revisiones(fecha, estado, resend_id, primera_falla, actualizado_at) values ($1, $2, $3, $4::timestamptz, now())
      on conflict (fecha) do update set estado = excluded.estado, resend_id = coalesce(excluded.resend_id, veo_agente_revisiones.resend_id),
      primera_falla = coalesce(veo_agente_revisiones.primera_falla, excluded.primera_falla), actualizado_at = now()`,
    [hoy, estado, resendId, estado === 'ok' ? null : src.now().toISOString()]);
  } catch (e) { console.error('VEO_AGENTE revisión (registro)', e.code || '', String(e.message || '').slice(0, 120)); }
}
async function revisionPrevia() {
  const ahora = src.now(), hoy = fechaMonterrey(ahora), min = minutosMonterrey(ahora);
  if (min < HORA_REVISION) return { ok: true, estado: 'temprano', motivo: 'La revisión previa empieza a las 6:00 en Monterrey', fecha: hoy };
  if (min >= HORA_ENVIO - TOLERANCIA_MIN) return { ok: true, estado: 'fuera_de_horario', motivo: 'Desde las 7:55 la lectura la revisa el envío diario', fecha: hoy };
  const prev = await estadoRevision(hoy);
  if (prev && prev.estado === 'avisado') return { ok: true, estado: 'ya_avisado', fecha: hoy };
  if (prev && prev.estado === 'ok') return { ok: true, estado: 'ya_revisado', fecha: hoy };
  const r = await reporte();
  r.verPuntos = puntosParaTodos();
  const v = validarLectura(r);
  if (v.ok) { await guardarRevision(hoy, 'ok'); return { ok: true, estado: 'ok', revision: v.checks, fecha: hoy }; }
  if (minutosMonterrey(src.now()) < HORA_REVISION + MARGEN_REVISION_MIN) {
    await guardarRevision(hoy, 'observando');
    return { ok: true, estado: 'observando', revision: v.checks, motivo: 'La lectura no está completa; si a las 6:15 sigue así, aviso a los revisores', fecha: hoy };
  }
  const para = await revisoresPrevios();
  if (!para.length) {
    console.error('VEO_AGENTE revisión previa: lectura incompleta y nadie marcado para avisarle', hoy);
    return { ok: true, estado: 'sin_destinatarios', revision: v.checks, fecha: hoy };
  }
  r.aviso = { tipo: 'revision', ok: false, checks: v.checks, hora: horaMonterrey(src.now()) };
  // Llave de Resend por día y revisor: aunque varios disparadores lleguen a la vez, cada quien lo recibe una vez.
  const ids = [], fallidos = [];
  for (const p of para) {
    try { ids.push(await enviarUno(r, { to: [p.email], subject: asunto(r), nombre: p.nombre || nombreDeEmail(p.email), idem: `veo-agente/${hoy}/revision/${p.email.toLowerCase()}` })); }
    catch (e) { fallidos.push({ email: p.email, error: e }); }
  }
  if (fallidos.length) { const e = fallidos[0].error; e.message = `${e.message} (aviso de revisión previa: fallaron ${fallidos.map(f => f.email).join(', ')})`; throw e; }
  await guardarRevision(hoy, 'avisado', String(ids.find(x => x && x !== 'ya-enviado') || ids[0] || 'sin-id'));
  return { ok: true, estado: 'avisado', revision: v.checks, alertas: r.alertas.length, enviado: { avisados: para.length, fecha: hoy } };
}
// ── Recorrido de mercado: envío MANUAL desde la app (Agente → «Recorrido de mercado») ──
// No forma parte del correo diario de las 8:00. Administración carga el PDF del levantamiento (anunciantes vistos
// en otras pantallas); el navegador lo convierte en imágenes (una por página, con pdf.js) y extrae su texto. El
// correo muestra las páginas TAL CUAL (imágenes en línea, sin PDF adjunto) y al final la recomendación y el
// análisis del agente. Sólo sale cuando el administrador lo envía, a los destinatarios que él elige.
const ASUNTO_RECORRIDO = 'Recorrido de Mercado';
const MENSAJE_RECORRIDO = [
  'Todos los días el agente de VEO analiza la venta de nuestros espectaculares y el resultado es claro: la ocupación no ha crecido al ritmo que necesitamos. Por eso, desde Administración hicimos un recorrido por distintos corredores de la ciudad para identificar qué marcas se están anunciando hoy en otras pantallas.',
  'Arriba está el levantamiento completo. Cada anunciante es un cliente potencial: ya invierte en publicidad exterior y conoce el valor del medio, así que la conversación empieza con ventaja.',
  'Les pedimos:\n• Revisar el listado e identificar a los anunciantes que todavía no trabajan con nosotros.\n• Priorizar a los que mejor encajen con nuestras pantallas de Ruiz Cortines y Lincoln.\n• Buscarlos, presentarles VEO y dar seguimiento hasta el cierre.',
  'Esta información la compartiremos de forma continua, con cada nuevo recorrido, para que siempre tengan a la vista qué clientes potenciales están activos en este momento en otras pantallas.',
].join('\n\n');

const MESES = /\b(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)\s+(\d{4})\b/i;
const esPie = l => l.length >= 15 && /[A-ZÁÉÍÓÚÑ]{4}/.test(l) && l === l.toUpperCase(); // «LEVANTAMIENTO DE PUBLICIDAD… / 02»
const sinAcento = t => String(t).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[’']/g, "'").replace(/\s+/g, ' ').trim();
const RX_CONTEO = /^(\d{1,3})\s+anuncios?\b/i, RX_ITEM = /^\d{1,3}[.)]\s+(.+)$/;
const esCab = l => /^\d{1,2}\s+[^•\d]/.test(l) && !l.includes('•') && !RX_CONTEO.test(l);
/** Lee el texto del levantamiento (tal como sale del PDF) y lo ordena en ubicaciones con sus anunciantes.
 * Ubicación: «NN Nombre» (puede venir partido en 2-3 renglones) con su conteo «(n)» o «n anuncios»; debajo, los
 * anunciantes separados por «•» o numerados «1. Nombre». Lo demás (notas, pies de página) se ignora. */
function inventarioRecorrido(texto) {
  const L = String(texto || '').replace(/\r/g, '').split('\n').map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const inv = { titulo: '', resumen: '', periodo: '', ubicaciones: [] };
  for (let i = 0; i < L.length; i++) {
    const l = L[i];
    const per = l.match(MESES); if (per && !inv.periodo) inv.periodo = capital(per[1].toLowerCase()) + ' ' + per[2];
    if (esCab(l)) {
      let nombre = l.replace(/^\d{1,2}\s+/, ''), j = i, total = null;
      for (let k = 0; k < 4; k++) {
        const c = nombre.match(/^(.*?)\s*\((\d{1,3})\)$/);
        if (c) { nombre = c[1].trim(); total = +c[2]; break; }
        const sig = L[j + 1];
        if (sig && RX_CONTEO.test(sig)) { total = +sig.match(RX_CONTEO)[1]; j++; break; }
        if (sig && !sig.includes('•') && !/^\d/.test(sig) && !esPie(sig)) { j++; nombre += ' ' + sig; } else break;
      }
      if (total == null) continue;
      const partes = [];
      for (j++; j < L.length && !esCab(L[j]) && !esPie(L[j]); j++) partes.push(L[j]);
      const numerados = partes.filter(x => RX_ITEM.test(x));
      const anunciantes = (numerados.length >= partes.filter(x => x.includes('•')).length && numerados.length
        ? numerados.map(x => x.match(RX_ITEM)[1])
        : partes.filter(x => !RX_ITEM.test(x)).join(' ').split('•')).map(x => x.replace(/\s+/g, ' ').trim()).filter(Boolean);
      inv.ubicaciones.push({ num: l.match(/^\d{1,2}/)[0].padStart(2, '0'), nombre: nombre.trim(), total, anunciantes });
      i = j - 1;
      continue;
    }
    if (!inv.ubicaciones.length) {
      if (!inv.resumen && /\bubicaciones\b/i.test(l)) inv.resumen = l;
      else if (!inv.titulo && !esPie(l) && !/^\d/.test(l)) inv.titulo = l;
    }
  }
  // Ranking: cuántas veces aparece cada anunciante (sin distinguir acentos ni mayúsculas) y en cuántas ubicaciones.
  const cuenta = new Map();
  for (const u of inv.ubicaciones) for (const a of u.anunciantes) { const k = sinAcento(a); const c = cuenta.get(k) || { nombre: a, n: 0, ubic: new Set() }; c.n++; c.ubic.add(u.num); cuenta.set(k, c); }
  inv.anuncios = inv.ubicaciones.reduce((t, u) => t + u.anunciantes.length, 0);
  inv.distintos = cuenta.size;
  inv.ranking = [...cuenta.values()].sort((a, b) => b.n - a.n || b.ubic.size - a.ubic.size || a.nombre.localeCompare(b.nombre, 'es')).map(c => ({ nombre: c.nombre, n: c.n, ubicaciones: c.ubic.size, institucional: esInstitucional(c.nombre) }));
  inv.top = inv.ranking.filter(c => c.n >= 2).slice(0, 15);
  return inv;
}
// Gobierno, partidos e instituciones públicas: se separan de las marcas comerciales (prospectos de venta).
const esInstitucional = n => /\b(morena|movimiento ciudadano|mc|dif|gobierno|evoluciona|cumplimos|obra terminada|metrorrey|uanl|imss|issste|municipio|ayuntamiento|secretar[ií]a|vacante)\b/i.test(sinAcento(n));
/** Texto ordenado (se guarda con el recorrido): encabezado y un bloque por ubicación. */
function textoInventario(inv, crudo = '') {
  if (!inv.ubicaciones.length) return String(crudo || '').replace(/\r/g, '').split('\n').map(l => l.trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return [[inv.titulo, [inv.resumen, inv.periodo].filter(Boolean).join(' · ')].filter(Boolean).join('\n'),
    ...inv.ubicaciones.map(u => `${u.num} ${u.nombre} (${u.total})\n${u.anunciantes.join(' • ')}`)].filter(Boolean).join('\n\n');
}

// Párrafos separados por línea en blanco; las líneas que empiezan con «•» o «-» se vuelven viñetas.
function parrafosRecorrido(mensaje) {
  return String(mensaje || '').replace(/\r/g, '').split(/\n\s*\n/).map(b => b.trim()).filter(Boolean).map(b => {
    const lineas = b.split('\n').map(l => l.trim()).filter(Boolean);
    const vin = lineas.filter(l => /^[•\-–]\s*/.test(l)), resto = lineas.filter(l => !/^[•\-–]\s*/.test(l));
    const p = resto.length ? `<p style="margin:0 0 12px;font-size:14.5px;line-height:1.65;color:${C.texto};${JUST}">${resto.map(esc).join('<br>')}</p>` : '';
    const ul = vin.length ? `<ul style="margin:-4px 0 14px;padding-left:20px">${vin.map(l => `<li style="margin:0 0 6px;font-size:14.5px;line-height:1.55;color:${C.texto}">${esc(l.replace(/^[•\-–]\s*/, ''))}</li>`).join('')}</ul>` : '';
    return p + ul;
  }).join('');
}
const listaNombres = l => l.map(x => x.nombre).join(', ').replace(/, ([^,]*)$/, ' y $1');
const kpiRec = (v, t, color) => `<td width="33%" valign="top" style="padding:4px"><div style="border:1px solid ${C.linea};border-top:3px solid ${color};border-radius:12px;padding:12px 12px 10px;background:#fff"><div style="font-size:24px;font-weight:800;color:${C.tinta};line-height:1">${v}</div><div style="font-size:11px;color:${C.gris};margin-top:5px;line-height:1.3">${t}</div></div></td>`;
const chipRec = (t, fondo, borde) => `<span style="display:inline-block;margin:0 6px 8px 0;padding:6px 12px;border-radius:999px;background:${fondo};border:1px solid ${borde};color:${C.tinta};font-size:13px;font-weight:700">${esc(t.nombre)} <span style="color:${C.rosa}">×${t.n}</span>${t.ubicaciones > 1 ? `<span style="color:${C.gris};font-weight:400"> · ${t.ubicaciones} ubic.</span>` : ''}</span>`;
// Análisis del agente: totales, marcas con más presencia (prospectos), puntos con más actividad e institucionales.
function analisisRecorrido(inv) {
  if (!inv.ubicaciones.length) return '';
  const marcas = inv.ranking.filter(r => !r.institucional), inst = inv.ranking.filter(r => r.institucional);
  const topMarcas = marcas.filter(r => r.n >= 2).slice(0, 12), puntos = [...inv.ubicaciones].sort((a, b) => b.anunciantes.length - a.anunciantes.length).slice(0, 3);
  const out = [`<table cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;margin:4px 0 10px"><tr>${kpiRec(inv.ubicaciones.length, 'ubicaciones recorridas', C.rosa)}${kpiRec(inv.anuncios, 'anuncios observados', C.cianVivo)}${kpiRec(marcas.length, 'marcas comerciales distintas', C.morado)}</tr></table>`];
  const p = t => `<p style="margin:12px 0 8px;font-size:14.5px;line-height:1.65;color:${C.texto};${JUST}">${t}</p>`;
  if (topMarcas.length) {
    out.push(p(`<b style="color:${C.tinta}">Por dónde empezar:</b> estas marcas se repiten en varios anuncios o ubicaciones, señal de que hoy están invirtiendo fuerte en exterior. Son los prospectos más calientes.`));
    out.push(`<div>${topMarcas.map(t => chipRec(t, '#fff0f5', '#ffc9da')).join('')}</div>`);
  }
  out.push(p(`<b style="color:${C.tinta}">Puntos con más actividad publicitaria:</b> ${puntos.map(u => `${esc(u.num)} ${esc(u.nombre)} (${u.anunciantes.length} anuncios)`).join('; ')}. Ahí compiten más marcas por la atención: es un buen argumento para ofrecerles nuestras pantallas como alternativa.`));
  if (marcas.length) out.push(p(`<b style="color:${C.tinta}">En total detectamos ${marcas.length} marcas comerciales distintas.</b> Las que aparecen una sola vez también son prospectos: quizá prueban el medio por primera vez y están abiertas a nuevas ubicaciones.`));
  if (inst.length) out.push(p(`<b style="color:${C.tinta}">Gobierno, partidos e instituciones (${inst.length}):</b> ${esc(listaNombres(inst.slice(0, 10)))}${inst.length > 10 ? ' y otros' : ''}. Se compran por otra vía (licitación o agencia); no los prioricen en la prospección comercial.`));
  return out.join('');
}
// Las páginas del PDF van como imágenes en línea (cid:recorrido-p1…), a todo lo ancho: el correo se ve igual que el PDF.
const cidPagina = i => `recorrido-p${i + 1}`;
function htmlRecorrido({ contenido, archivo, prueba, paginas = 0 }, imgSrc = i => `cid:${cidPagina(i)}`) {
  const inv = inventarioRecorrido(contenido);
  return `<div class="cuerpo" style="font-family:${FUENTE};color:${C.texto};background:${C.fondo};width:100%;box-sizing:border-box;margin:0;padding:16px 2%">`
    + (prueba ? `<div style="border:1px solid #c2410c;background:#fff4e8;border-radius:14px;padding:12px 16px;margin:0 0 14px;font-size:13px;color:#7c2d12"><b>Correo de prueba:</b> sólo te llegó a ti. Los destinatarios lo recibirán cuando presiones «Enviar» en la app.</div>` : '')
    + Array.from({ length: paginas }, (_, i) => `<img src="${imgSrc(i)}" alt="Recorrido de Mercado · página ${i + 1}" width="1000" style="display:block;width:100%;max-width:1000px;height:auto;border:0;outline:none;margin:0 auto 14px;border-radius:6px;box-shadow:0 1px 6px rgba(10,27,54,.12)">`).join('')
    + `<div style="max-width:1000px;margin:0 auto">`
    + h2('Recomendación y análisis del agente', 'Tu agente operativo VEO')
    + tarjeta(parrafosRecorrido(MENSAJE_RECORRIDO) + analisisRecorrido(inv) + `<p style="margin:14px 0 0;font-size:14.5px;font-weight:700;color:${C.tinta}">¡Vamos por ellos!</p>`)
    + `<p style="font-size:11.5px;color:${C.gris};margin:14px 4px 0;line-height:1.5">Fuente: levantamiento en campo${archivo ? ` («${esc(archivo)}»)` : ''}. Enviado por el agente de VEO Territorios a petición de Administración.</p></div></div>`;
}
function textoRecorrido({ contenido, prueba }) {
  const inv = inventarioRecorrido(contenido);
  const marcas = inv.ranking ? inv.ranking.filter(r => !r.institucional) : [];
  return [prueba ? '*** CORREO DE PRUEBA: sólo te llegó a ti. ***\n' : '',
    'RECORRIDO DE MERCADO (el levantamiento completo viene como imágenes en la versión HTML de este correo)', '',
    '— RECOMENDACIÓN Y ANÁLISIS DEL AGENTE —', MENSAJE_RECORRIDO,
    inv.ubicaciones.length ? `\n${inv.ubicaciones.length} ubicaciones · ${inv.anuncios} anuncios observados · ${marcas.length} marcas comerciales distintas` : '',
    marcas.some(r => r.n >= 2) ? `\nPor dónde empezar:\n${marcas.filter(r => r.n >= 2).slice(0, 12).map(t => `- ${t.nombre} ×${t.n}`).join('\n')}` : '',
    '\n¡Vamos por ellos!'].filter(Boolean).join('\n');
}
/** Manda el recorrido: prueba → sólo a los administradores del agente; si no, a `para` ({email,nombre}),
 * los destinatarios que eligió el administrador. `paginas`: imágenes de las páginas del PDF (Buffer JPEG), en línea. */
async function enviarRecorrido({ para = [], contenido, archivo, paginas = [], prueba = false, idemBase = '' }) {
  if (!String(process.env.RESEND_API_KEY || '').trim()) throw Object.assign(new Error('Falta RESEND_API_KEY en el servidor.'), { status: 503 });
  const lista = prueba ? await adminsAviso() : para.filter(d => EMAIL_RX.test(String(d.email || '')));
  if (!lista.length) throw Object.assign(new Error(prueba ? 'No hay administrador del agente (casilla «🛡️ Administrador del agente» en tu tarjeta) para recibir la prueba.' : 'Elige al menos un destinatario.'), { status: 400 });
  const datos = { contenido, archivo, prueba, paginas: paginas.length };
  const html = htmlRecorrido(datos), text = textoRecorrido(datos);
  const attachments = paginas.map((buf, i) => ({ filename: `recorrido-p${i + 1}.jpg`, content: Buffer.from(buf).toString('base64'), content_id: cidPagina(i), content_type: 'image/jpeg', disposition: 'inline' }));
  const enviados = [], fallidos = [];
  for (const d of lista) {
    const headers = { Authorization: `Bearer ${String(process.env.RESEND_API_KEY).trim()}`, 'Content-Type': 'application/json' };
    if (idemBase && !prueba) headers['Idempotency-Key'] = `${idemBase}/${d.email.toLowerCase()}`.slice(0, 256);
    try {
      const resp = await src.fetch('https://api.resend.com/emails', { method: 'POST', headers, signal: AbortSignal.timeout(40000), body: JSON.stringify({
        from: String(process.env.VEO_AGENTE_DE || '').trim() || REMITENTE_PRUEBA, to: [d.email], subject: ASUNTO_RECORRIDO, html, text, attachments,
      }) });
      const body = await resp.json().catch(() => ({}));
      if (resp.ok || (resp.status === 409 && ['invalid_idempotent_request', 'concurrent_idempotent_requests'].includes(body?.name))) enviados.push(d.email);
      else { console.error('VEO_AGENTE recorrido', resp.status, String(body?.message || '').slice(0, 200)); fallidos.push({ email: d.email, error: String(body?.message || resp.status).slice(0, 160) }); }
    } catch (e) { fallidos.push({ email: d.email, error: String(e.message || e).slice(0, 160) }); }
  }
  return { enviados, fallidos };
}

module.exports = { enviarRecorrido, MENSAJE_RECORRIDO, ASUNTO_RECORRIDO, inventarioRecorrido, textoInventario, htmlRecorrido, diario, revisionPrevia, reporte, analizar, html, texto, asunto, configured, destinatarios, nombreDeEmail, fraseDelDia, fechaMonterrey, _validar: validarLectura, _src: src };
