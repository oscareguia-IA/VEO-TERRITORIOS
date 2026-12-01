-- Guardia de conexiones (2026-12-01). El servidor de DigitalOcean admite 25 conexiones compartidas con otras bases
-- (dooh, mexart); si se agotan, nadie puede iniciar sesión (error 53300). Cada minuto, pg_cron ejecuta
-- veo_conn_guard(): cierra SÓLO conexiones inactivas de la app VEO (application_name='veo-territorios', mismo usuario):
--   · siempre, las inactivas por más de 10 minutos;
--   · si hay 15 o más conexiones de clientes en el servidor, las inactivas por más de 30 segundos.
-- Nunca toca conexiones activas ni de otras apps. Cada cierre queda en veo_conn_guard_log (se guardan 30 días).
-- Reversible: select cron.unschedule('veo-guardia-conexiones'); drop function veo_conn_guard; drop table veo_conn_guard_log;
create extension if not exists pg_cron;

create table if not exists veo_conn_guard_log(
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  total_clients integer not null,
  closed integer not null,
  reason text not null);

create or replace function veo_conn_guard(p_threshold integer default 15, p_idle_s integer default 30, p_stale_s integer default 600)
returns integer language plpgsql set search_path = public as $$
declare v_total integer; v_closed integer := 0; v_limit_s integer; v_reason text;
begin
  select count(*) into v_total from pg_stat_activity where backend_type = 'client backend';
  if v_total >= p_threshold then v_limit_s := p_idle_s; v_reason := 'cerca del límite (' || v_total || ' conexiones)';
  else v_limit_s := p_stale_s; v_reason := 'inactivas más de ' || (p_stale_s / 60) || ' min';
  end if;
  select count(*) filter (where pg_terminate_backend(pid)) into v_closed
    from pg_stat_activity
   where backend_type = 'client backend'
     and usename = current_user
     and application_name = 'veo-territorios'
     and state = 'idle'
     and pid <> pg_backend_pid()
     and state_change < now() - make_interval(secs => v_limit_s);
  if v_closed > 0 then
    insert into veo_conn_guard_log(total_clients, closed, reason) values (v_total, v_closed, v_reason);
  end if;
  delete from veo_conn_guard_log where at < now() - interval '30 days';
  return v_closed;
end $$;

select cron.schedule('veo-guardia-conexiones', '* * * * *', 'select public.veo_conn_guard()');
