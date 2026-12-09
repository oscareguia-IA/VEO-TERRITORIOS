/* VEO Territorios · Agente de monitoreo: resumen diario por correo.
 *
 * Una tarea programada de Vercel (vercel.json → crons) llama GET /api/agente/diario todos los días a las 8:00
 * (hora de Monterrey) con «Authorization: Bearer CRON_SECRET». El agente lee la base de datos, revisa las cámaras
 * y manda un correo con Resend a la lista de destinatarios. Sólo lee: nunca modifica datos.
 *
 * Qué vigila:
 *   · Pantallas (Navori, día de ayer): ocupación VENTA + FILLER contra 6,480 slots, pantallas sin datos, caída de
 *     reproducciones contra el promedio de los 7 días previos, sincronización atrasada o con fallas, y datos
 *     imposibles (más de 24 h reproducidas en un día).
 *   · Cámaras: que Hik-Connect entregue la liga en vivo de cada una.
 *   · CRM: predios activos por fase, movimientos de las últimas 24 h, solicitudes de avance pendientes, predios
 *     sin movimiento.
 *   · Predios y documentos: expediente de cierre incompleto, permiso municipal rechazado, predios sin broker.
 *
 * Variables (sólo en Vercel): RESEND_API_KEY, VEO_AGENTE_PARA (correos separados por coma), CRON_SECRET,
 * VEO_AGENTE_DE (opcional; remitente con dominio validado en Resend).
 */
'use strict';
const pgrest = require('./pgrest.js');
const hik = require('./hikconnect.js');
const { CAPACIDAD_SLOTS } = require('./navori.js');

const src = { db: pgrest, hik, fetch: (...a) => fetch(...a), now: () => new Date() }; // las pruebas lo sustituyen
const TZ = 'America/Monterrey';
const APP_URL = 'https://veocrm.vercel.app';
const REMITENTE_PRUEBA = 'VEO Territorios <onboarding@resend.dev>';
const PHASE_LABEL = { BUSQUEDA_FACTIBILIDAD: 'Búsqueda / Factibilidad', PRIMER_CONTACTO: 'Primer contacto', SEGUIMIENTO: 'Seguimiento', CIERRE: 'Cierre', EN_OPERACION: 'En operación' };
const PHASES = Object.keys(PHASE_LABEL);
const PERMISO = { no_iniciado: 'no iniciado', en_tramite: 'en trámite', autorizado: 'autorizado', rechazado: 'rechazado' };
const EXPEDIENTE = [['contrato', 'Contrato'], ['memoria_calculo', 'Memoria de cálculo'], ['factibilidad_electrica', 'Factibilidad eléctrica'], ['programa_obra', 'Programa de obra']];
// Umbrales
const DIAS_SIN_MOVIMIENTO = 14;
const HORAS_SOLICITUD = 48;
const HORAS_SYNC = 30;
const CAIDA_REPRODUCCION = 0.6; // ayer < 60 % del promedio de los 7 días previos

// ── Consultas fijas (sin texto del usuario) ──
const SQL_PANTALLAS = `
with ref as (select ((now() at time zone '${TZ}')::date - 1) as ayer),
uno as (
  select a.report_date as d, a.group_name as g, a.content_name as n,
         lower(coalesce(nullif(max(a.media_tags),''), nullif(max(a.tags),''), '')) as t,
         max(a.impressions) as i,
         greatest(1, round(coalesce(max(a.duration_ms),10000) / 10000.0))::int as s,
         coalesce(max(a.duration_ms),10000) as ms
    from navori_analytics a, ref
   where a.report_date between ref.ayer - 7 and ref.ayer
     and lower(trim(coalesce(a.content_name,''))) <> 'default media'
   group by 1,2,3)
select d::text as fecha, g as pantalla,
       coalesce(sum(i*s) filter (where t like '%venta%'),0)::bigint as venta,
       coalesce(sum(i*s) filter (where t like '%filler%' and t not like '%venta%'),0)::bigint as filler,
       coalesce(sum(i),0)::bigint as spots,
       round(sum(i::numeric*ms)/3600000, 1)::float as horas
  from uno group by 1,2 order by 1,2`;
const SQL_AYER = `select ((now() at time zone '${TZ}')::date - 1)::text as ayer`;
const SQL_SYNC = `
select max(finished_at) filter (where status='SUCCESS') as ultimo_ok,
       count(*) filter (where status<>'SUCCESS' and started_at > now() - interval '24 hours')::int as fallas,
       max(left(error_message,200)) filter (where status<>'SUCCESS' and started_at > now() - interval '24 hours') as error
  from navori_sync_log`;
const SQL_PREDIOS = `
select p.id, p.code, p.alias, p.phase, p.permiso_status, p.clausula_condicional, p.broker_id, u.display_name as broker,
       greatest(p.updated_at, (select max(a.created_at) from veo_activity a where a.predio_id = p.id)) as ultimo_movimiento,
       array(select distinct d.doc_type from veo_documents d where d.predio_id = p.id) as docs
  from veo_predios p left join veo_users u on u.id = p.broker_id
 where p.active
 order by p.code`;
const SQL_ACTIVIDAD = `
select a.kind, a.detail, a.user_name, a.created_at, p.code, p.alias
  from veo_activity a left join veo_predios p on p.id = a.predio_id
 where a.created_at > now() - interval '24 hours' and a.kind <> 'credenciales'
 order by a.created_at desc`;
const SQL_SOLICITUDES = `
select code, alias, from_phase, to_phase, requester_name, created_at
  from veo_requests where status = 'pendiente' order by created_at`;

// ── Recolección ──
async function seguro(etiqueta, fn, errores) {
  try { return await fn(); } catch (e) { console.error('VEO_AGENTE', etiqueta, String(e && e.message || e).slice(0, 160)); errores.push(etiqueta); return null; }
}
async function recolectar() {
  const db = src.db, errores = [];
  const [ayer, pantallas, sync, predios, actividad, solicitudes, camaras] = await Promise.all([
    seguro('fecha', async () => (await db.raw(SQL_AYER))[0].ayer, errores),
    seguro('Navori (reproducción)', () => db.raw(SQL_PANTALLAS), errores),
    seguro('Navori (sincronización)', async () => (await db.raw(SQL_SYNC))[0] || null, errores),
    seguro('predios', () => db.raw(SQL_PREDIOS), errores),
    seguro('actividad', () => db.raw(SQL_ACTIVIDAD), errores),
    seguro('solicitudes', () => db.raw(SQL_SOLICITUDES), errores),
    seguro('cámaras', revisarCamaras, errores),
  ]);
  return { ayer, pantallas, sync, predios, actividad, solicitudes, camaras, errores, generado: src.now().toISOString() };
}
async function revisarCamaras() {
  if (!src.hik.configured()) return null;
  const lista = src.hik.cameraList();
  const r = await Promise.all(lista.map(c => src.hik.getCameraStream(c.id, 'sub')));
  return lista.map((c, i) => ({ id: c.id, nombre: `${c.site} · ${c.view}`, pantalla: c.navori, ok: r[i]?.source === 'live' }));
}

// ── Análisis ──
const horasDesde = (iso, now) => (now - new Date(iso)) / 3600000;
function analizar(d) {
  const now = new Date(d.generado), alertas = [];
  const alerta = (nivel, area, texto) => alertas.push({ nivel, area, texto });

  // Pantallas (Navori)
  const pantallas = [];
  if (d.pantallas) {
    const nombres = [...new Set([...(d.camaras || []).map(c => c.pantalla), ...d.pantallas.map(r => r.pantalla)])].filter(Boolean).sort();
    const imposibles = [];
    for (const g of nombres) {
      const filas = d.pantallas.filter(r => r.pantalla === g);
      const hoy = filas.find(r => r.fecha === d.ayer);
      const previos = filas.filter(r => r.fecha !== d.ayer);
      const prom = previos.length ? previos.reduce((s, r) => s + Number(r.spots), 0) / previos.length : null;
      if (!hoy) { pantallas.push({ pantalla: g, sinDatos: true }); alerta('alta', 'Pantallas', `${g}: Navori no tiene reproducciones de ayer. Puede estar apagada o sin sincronizar.`); continue; }
      const venta = Number(hoy.venta), filler = Number(hoy.filler), pct = Math.round(100 * (venta + filler) / CAPACIDAD_SLOTS);
      const confiable = Number(hoy.horas) <= 24;
      const caida = prom && Number(hoy.spots) < CAIDA_REPRODUCCION * prom;
      pantallas.push({ pantalla: g, venta, filler, pct, horas: Number(hoy.horas), spots: Number(hoy.spots), promedio: prom && Math.round(prom), confiable, caida });
      if (!confiable) imposibles.push(`${g} (${hoy.horas} h)`);
      else if (pct > 100) alerta('media', 'Pantallas', `${g}: programación al ${pct} % de su capacidad (${fmt(venta + filler)} de ${fmt(CAPACIDAD_SLOTS)} slots).`);
      if (caida) alerta('alta', 'Pantallas', `${g}: ayer reprodujo ${fmt(hoy.spots)} spots, muy por debajo de su promedio (${fmt(Math.round(prom))}). Puede haber estado apagada parte del día.`);
    }
    if (imposibles.length) alerta('media', 'Pantallas', `Navori reporta más de 24 horas reproducidas en un día: ${imposibles.join(', ')}. El conteo de la sincronización está duplicado y la ocupación no es confiable.`);
  }
  if (d.sync) {
    if (!d.sync.ultimo_ok || horasDesde(d.sync.ultimo_ok, now) > HORAS_SYNC) alerta('alta', 'Pantallas', `La sincronización de Navori no ha terminado bien desde ${d.sync.ultimo_ok ? fecha(d.sync.ultimo_ok) : 'nunca'}`);
    if (d.sync.fallas > 0) alerta('media', 'Pantallas', `La sincronización de Navori falló ${d.sync.fallas} ${d.sync.fallas === 1 ? 'vez' : 'veces'} en las últimas 24 h${d.sync.error ? `: ${d.sync.error}` : ''}.`);
  }
  for (const c of d.camaras || []) if (!c.ok) alerta('alta', 'Cámaras', `${c.nombre}: Hik-Connect no entregó la señal en vivo.`);

  // CRM
  const predios = d.predios || [];
  const porFase = PHASES.map(f => ({ fase: f, etiqueta: PHASE_LABEL[f], n: predios.filter(p => p.phase === f).length }));
  const solicitudes = (d.solicitudes || []).map(s => ({ ...s, horas: Math.round(horasDesde(s.created_at, now)) }));
  for (const s of solicitudes) if (s.horas > HORAS_SOLICITUD) alerta('media', 'CRM', `${s.code || ''} ${s.alias || ''}: solicitud de ${s.requester_name || 'un broker'} para pasar a ${PHASE_LABEL[s.to_phase] || s.to_phase} lleva ${Math.round(s.horas / 24)} días sin respuesta.`);
  const estancados = predios.filter(p => p.phase !== 'EN_OPERACION' && p.ultimo_movimiento && horasDesde(p.ultimo_movimiento, now) > DIAS_SIN_MOVIMIENTO * 24)
    .map(p => ({ ...p, dias: Math.floor(horasDesde(p.ultimo_movimiento, now) / 24) })).sort((a, b) => b.dias - a.dias);
  if (estancados.length) alerta('media', 'CRM', `${estancados.length} ${estancados.length === 1 ? 'predio lleva' : 'predios llevan'} más de ${DIAS_SIN_MOVIMIENTO} días sin movimiento.`);

  // Predios y documentos
  const expedientes = [];
  for (const p of predios) {
    const docs = new Set(p.docs || []);
    if (['CIERRE', 'EN_OPERACION'].includes(p.phase)) {
      const faltan = EXPEDIENTE.filter(([k]) => !docs.has(k)).map(([, l]) => l);
      if (p.permiso_status !== 'autorizado') faltan.push(`Permiso municipal (${PERMISO[p.permiso_status] || p.permiso_status || 'sin dato'})`);
      if (!p.clausula_condicional) faltan.push('Cláusula suspensiva');
      if (faltan.length) {
        expedientes.push({ code: p.code, alias: p.alias, fase: PHASE_LABEL[p.phase], faltan });
        if (p.phase === 'EN_OPERACION') alerta('alta', 'Predios', `${p.code} ${p.alias || ''} está EN OPERACIÓN con el expediente incompleto: falta ${faltan.join(', ')}.`);
      }
    }
    if (p.permiso_status === 'rechazado') alerta('alta', 'Predios', `${p.code} ${p.alias || ''}: el permiso municipal fue rechazado.`);
    if (!p.broker_id) alerta('media', 'Predios', `${p.code} ${p.alias || ''} no tiene broker asignado.`);
  }

  for (const e of d.errores || []) alerta('alta', 'Agente', `No se pudo revisar: ${e}.`);
  alertas.sort((a, b) => (a.nivel === b.nivel ? 0 : a.nivel === 'alta' ? -1 : 1));
  return { ayer: d.ayer, generado: d.generado, alertas, pantallas, camaras: d.camaras, sync: d.sync, porFase, total: predios.length, actividad: d.actividad || [], solicitudes, estancados, expedientes };
}

// ── Formato ──
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = n => Number(n || 0).toLocaleString('es-MX');
const fecha = iso => new Intl.DateTimeFormat('es-MX', { timeZone: TZ, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(iso));
const diaLargo = ymd => ymd ? new Intl.DateTimeFormat('es-MX', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long' }).format(new Date(ymd + 'T12:00:00Z')) : 'ayer';
const KIND = { alta: 'Alta', fase: 'Fase', solicitud: 'Solicitud', documento: 'Documento', edicion: 'Edición', comentario: 'Comentario', archivo: 'Archivo', desbloqueo: 'Desbloqueo', eliminacion_permanente: 'Eliminación' };

function asunto(r) {
  const altas = r.alertas.filter(a => a.nivel === 'alta').length, n = r.alertas.length;
  const hoy = new Intl.DateTimeFormat('es-MX', { timeZone: TZ, day: 'numeric', month: 'short' }).format(new Date(r.generado));
  return `VEO Territorios · Resumen del ${hoy} · ${n ? `${n} ${n === 1 ? 'alerta' : 'alertas'}${altas ? ` (${altas} ${altas === 1 ? 'urgente' : 'urgentes'})` : ''}` : 'sin alertas'}`;
}

const C = { tinta: '#1f2328', gris: '#59636e', linea: '#d1d9e0', fondo: '#f6f8fa', rojo: '#b42318', ambar: '#9a6700', verde: '#1a7f37' };
const th = t => `<th align="left" style="padding:6px 8px;border-bottom:1px solid ${C.linea};font-size:12px;color:${C.gris};font-weight:600">${t}</th>`;
const td = (t, x = '') => `<td style="padding:6px 8px;border-bottom:1px solid ${C.linea};font-size:13px;${x}">${t}</td>`;
const tabla = (cab, filas) => `<table cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;margin:4px 0 8px">${'<tr>' + cab.map(th).join('') + '</tr>'}${filas.join('')}</table>`;
const h2 = t => `<h2 style="font-size:16px;margin:24px 0 6px;color:${C.tinta}">${t}</h2>`;
const nota = t => `<p style="font-size:13px;color:${C.gris};margin:4px 0 8px">${t}</p>`;

function html(r) {
  const out = [];
  out.push(`<div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;color:${C.tinta};max-width:680px;margin:0 auto;padding:16px">`);
  out.push(`<h1 style="font-size:20px;margin:0 0 4px">Resumen diario · VEO Territorios</h1>`);
  out.push(nota(`Pantallas: ${esc(diaLargo(r.ayer))}. CRM: últimas 24 horas. Generado el ${esc(fecha(r.generado))}`));

  // Alertas
  out.push(h2(r.alertas.length ? `Alertas (${r.alertas.length})` : 'Alertas'));
  if (!r.alertas.length) out.push(`<p style="font-size:13px;color:${C.verde};margin:4px 0">Todo en orden: no hay alertas.</p>`);
  else out.push(tabla(['', 'Área', 'Detalle'], r.alertas.map(a => `<tr>${td(a.nivel === 'alta' ? '●' : '○', `color:${a.nivel === 'alta' ? C.rojo : C.ambar};width:14px`)}${td(esc(a.area), `color:${C.gris};white-space:nowrap`)}${td(esc(a.texto))}</tr>`)));
  if (r.alertas.length) out.push(nota(`<span style="color:${C.rojo}">●</span> urgente &nbsp; <span style="color:${C.ambar}">○</span> revisar`));

  // Pantallas
  out.push(h2('Pantallas y cámaras'));
  if (r.pantallas.length) {
    const cam = Object.fromEntries((r.camaras || []).map(c => [c.pantalla, c]));
    out.push(tabla(['Pantalla', 'Venta', 'Filler', 'Ocupación', 'Cámara'], r.pantallas.map(p => {
      const c = cam[p.pantalla], camTxt = !c ? '—' : c.ok ? `<span style="color:${C.verde}">En línea</span>` : `<span style="color:${C.rojo}">Sin señal</span>`;
      if (p.sinDatos) return `<tr>${td(esc(p.pantalla))}${td('Sin datos', `color:${C.rojo}`)}${td('')}${td('')}${td(camTxt)}</tr>`;
      const pctTxt = p.confiable ? `${p.pct} %` : `<span style="color:${C.ambar}">${p.pct} % *</span>`;
      return `<tr>${td(esc(p.pantalla))}${td(fmt(p.venta) + ' slots')}${td(fmt(p.filler) + ' slots')}${td(pctTxt, p.confiable && p.pct > 100 ? `color:${C.ambar}` : '')}${td(camTxt)}</tr>`;
    })));
    if (r.pantallas.some(p => !p.sinDatos && !p.confiable)) out.push(nota('* Dato no confiable: Navori reporta más de 24 horas reproducidas en un día.'));
    out.push(nota(`Capacidad: ${fmt(CAPACIDAD_SLOTS)} slots de 10 s por pantalla al día.${r.sync?.ultimo_ok ? ` Última sincronización de Navori: ${esc(fecha(r.sync.ultimo_ok))}` : ''}`));
  } else out.push(nota('No hay datos de Navori.'));

  // CRM
  out.push(h2('CRM'));
  out.push(tabla(r.porFase.map(f => esc(f.etiqueta)).concat('Total'), [`<tr>${r.porFase.map(f => td(fmt(f.n), 'font-size:15px;font-weight:600')).join('')}${td(fmt(r.total), 'font-size:15px;font-weight:600')}</tr>`]));
  if (r.actividad.length) {
    out.push(`<p style="font-size:13px;margin:12px 0 4px;font-weight:600">Movimientos de las últimas 24 horas (${r.actividad.length})</p>`);
    out.push(tabla(['Hora', 'Predio', 'Qué pasó', 'Quién'], r.actividad.slice(0, 25).map(a => `<tr>${td(esc(fecha(a.created_at)), 'white-space:nowrap')}${td(esc([a.code, a.alias].filter(Boolean).join(' · ') || '—'))}${td(esc(a.detail || KIND[a.kind] || a.kind))}${td(esc(a.user_name || ''))}</tr>`)));
    if (r.actividad.length > 25) out.push(nota(`Y ${r.actividad.length - 25} movimientos más en la app.`));
  } else out.push(nota('Sin movimientos en las últimas 24 horas.'));
  if (r.solicitudes.length) {
    out.push(`<p style="font-size:13px;margin:12px 0 4px;font-weight:600">Solicitudes de avance pendientes (${r.solicitudes.length})</p>`);
    out.push(tabla(['Predio', 'Pasar a', 'Pidió', 'Espera'], r.solicitudes.map(s => `<tr>${td(esc([s.code, s.alias].filter(Boolean).join(' · ')))}${td(esc(PHASE_LABEL[s.to_phase] || s.to_phase))}${td(esc(s.requester_name || ''))}${td(s.horas < 24 ? `${s.horas} h` : `${Math.round(s.horas / 24)} días`)}</tr>`)));
  }
  if (r.estancados.length) {
    out.push(`<p style="font-size:13px;margin:12px 0 4px;font-weight:600">Sin movimiento en más de ${DIAS_SIN_MOVIMIENTO} días (${r.estancados.length})</p>`);
    out.push(tabla(['Predio', 'Fase', 'Broker', 'Días'], r.estancados.map(p => `<tr>${td(esc([p.code, p.alias].filter(Boolean).join(' · ')))}${td(esc(PHASE_LABEL[p.phase]))}${td(esc(p.broker || 'Sin broker'))}${td(fmt(p.dias))}</tr>`)));
  }

  // Predios y documentos
  out.push(h2('Predios y documentos'));
  if (r.expedientes.length) {
    out.push(nota('Expedientes de cierre y operación con pendientes:'));
    out.push(tabla(['Predio', 'Fase', 'Falta'], r.expedientes.map(e => `<tr>${td(esc([e.code, e.alias].filter(Boolean).join(' · ')))}${td(esc(e.fase))}${td(esc(e.faltan.join(', ')))}</tr>`)));
  } else out.push(nota('Los expedientes de cierre y operación están completos.'));

  out.push(`<p style="margin:24px 0 0"><a href="${APP_URL}" style="background:${C.tinta};color:#fff;text-decoration:none;padding:8px 14px;border-radius:6px;font-size:13px">Abrir VEO Territorios</a></p>`);
  out.push(`<p style="font-size:11px;color:${C.gris};margin:24px 0 0">Correo automático del agente de monitoreo de VEO Territorios. Se manda todos los días a las 8:00.</p></div>`);
  return `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(asunto(r))}</title></head><body style="margin:0;background:#fff">${out.join('')}</body></html>`;
}

function texto(r) {
  const l = [`Resumen diario · VEO Territorios (${diaLargo(r.ayer)})`, ''];
  l.push(r.alertas.length ? `ALERTAS (${r.alertas.length})` : 'Sin alertas.');
  for (const a of r.alertas) l.push(`${a.nivel === 'alta' ? '[URGENTE]' : '[Revisar]'} ${a.area}: ${a.texto}`);
  l.push('', 'PANTALLAS');
  for (const p of r.pantallas) l.push(p.sinDatos ? `${p.pantalla}: sin datos` : `${p.pantalla}: venta ${fmt(p.venta)} · filler ${fmt(p.filler)} slots · ${p.pct} %${p.confiable ? '' : ' (no confiable)'}`);
  l.push('', 'CRM: ' + r.porFase.map(f => `${f.etiqueta} ${f.n}`).join(' · ') + ` · Total ${r.total}`);
  l.push(`Movimientos 24 h: ${r.actividad.length} · Solicitudes pendientes: ${r.solicitudes.length} · Sin movimiento: ${r.estancados.length}`);
  l.push('', APP_URL);
  return l.join('\n');
}

// ── Envío ──
const destinatarios = () => String(process.env.VEO_AGENTE_PARA || '').split(/[,;\s]+/).map(s => s.trim()).filter(s => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s));
const configured = () => !!(String(process.env.RESEND_API_KEY || '').trim() && destinatarios().length);
async function enviar(r) {
  const para = destinatarios();
  if (!configured()) throw Object.assign(new Error('Agente sin configurar: faltan RESEND_API_KEY o VEO_AGENTE_PARA.'), { status: 503 });
  const resp = await src.fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${String(process.env.RESEND_API_KEY).trim()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: String(process.env.VEO_AGENTE_DE || '').trim() || REMITENTE_PRUEBA, to: para, subject: asunto(r), html: html(r), text: texto(r) }),
    signal: AbortSignal.timeout(15000),
  });
  const body = await resp.json().catch(() => ({}));
  if (!resp.ok) { console.error('VEO_AGENTE resend', resp.status, String(body?.message || '').slice(0, 200)); throw Object.assign(new Error('Resend rechazó el correo: ' + String(body?.message || resp.status).slice(0, 200)), { status: 502 }); }
  return { id: body.id, para: para.length };
}

async function reporte() { return analizar(await recolectar()); }
async function diario() {
  const r = await reporte();
  const envio = await enviar(r);
  return { ok: true, alertas: r.alertas.length, enviado: envio };
}
module.exports = { diario, reporte, analizar, html, texto, asunto, configured, destinatarios, _src: src };
