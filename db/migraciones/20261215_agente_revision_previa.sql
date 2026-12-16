-- Revisión previa del agente (2026-12-15). La aplica sola ensureAgenteTabla (api/main.js); este archivo es el registro.
-- Desde las 6:00 el agente revisa la lectura; si a las 6:15 sigue incompleta, avisa a quienes tienen revision_previa
-- (si nadie la tiene, a los administradores: aviso_admin) para que corrijan antes del envío de las 8:00.
alter table veo_agente_destinatarios add column if not exists revision_previa boolean not null default false;
update veo_agente_destinatarios set revision_previa = true
 where lower(email) = 'oscar_eguia@vantamedia.mx'
   and not exists (select 1 from veo_agente_destinatarios where revision_previa);

-- Una fila por día: observando (aún no son las 6:15) / ok (lectura completa) / avisado (se mandó el aviso).
create table if not exists veo_agente_revisiones(
  fecha date primary key,
  estado text not null,
  resend_id text,
  primera_falla timestamptz,
  actualizado_at timestamptz not null default now());
