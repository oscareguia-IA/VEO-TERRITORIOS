'use strict';
/* Potencia promedio real de cada pantalla desde Vanta Eléctrico (https://vanta-electrico.vercel.app, medidores Eyedro).
 *
 * Eyedro entrega la energía por intervalos de 15 min; la potencia promedio de un intervalo es Wh × 0.004 kW. «En el momento»
 * = el último intervalo completo que ya llegó (Eyedro lo entrega unos minutos después de cerrarlo).
 * Cada medidor es de un sitio, no de una cara: las dos vistas de Av. Ruiz Cortines comparten el medidor B14-106D7 y las dos
 * de Av. Abraham Lincoln el B14-10B53, así que ambas vistas muestran la misma medición. Vanta Eléctrico guarda en cada sitio
 * sus pantallas con los códigos de Navori (RC_ORI, RC_PON, LIN_ORI, LIN_PON), los mismos que `navori` de lib/hikconnect.js.
 *
 * Sólo lectura de GET /api/datos (público, sin llaves). Resultado guardado 55 s por instancia (tras un fallo, 2 min sin
 * reintentar); una medición de más de 2 h ya no se muestra. Variable opcional: VANTA_ELECTRICO_URL.
 */
const KW_POR_WH = 0.004, PASO_S = 900, TIMEOUT_MS = 8000, CACHE_MS = 55000, FALLO_MS = 2 * 60000, VIGENCIA_MS = 2 * 3600000;
const deps = { fetch: (...a) => fetch(...a), now: () => Date.now() };
const base = () => (String(process.env.VANTA_ELECTRICO_URL || '').trim() || 'https://vanta-electrico.vercel.app').replace(/\/+$/, '');

// Respuesta del tablero → { [códigoNavori]: { kw, inicio, fin, medidor, pantallas, fuente } }
function armar(datos) {
  const out = {};
  for (const s of (datos && datos.sitios) || []) {
    const r = s.resumen || {}, wh = Number(r.ultWh), t = Number(r.ultT);
    if (r.ultWh == null || !Number.isFinite(wh) || !Number.isFinite(t)) continue;
    const lectura = { kw: Math.round(wh * KW_POR_WH * 100) / 100, inicio: new Date(t * 1000).toISOString(), fin: new Date((t + PASO_S) * 1000).toISOString(),
      medidor: String(s.sn || s.serial || ''), sitio: String(s.nombre || ''), pantallas: [...(s.pantallas || [])], fuente: 'Vanta Eléctrico' };
    for (const p of s.pantallas || []) out[p] = lectura;
  }
  return out;
}

let cache = null, intento = null, falloHasta = 0;
const vigente = () => {
  if (!cache) return null;
  const t = deps.now(), datos = {};
  for (const [k, v] of Object.entries(cache.datos)) if (t - Date.parse(v.fin) < VIGENCIA_MS) datos[k] = v;
  return datos;
};
/** Potencia por código de Navori, o null si no hay lectura. Nunca lanza error. */
async function potencia() {
  const t = deps.now();
  if (cache && t - cache.at < CACHE_MS) return vigente();
  if (t < falloHasta) return vigente();
  if (!intento) intento = (async () => {
    try {
      // Ventana de 2 h hasta el intervalo en curso: basta para el último intervalo y la consulta es ligera.
      const ahora = Math.floor(deps.now() / 1000), url = `${base()}/api/datos?desde=${ahora - 7200}&hasta=${ahora + PASO_S}`;
      const r = await deps.fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
      const body = await r.json().catch(() => undefined);
      if (!r.ok || !body || !Array.isArray(body.sitios)) throw new Error(`HTTP ${r.status}${body && body.error ? ' ' + String(body.error).slice(0, 80) : ''}`);
      cache = { at: deps.now(), datos: armar(body) };
    } catch (e) {
      falloHasta = deps.now() + FALLO_MS;
      console.error('VEO_ELECTRICO', String(e && e.message || e).slice(0, 160));
    } finally { intento = null; }
  })();
  await intento;
  return vigente();
}

/** Pone `info.potencia` a cada cámara según su pantalla (null = sin lectura) y quita el `consumo` de prueba. */
async function conPotencia(cams, lectura) {
  const p = lectura === undefined ? await potencia() : lectura;
  return cams.map(c => { const { consumo: _, ...info } = c.info || {}; return { ...c, info: { ...info, potencia: (p && c.navori && p[c.navori]) || null } }; });
}

function _reset() { cache = null; intento = null; falloHasta = 0; }
module.exports = { potencia, conPotencia, armar, _deps: deps, _reset };
