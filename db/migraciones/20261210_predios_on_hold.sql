-- On Hold en predios: pausa temporal con motivo obligatorio.
-- El broker puede poner On Hold sus propios predios; supervisión, cualquiera.
-- Sólo un administrador (admin / dg) puede quitarlo. Se agrega de forma idempotente
-- desde api/main.js:ensurePrediosExtra(); esta migración deja registro del cambio.
alter table veo_predios
  add column if not exists on_hold boolean not null default false,
  add column if not exists on_hold_reason text,
  add column if not exists on_hold_by bigint,
  add column if not exists on_hold_at timestamptz;
