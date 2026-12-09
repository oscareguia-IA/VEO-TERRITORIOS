-- Corte diario de Navori a las 23:59 (hora de Monterrey) · 2026-12-08.
-- El resumen diario del agente (lib/agente.js) debe mostrar lo que la app mostraba a las 23:59 del día anterior.
-- La sincronización de Navori vuelve a bajar cada día la noche siguiente y le suma las reproducciones del día nuevo
-- (los días cerrados quedan al doble), así que no se puede leer después: se guarda una foto a las 23:59.
--
-- veo_navori_cierre: una fila por día y pantalla con las horas reproducidas, la hora de la última sincronización y los
-- clientes de VENTA y FILLER (spots y slots), con el mismo cálculo que lib/navori.js.
-- pg_cron corre veo_navori_cierre_capturar() al minuto 59 de cada hora y sólo captura cuando en Monterrey son las 23 h
-- (así no depende de la zona horaria de pg_cron). Capturar a mano: select veo_navori_cierre_capturar(current_date, true);
-- Reversible: select cron.unschedule('veo-corte-navori'); drop function veo_navori_cierre_capturar; drop table veo_navori_cierre;
create table if not exists veo_navori_cierre(
  fecha date not null,
  pantalla text not null,
  horas numeric(6,1) not null,
  sincronizado timestamptz,
  clientes jsonb not null default '[]'::jsonb,
  capturado_at timestamptz not null default now(),
  primary key (fecha, pantalla));

create or replace function veo_navori_cierre_capturar(p_fecha date default null, p_forzar boolean default false)
returns integer language plpgsql set search_path = public as $$
declare v_local timestamp := now() at time zone 'America/Monterrey'; v_fecha date := coalesce(p_fecha, v_local::date); v_n integer;
begin
  if not p_forzar and extract(hour from v_local) <> 23 then return 0; end if;
  with uno as (
    -- una fila por creativo y pantalla; se ignora «Default media»
    select a.group_name as g, a.content_name as n,
           lower(coalesce(nullif(max(a.media_tags),''), nullif(max(a.tags),''), '')) as t,
           coalesce(nullif(trim(max(a.customer_name)),''), 'Sin cliente') as c,
           max(a.impressions) as i,
           greatest(1, round(coalesce(max(a.duration_ms),10000) / 10000.0))::int as s,
           coalesce(max(a.duration_ms),10000) as ms,
           max(a.synced_at) as sy
      from navori_analytics a
     where a.report_date = v_fecha
       and lower(trim(coalesce(a.content_name,''))) <> 'default media'
     group by a.group_name, a.content_name),
  pant as (select g, round(sum(i::numeric*ms)/3600000, 1) as horas, max(sy) as sy from uno group by g),
  cli as (
    select g, case when t like '%venta%' then 'venta' else 'filler' end as tipo, c,
           sum(i)::bigint as spots, sum(i*s)::bigint as slots
      from uno where t like '%venta%' or t like '%filler%'
     group by 1,2,3)
  insert into veo_navori_cierre(fecha, pantalla, horas, sincronizado, clientes, capturado_at)
  select v_fecha, p.g, p.horas, p.sy,
         coalesce((select jsonb_agg(jsonb_build_object('tipo', x.tipo, 'cliente', x.c, 'spots', x.spots, 'slots', x.slots)
                                    order by x.tipo desc, x.spots desc, x.c)
                     from cli x where x.g = p.g), '[]'::jsonb),
         now()
    from pant p
  on conflict (fecha, pantalla) do update
     set horas = excluded.horas, sincronizado = excluded.sincronizado, clientes = excluded.clientes, capturado_at = excluded.capturado_at;
  get diagnostics v_n = row_count;
  return v_n;
end $$;

select cron.schedule('veo-corte-navori', '59 * * * *', 'select public.veo_navori_cierre_capturar()');
