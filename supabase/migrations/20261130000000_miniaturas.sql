-- VEO Territorios · Miniaturas ligeras de fotos para el mapa (el original no cambia).
-- Aditiva: columna opcional; reversión = drop column (las miniaturas viven en veo-documentos/thumbs/).
alter table public.veo_documents add column if not exists thumb_path text;
