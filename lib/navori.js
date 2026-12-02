/* VEO Territorios · pauta de las pantallas desde Navori (tabla navori_analytics en la misma base de DigitalOcean,
 * la llena la sincronización de Navori conforme se reproduce; VEO sólo la lee).
 *   Periodo: el DÍA EN CURSO (hora de Monterrey); se va llenando durante el día.
 *   Se ignora el contenido «Default media» (content_name).
 *   VENTA / FILLER: etiqueta del contenido (media_tags; si viene vacía, tags). Sin etiqueta no cuenta.
 *   Spots: impresiones.  Slots: spots × bloques de 10 s de la duración del spot (20 s = 2 slots).
 *   Pantalla: group_name del player (RC_ORI, RC_PON, LIN_ORI, LIN_PON).
 *   Navori reporta cada creativo DOS veces por player y día (mismo nombre e impresiones, distinto content_id);
 *   sumarlas daba ~36 h/día por pantalla. Se cuenta una vez: máximo de impresiones por (día, pantalla, contenido).
 *   Validado con la regla de VEO: así una pantalla suma ~6,480 slots de 10 s al día (18 h) y coincide con su reporte.
 *   Capacidad diaria por pantalla: 6,480 slots de 10 s.
 */
'use strict';
const pgrest = require('./pgrest.js');
const src = { db: pgrest }; // fuente de datos (las pruebas la sustituyen)
const TTL_MS = 60000;
const CAPACIDAD_SLOTS = 6480; // por pantalla y día (18 h de spots de 10 s)
let cache = null;
const SQL = `
with hoy as (select (now() at time zone 'America/Monterrey')::date as d),
uno as (
  -- una fila por creativo, pantalla y día (Navori duplica cada creativo con otro content_id)
  select a.group_name as g, a.content_name as n,
         lower(coalesce(nullif(max(a.media_tags),''), nullif(max(a.tags),''), '')) as t,
         coalesce(nullif(trim(max(a.customer_name)),''), 'Sin cliente') as c,
         max(a.impressions) as i,
         greatest(1, round(coalesce(max(a.duration_ms),10000) / 10000.0))::int as s,
         max(a.synced_at) as sy
    from navori_analytics a, hoy
   where a.report_date = hoy.d
     and lower(trim(coalesce(a.content_name,''))) <> 'default media'
   group by a.group_name, a.content_name),
base as (select g, t, c, i, s, sy from uno)
select g, case when t like '%venta%' then 'venta' else 'filler' end as tipo, c,
       sum(i)::bigint as spots, sum(i*s)::bigint as slots, max(sy) as sincronizado
  from base
 where t like '%venta%' or t like '%filler%'
 group by 1,2,3
 order by 1,2,4 desc, 3`;
const SQL_HOY = `select (now() at time zone 'America/Monterrey')::date::text as fecha,
  (select max(synced_at) from navori_analytics where report_date=(now() at time zone 'America/Monterrey')::date) as sincronizado`;

/** { periodo:{fecha, actualizado}, pantallas:{ RC_ORI:{ venta:[{cliente,spots,slots}], filler:[…] } } } o null. */
async function pauta() {
  if (!src.db.enabled()) return null;
  if (cache && Date.now() - cache.at < TTL_MS) return cache.data;
  const [rows, [hoy]] = await Promise.all([src.db.raw(SQL), src.db.raw(SQL_HOY)]);
  const pantallas = {};
  for (const r of rows) {
    const p = pantallas[r.g] || (pantallas[r.g] = { venta: [], filler: [] });
    p[r.tipo].push({ cliente: r.c, spots: Number(r.spots), slots: Number(r.slots) });
  }
  const data = { periodo: { fecha: hoy?.fecha || null, actualizado: hoy?.sincronizado || null }, capacidad: CAPACIDAD_SLOTS, pantallas };
  cache = { at: Date.now(), data };
  return data;
}
function _reset() { cache = null; }
module.exports = { pauta, _reset, SQL, CAPACIDAD_SLOTS, _src: src };
