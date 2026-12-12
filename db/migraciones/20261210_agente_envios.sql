-- Candado idempotente del envío diario del agente.
-- Una fila por día (fecha calendario de Monterrey): con dos disparadores
-- (cron de Vercel + GitHub Actions) el primero del día "gana" y el otro no duplica.
-- La app la crea sola en runtime (ensureAgenteTabla); este archivo es sólo el registro.
-- Una fila con resend_id vacío = envío en curso; enviado_at guarda cuándo se tomó el candado. Si pasan más de
-- 3 min sin resend_id, el intento murió (Vercel corta a los 60 s) y el siguiente disparador lo retoma.
-- Al terminar bien, resend_id siempre queda con valor y enviado_at con la hora del envío.
create table if not exists veo_agente_envios (
  fecha       date primary key,
  para        int,
  resend_id   text,
  enviado_at  timestamptz not null default now()
);
