-- Administradores del agente: reciben el aviso cuando el correo diario se retiene porque el agente no pudo
-- confirmar que leyó bien los datos (lectura de hoy vacía, cierre de ayer incompleto, errores de lectura…).
-- La app lo aplica sola en runtime (ensureAgenteTabla); este archivo es sólo el registro.
alter table veo_agente_destinatarios add column if not exists aviso_admin boolean not null default false;
-- Semilla única: el administrador de VEO, si está dado de alta y nadie más está marcado.
update veo_agente_destinatarios set aviso_admin = true
 where lower(email) = 'oscar_eguia@vantamedia.mx'
   and not exists (select 1 from veo_agente_destinatarios where aviso_admin);
