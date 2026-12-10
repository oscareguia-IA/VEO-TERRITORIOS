-- Candado idempotente del envío diario del agente.
-- Una fila por día (fecha calendario de Monterrey): con dos disparadores
-- (cron de Vercel + GitHub Actions) el primero del día "gana" y el otro no duplica.
-- La app la crea sola en runtime (ensureAgenteTabla); este archivo es sólo el registro.
create table if not exists veo_agente_envios (
  fecha       date primary key,
  para        int,
  resend_id   text,
  enviado_at  timestamptz not null default now()
);
