'use strict';
/* Lo que el agente de VEO le reporta al portal IA VantaMedia sobre la expansión: el CRM de predios (GET /api/agente/portal,
 * unidad «expansion»). Sólo lectura y sin personas, clientes, importes ni motivos escritos a mano: fases, conteos, sitios
 * (clave y alias) y qué cambió. Semáforo: rojo si el CRM lleva 5 días o más sin cambios; si no, verde. */
const DIAS_ROJO = 5, DIAS_ESTANCADO = 14, HORAS_SOLICITUD = 48, DIA = 864e5;
const FASES = [['BUSQUEDA_FACTIBILIDAD', 'Búsqueda / Factibilidad'], ['PRIMER_CONTACTO', 'Primer contacto'], ['SEGUIMIENTO', 'Seguimiento'], ['CIERRE', 'Cierre'], ['EN_OPERACION', 'En operación']];
const ETIQUETA = Object.fromEntries(FASES);
const DOCS = { contrato: 'el contrato', memoria_calculo: 'la memoria de cálculo', factibilidad_electrica: 'la factibilidad eléctrica', programa_obra: 'el programa de obra' };
// Movimientos que cuentan como cambio en el CRM (no cuentan accesos, desbloqueos ni avisos del agente).
const CAMBIOS = ['alta', 'archivo', 'cancelacion', 'comentario', 'documento', 'edicion', 'eliminacion_permanente', 'fase', 'on_hold', 'solicitud'];
const REGLAS = { rojo: `El CRM lleva ${DIAS_ROJO} días o más sin cambios.`, verde: `Hubo cambios en el CRM en los últimos ${DIAS_ROJO} días.` };

const SQL_PREDIOS = `
select p.code, p.alias, p.phase,
       coalesce((to_jsonb(p)->>'cancelled')::boolean, false) as cancelled, coalesce((to_jsonb(p)->>'on_hold')::boolean, false) as on_hold,
       greatest(p.updated_at, (select max(a.created_at) from veo_activity a where a.predio_id = p.id and a.kind = any($1))) as ultimo
  from veo_predios p where p.active`;
const SQL_ULTIMO = `select max(created_at) as ultimo from veo_activity where kind = any($1)`;
const SQL_NOTICIAS = `
select a.kind, a.detail, a.created_at, p.code, p.alias
  from veo_activity a left join veo_predios p on p.id = a.predio_id
 where a.kind = any($1) order by a.created_at desc limit 8`;
const SQL_SOLICITUDES = `select code, alias, to_phase, created_at from veo_requests where status = 'pendiente' order by created_at`;

const lista = xs => xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} y ${xs[xs.length - 1]}`;
const plural = (n, uno, varios) => `${n} ${n === 1 ? uno : varios}`;
const nombre = x => [x.code, x.alias].filter(Boolean).join(' · ') || 'un predio';
const fase = t => ETIQUETA[String(t || '').trim()] || String(t || '').trim();

// Una noticia en palabras llanas; null si el movimiento no dice nada útil.
function noticia(a) {
  const p = nombre(a), d = String(a.detail || '');
  const texto = {
    alta: () => `Nuevo predio en el CRM: ${a.code ? p : d.replace(/^Nuevo predio\s*/, '') || 'un predio'}.`,
    fase: () => { const ok = /Aprobó el avance a ([^.]+)/.exec(d), no = /Rechazó el avance a ([^.]+)/.exec(d); return ok ? `${p} avanzó a ${fase(ok[1])}.` : no ? `Se rechazó el avance de ${p} a ${fase(no[1])}.` : `${p} cambió de fase.`; },
    solicitud: () => { const m = /Solicitó avance a (.+)$/.exec(d); return `Se pidió pasar ${p} a ${m ? fase(m[1]) : 'la fase siguiente'}.`; },
    cancelacion: () => /^Reactiv/i.test(d) ? `Se reactivó ${p}.` : `Se canceló ${p}.`,
    on_hold: () => /^Quit/i.test(d) ? `${p} salió de pausa.` : `${p} quedó en pausa.`,
    archivo: () => /Restaur/i.test(d) ? `Se restauró ${p}.` : `Se archivó ${p}.`,
    eliminacion_permanente: () => `Se eliminó el expediente ${d.replace(/^.*expediente\s*/i, '') || ''}`.trim() + '.',
    documento: () => { const m = /^Adjuntó (.+)$/.exec(d); return m ? `Se adjuntó ${DOCS[m[1]] || m[1].replace(/_/g, ' ')} de ${p}.` : `Se quitó un documento de ${p}.`; },
    comentario: () => `Nuevo comentario en ${p}.`,
    edicion: () => `Se actualizó el expediente de ${p}.`,
  }[a.kind];
  return texto ? { fecha: new Date(a.created_at).toISOString(), texto: texto() } : null;
}
const haceDias = (fecha, ahora) => Math.floor((ahora - new Date(fecha).getTime()) / DIA);
const cuando = d => d === 0 ? 'hoy' : d === 1 ? 'ayer' : `hace ${d} días`;

/** Reporte de la expansión, o null si no se pudo leer el CRM: no se inventa un estado. */
function analizar({ predios, ultimo, noticias, solicitudes, ahora }) {
  if (!Array.isArray(predios)) return null;
  const vivos = predios.filter(p => !p.cancelled);
  const fases = FASES.map(([id, etiqueta]) => {
    const suyos = vivos.filter(p => p.phase === id), mov = suyos.map(p => p.ultimo).filter(Boolean).sort().pop();
    // Un sitio que ya opera no tiene por qué moverse en el CRM: no cuenta como estancado.
    const estancados = id === 'EN_OPERACION' ? 0 : suyos.filter(p => !p.on_hold && p.ultimo && haceDias(p.ultimo, ahora) > DIAS_ESTANCADO).length;
    return { id, etiqueta, predios: suyos.length, enPausa: suyos.filter(p => p.on_hold).length, estancados,
      solicitudes: (solicitudes || []).filter(s => s.to_phase === id).length, ultimoMovimiento: mov ? new Date(mov).toISOString() : null };
  });
  const dias = ultimo ? haceDias(ultimo, ahora) : null, estado = dias == null || dias >= DIAS_ROJO ? 'rojo' : 'verde';
  const pipeline = vivos.filter(p => p.phase !== 'EN_OPERACION').length, operacion = vivos.length - pipeline;
  const tardadas = (solicitudes || []).filter(s => ahora - new Date(s.created_at).getTime() > HORAS_SOLICITUD * 36e5);
  const motivo = dias == null ? 'El CRM no tiene movimientos registrados.' : estado === 'rojo' ? `Sin cambios en el CRM desde hace ${dias} días.` : `Último cambio en el CRM ${cuando(dias)}.`;
  const nuevas = (noticias || []).map(noticia).filter(Boolean).slice(0, 5);
  const resumen = [`${plural(pipeline, 'predio', 'predios')} en el pipeline y ${operacion} en operación. ${motivo}`,
    'Por fase: ' + fases.map(f => `${f.etiqueta} ${f.predios}${f.enPausa ? ` (${f.enPausa} en pausa)` : ''}`).join(' · ') + '.',
    (solicitudes || []).length ? `${plural(solicitudes.length, 'solicitud de avance espera', 'solicitudes de avance esperan')} aprobación${tardadas.length ? `; ${tardadas.length} con más de ${HORAS_SOLICITUD} horas` : ''}.` : '',
    fases.some(f => f.estancados) ? `Sin movimiento en más de ${DIAS_ESTANCADO} días: ${lista(fases.filter(f => f.estancados).map(f => `${f.estancados} en ${f.etiqueta}`))}.` : '',
    nuevas.length ? 'Últimas noticias:\n' + nuevas.map(n => `- ${new Date(n.fecha).toLocaleDateString('en-CA', { timeZone: 'America/Monterrey' })}: ${n.texto}`).join('\n') : ''].filter(Boolean).join('\n');
  return { id: 'expansion', estado, motivo, resumen, reglas: REGLAS, diasSinCambios: dias, ultimoCambio: ultimo ? new Date(ultimo).toISOString() : null,
    pipeline, operacion, fases, noticias: nuevas };
}
async function leer(db, ahora) {
  const [predios, [u], noticias, solicitudes] = await Promise.all([db.raw(SQL_PREDIOS, [CAMBIOS]), db.raw(SQL_ULTIMO, [CAMBIOS]), db.raw(SQL_NOTICIAS, [CAMBIOS]), db.raw(SQL_SOLICITUDES)]);
  return analizar({ predios, ultimo: u && u.ultimo, noticias, solicitudes, ahora });
}
module.exports = { analizar, leer, noticia, REGLAS, DIAS_ROJO };
