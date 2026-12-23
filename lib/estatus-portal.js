'use strict';
/* Lo que el agente de VEO le reporta al portal IA VantaMedia (GET /api/agente/portal): cómo está cada pantalla de los sitios en
 * operación y el semáforo que le toca a VEO. Sólo lectura; sin clientes, importes ni personas.
 * Brillo, player y procesador: VNNOX (lib/vnnox.js). Reproducción de hoy: Navori. Sitios: predios EN_OPERACION.
 * Potencia: Vanta Eléctrico (lib/electrico.js), promedio del último intervalo de 15 min; un medidor por sitio (las dos caras
 * comparten la misma medición). consumoKw = esa potencia, o null sin lectura. */
const CAPACIDAD = 6480;
const REGLAS = {
  rojo: 'Una pantalla con el player fuera de línea, o con falla o alarma en el procesador.',
  amarillo: 'El procesador en riesgo, sin conexión o sin datos de hardware, el brillo en 0 %, sin reproducciones hoy cuando las demás sí tienen, o una pantalla sin lectura.',
  verde: 'Todas las pantallas en línea y sin alarmas.',
};
const norm = t => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const lista = xs => xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} y ${xs[xs.length - 1]}`;

function pantalla(c, t, pauta, pot) {
  const p = pauta && pauta.pantallas[c.navori], slots = p ? [...p.venta, ...p.filler].reduce((a, x) => a + Number(x.slots || 0), 0) : 0;
  const otras = !!pauta && Object.keys(pauta.pantallas).length > 0;
  const base = { id: c.id, sitio: c.site.replace(/^Av\. /, ''), cara: c.view.replace(/^Vista /, ''), brillo: t ? t.brillo : null, player: t?.player?.estado || null, procesador: t?.procesador?.estado || null,
    detalle: [t?.player?.estado === 'Fuera de línea' ? t.player.detalle : '', t?.procesador?.detalle || '', ...(t?.tarjetas?.problemas || [])].filter(Boolean).join(' · '),
    temperatura: Number(t?.temperatura?.max ?? NaN), tarjetas: t?.tarjetas ? { total: t.tarjetas.total, ok: t.tarjetas.ok, problemas: t.tarjetas.problemas } : null, consumoKw: pot ? pot.kw : null,
    potencia: pot ? { kw: pot.kw, inicio: pot.inicio, fin: pot.fin, medidor: pot.medidor, compartidaCon: pot.pantallas.filter(x => x !== c.navori) } : null,
    ocupacionHoy: otras ? Math.round(100 * slots / (pauta.capacidad || CAPACIDAD)) : null, lectura: t?.telemetria?.actualizado || null };
  if (Number.isNaN(base.temperatura)) base.temperatura = null;
  const pone = (estado, motivo) => ({ ...base, estado, motivo });
  if (!t || (!base.player && !base.procesador)) return pone('', 'sin lectura');
  if (base.player === 'Fuera de línea') return pone('rojo', 'fuera de línea');
  if (base.procesador === 'Falla' || base.procesador === 'Alarma') return pone('rojo', base.procesador === 'Falla' ? 'con falla en el procesador' : 'con alarma en el procesador');
  if (base.procesador === 'En riesgo') return pone('amarillo', 'con el procesador en riesgo');
  if (base.procesador === 'Sin conexión') return pone('amarillo', 'con el procesador sin conexión');
  if (base.procesador === 'Sin datos de hardware') return pone('amarillo', 'sin datos de hardware (no reporta tarjetas receptoras)');
  if (base.brillo === 0) return pone('amarillo', 'con el brillo en 0 %');
  if (otras && !slots) return pone('amarillo', 'sin reproducciones hoy');
  if (!base.player || !base.procesador) return pone('amarillo', 'con lectura incompleta');
  return pone('verde', 'en línea y sin alarmas');
}

// «Potencia promedio: Ruiz Cortines 22.61 kW, Abraham Lincoln 23.25 kW (de 2:30 a 2:45 p. m.; un medidor por sitio).»
function potenciaSitios(camaras, potencia) {
  const vistos = new Map();
  for (const c of camaras) { const p = potencia && potencia[c.navori]; const s = c.site.replace(/^Av\. /, ''); if (p && !vistos.has(s)) vistos.set(s, p); }
  if (!vistos.size) return 'Potencia: sin lectura de Vanta Eléctrico.';
  const h = iso => new Date(iso).toLocaleTimeString('es-MX', { hour: 'numeric', minute: '2-digit', timeZone: 'America/Monterrey' }), p0 = [...vistos.values()][0];
  return `Potencia promedio: ${lista([...vistos].map(([s, p]) => `${s} ${p.kw.toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} kW`))} (de ${h(p0.inicio)} a ${h(p0.fin)}; un medidor por sitio).`;
}

/** Reporte completo, o null si ninguna pantalla tiene lectura vigente: no se inventa un estado. */
function analizar({ camaras, telemetria, pauta, predios, potencia, ahora }) {
  const pantallas = camaras.map(c => pantalla(c, telemetria && telemetria[c.id], pauta, potencia && potencia[c.navori]));
  if (pantallas.every(p => !p.estado)) return null;
  const mal = pantallas.filter(p => p.estado === 'rojo'), revisar = pantallas.filter(p => p.estado !== 'rojo' && p.estado !== 'verde');
  const estado = mal.length ? 'rojo' : revisar.length ? 'amarillo' : 'verde', nombre = p => `${p.sitio} ${p.cara}`;
  const sitios = (predios || []).map(p => { const t = norm(`${p.alias} ${p.direccion || ''}`); return { nombre: p.alias || p.code, pantallas: camaras.filter(c => c.match && t.includes(c.match)).length }; });
  const sinMonitoreo = sitios.filter(s => !s.pantallas).map(s => s.nombre);
  const bien = pantallas.filter(p => p.estado === 'verde').length;
  const motivo = estado === 'verde' ? `${pantallas.length} de ${pantallas.length} pantallas en línea y sin alarmas.` : `${lista([...mal, ...revisar].map(p => `${nombre(p)}, ${p.motivo}`))}.`;
  const resumen = [`${bien} de ${pantallas.length} pantallas en línea y sin alarmas.`,
    ...pantallas.map(p => `${nombre(p)}: ${p.motivo}${p.brillo != null ? `, brillo ${Math.round(p.brillo)} %` : ''}${p.temperatura != null ? `, ${p.temperatura} °C máximo` : ''}${p.ocupacionHoy != null ? `, ocupación de hoy ${p.ocupacionHoy} %` : ''}.`),
    potenciaSitios(camaras, potencia),
    predios ? `${sitios.length} ${sitios.length === 1 ? 'sitio' : 'sitios'} en operación${sinMonitoreo.length ? `; sin pantalla monitoreada: ${lista(sinMonitoreo)}` : ''}.` : ''].filter(Boolean).join('\n');
  return { generado: new Date(ahora).toISOString(), reglas: REGLAS, consumo: 'Potencia promedio (kW) del último intervalo de 15 min de Vanta Eléctrico (Eyedro). Un medidor por sitio: las dos caras de un sitio comparten la misma medición.',
    unidades: [{ id: 'veo', estado, motivo, resumen, sitiosEnOperacion: predios ? { total: sitios.length, sinMonitoreo } : null, pantallas }] };
}
module.exports = { analizar, REGLAS };
