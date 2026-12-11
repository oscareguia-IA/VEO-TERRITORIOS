-- Cancelación de predios: baja con motivo obligatorio (espejo de On Hold).
-- El broker puede cancelar sus propios predios; supervisión, cualquiera.
-- Sólo un administrador (admin / dg) puede reactivarlo. Los cancelados NO cuentan
-- en el total ni en las fases del pipeline. Se agrega de forma idempotente desde
-- api/main.js:ensurePrediosExtra(); esta migración deja registro del cambio.
alter table veo_predios
  add column if not exists cancelled boolean not null default false,
  add column if not exists cancelled_reason text,
  add column if not exists cancelled_by bigint,
  add column if not exists cancelled_at timestamptz;
