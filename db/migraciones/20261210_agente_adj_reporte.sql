-- Opción por destinatario: adjuntar el "Reporte ejecutivo de sitios" (PDF, todas las fases) al correo del agente.
-- La app la crea sola en runtime (ensureAgenteTabla); este archivo es sólo el registro.
alter table veo_agente_destinatarios
  add column if not exists adj_reporte boolean not null default false;
