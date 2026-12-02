/* VEO Territorios · pauta de las pantallas desde Navori (tabla navori_analytics en la misma base de DigitalOcean,
 * la llena la sincronización de Navori; VEO sólo la lee).
 *   VENTA / FILLER: etiqueta del contenido (media_tags; si viene vacía, tags). Sin etiqueta (p. ej. «Default media») no cuenta.
 *   Spots: impresiones.  Slots: spots × bloques de 10 s de la duración del spot (20 s = 2 slots).
 *   Periodo: los últimos 7 días con datos (report_date) hasta el más reciente.
 *   Pantalla: group_name del player (RC_ORI, RC_PON, LIN_ORI, LIN_PON).
 */
'use strict';
const pgrest = require('./pgrest.js');
const DAYS = 7, TTL_MS = 5 * 60000;
let cache = null;
const SQL = `
with lim as (select max(report_date) as hasta from navori_analytics),
base as (
  select a.group_name as g,
         lower(coalesce(nullif(a.media_tags,''), nullif(a.tags,''), '')) as t,
         coalesce(nullif(trim(a.customer_name),''), 'Sin cliente') as c,
         a.impressions as i,
         greatest(1, round(coalesce(a.duration_ms,10000) / 10000.0))::int as s,
         a.report_date as d
    from navori_analytics a, lim
   where lim.hasta is not null and a.report_date > lim.hasta - $1::int)
select g, case when t like '%venta%' then 'venta' else 'filler' end as tipo, c,
       sum(i)::bigint as spots, sum(i*s)::bigint as slots,
       min(d)::text as desde, max(d)::text as hasta
  from base
 where t like '%venta%' or t like '%filler%'
 group by 1,2,3
 order by 1,2,4 desc, 3`;

/** { periodo:{desde,hasta,dias}, pantallas:{ RC_ORI:{ venta:[{cliente,spots,slots}], filler:[…] } } } o null. */
async function pauta() {
  if (!pgrest.enabled()) return null;
  if (cache && Date.now() - cache.at < TTL_MS) return cache.data;
  const rows = await pgrest.raw(SQL, [DAYS]);
  const pantallas = {};let desde = null, hasta = null;
  for (const r of rows) {
    const p = pantallas[r.g] || (pantallas[r.g] = { venta: [], filler: [] });
    p[r.tipo].push({ cliente: r.c, spots: Number(r.spots), slots: Number(r.slots) });
    if (!desde || r.desde < desde) desde = r.desde; if (!hasta || r.hasta > hasta) hasta = r.hasta;
  }
  const data = { periodo: { desde, hasta, dias: DAYS }, pantallas };
  cache = { at: Date.now(), data };
  return data;
}
function _reset() { cache = null; }
module.exports = { pauta, _reset, SQL };
