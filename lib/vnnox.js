'use strict';
/* Telemetría real de las pantallas LED desde la nube VNNOX de NovaStar (Open Platform).
 *
 * SÓLO LECTURA. Las mismas llaves pueden apagar, cambiar brillo, reiniciar o publicar en las pantallas
 * de la calle; este módulo únicamente llama a los 3 endpoints de la lista LECTURA (abajo) y cualquier
 * otra ruta se rechaza antes de salir. Nunca se llama a VNNOX desde el navegador.
 *
 * Variables (Vercel → Settings → Environment Variables; nunca en el repo, que es público):
 *   VNNOX_APP_KEY, VNNOX_APP_SECRET   obligatorias
 *   VNNOX_OPEN_BASE                   opcional, https://open-us.vnnox.com
 *
 * Firma: cada request lleva AppKey, Nonce (aleatorio), CurTime (segundos UTC) y
 * CheckSum = sha256(AppSecret + Nonce + CurTime) en hex.
 * Límite: ~1 request/s en serie, compartido con el dashboard DOOH → se piden en serie con 1.1 s de
 * separación y el resultado se guarda 55 s por instancia (tras un fallo, 2 min sin reintentar): la app y el portal IA VantaMedia
 * piden la lectura cada minuto, así que las dos muestran la misma con a lo más un minuto de diferencia (son 3 consultas por minuto).
 */
const { createHash, randomBytes } = require('node:crypto');

// Pantalla de la app (id de lib/hikconnect.js) → número de serie del player NovaStar (T60) en VNNOX.
// Sitio y cara confirmados con el dashboard DOOH (17 dic 2026), que muestra cada vista con su equipo.
const PANTALLAS = {
  'ruiz-cortines-oriente': '25C23A000004426',   // VNNOX «25C23A000004426_rc1»
  'ruiz-cortines-poniente': '26304A000005552',  // VNNOX «T60_00005552_rc_2»
  'abraham-lincoln-oriente': '26519A000006294', // VNNOX «T60_00006294_LC1»
  'abraham-lincoln-poniente': '26519A000006413', // VNNOX «T60_00006413_LC2»
};

const LECTURA = new Set(['/v2/player/list', '/v2/device-status-monitor/screen/list', '/v2/device-status-monitor/all']);
const TIMEOUT_MS = 8000, PAUSA_MS = 1100, CACHE_MS = 55000, FALLO_MS = 2 * 60000, VIGENCIA_MS = 60 * 60000;

const env = k => String(process.env[k] || '').trim();
const configured = () => !!(env('VNNOX_APP_KEY') && env('VNNOX_APP_SECRET'));
const deps = { fetch: (...a) => fetch(...a), now: () => Date.now(), dormir: ms => new Promise(r => setTimeout(r, ms)) };

async function vnnox(path, { method = 'GET', query, json } = {}) {
  if (!LECTURA.has(path)) throw new Error(`VNNOX: ruta no permitida (${path})`);
  const nonce = randomBytes(8).toString('hex'), curTime = String(Math.floor(deps.now() / 1000));
  const checkSum = createHash('sha256').update(env('VNNOX_APP_SECRET') + nonce + curTime).digest('hex');
  const qs = query ? '?' + new URLSearchParams(query) : '';
  const r = await deps.fetch(`${(env('VNNOX_OPEN_BASE') || 'https://open-us.vnnox.com').replace(/\/+$/, '')}${path}${qs}`, {
    method, headers: { AppKey: env('VNNOX_APP_KEY'), Nonce: nonce, CurTime: curTime, CheckSum: checkSum, 'Content-Type': 'application/json' },
    body: json === undefined ? undefined : JSON.stringify(json), signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = await r.json().catch(() => undefined);
  if (!r.ok) throw new Error(`VNNOX ${path}: HTTP ${r.status} ${String(body?.error?.code || '')}`.trim());
  return body;
}

const sinSufijo = sn => String(sn || '').replace(/-\d+$/, '').toUpperCase();
const SIN_HW = 'Sin datos de hardware';
const MESES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
// «2026-10-12 23:34:14» (hora local del player) → «12 oct 2026».
const fechaCorta = s => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || '')); return m && MESES[+m[2] - 1] ? `${+m[3]} ${MESES[+m[2] - 1]} ${m[1]}` : ''; };
const num = v => { const n = Number(v); return v === null || v === undefined || v === '' || !Number.isFinite(n) ? null : n; };

// Convierte las 3 respuestas de VNNOX en `info` por pantalla, con el formato que pinta la app (infoHtml)
// y el correo del agente: brillo 0-100, player {estado,detalle}, procesador {estado,detalle}.
function armar({ players, pantallas, hardware }, actualizado) {
  const p = new Map((players?.rows || []).map(x => [sinSufijo(x.sn), x]));
  const s = new Map((pantallas?.items || []).map(x => [sinSufijo(x.sn), x]));
  const h = new Map((hardware?.value || []).map(x => [sinSufijo(x.sn), x]));
  const out = {};
  for (const [id, sn] of Object.entries(PANTALLAS)) {
    const pl = p.get(sn), sc = s.get(sn), hw = h.get(sn);
    if (!pl && !sc && !hw) continue;
    const b = num(sc?.brightness ?? hw?.screen?.monitor?.brightness);
    const player = !pl ? null : Number(pl.onlineStatus) === 1
      ? { estado: 'En Operación', detalle: 'En línea en VNNOX' }
      : { estado: 'Fuera de línea', detalle: pl.lastOnlineTime ? `Última conexión: ${pl.lastOnlineTime}` : 'Sin conexión con VNNOX' };
    const tarjetas = hw?.receivingCard?.monitor || [];
    const malas = tarjetas.filter(t => t && t.status === false).length;
    const temps = tarjetas.map(t => num(t && t.temperature)).filter(t => t != null);
    const alarmas = ['receivingCard', 'monitorCard', 'masterControl', 'smartModule'].reduce((n, k) => n + ((hw?.[k]?.alarm || []).length), 0);
    const st = num(sc?.status);
    // Sin tarjetas receptoras reportadas no hay temperatura ni voltaje que vigilar: «Sin Alarma» sería engañoso.
    const sinHw = !tarjetas.length && !alarmas && (st === 1 || st === null) && !!(sc || hw);
    const estado = malas ? 'Alarma' : st === 4 ? 'Falla' : alarmas ? 'Alarma' : st === 3 ? 'En riesgo' : st === 2 ? 'Sin conexión' : sinHw ? SIN_HW : st === 1 ? 'Sin Alarma' : null;
    const rep = fechaCorta(hw?.masterControl?.basics?.reportTime);
    const detalle = estado === SIN_HW ? `VNNOX no reporta tarjetas receptoras${rep ? ` · último reporte de hardware: ${rep}` : ''}` : [malas ? `${malas} de ${tarjetas.length} tarjetas receptoras con falla` : tarjetas.length ? `${tarjetas.length} tarjetas receptoras OK` : '',
      !malas && alarmas ? `${alarmas} alarma${alarmas === 1 ? '' : 's'} de hardware` : '',
      temps.length ? `temp. máx. ${Math.round(Math.max(...temps))} °C` : ''].filter(Boolean).join(' · ');
    out[id] = { brillo: b != null && b >= 0 ? b : null, player, procesador: estado ? { estado, ...(detalle ? { detalle } : {}) } : null, telemetria: { fuente: 'VNNOX', actualizado } };
  }
  return out;
}

let cache = null, intento = null, falloHasta = 0;
/** Telemetría por pantalla { [screenId]: info } o null si no hay lectura vigente. Nunca lanza error. */
async function telemetria() {
  if (!configured()) return null;
  const t = deps.now();
  if (cache && t - cache.at < CACHE_MS) return cache.datos;
  if (t < falloHasta) return cache && t - cache.at < VIGENCIA_MS ? cache.datos : null;
  if (!intento) intento = (async () => {
    try {
      const players = await vnnox('/v2/player/list', { query: { start: 0, count: 100 } });
      await deps.dormir(PAUSA_MS);
      const pantallas = await vnnox('/v2/device-status-monitor/screen/list', { query: { pageNumber: 0, pageSize: 1000 } });
      await deps.dormir(PAUSA_MS);
      const hardware = await vnnox('/v2/device-status-monitor/all', { method: 'POST', json: { snList: Object.values(PANTALLAS) } });
      cache = { at: deps.now(), datos: armar({ players, pantallas, hardware }, new Date(deps.now()).toISOString()) };
    } catch (e) {
      falloHasta = deps.now() + FALLO_MS;
      console.error('VEO_VNNOX', String(e && e.message || e).slice(0, 160));
    } finally { intento = null; }
  })();
  await intento;
  return cache && deps.now() - cache.at < VIGENCIA_MS ? cache.datos : null;
}

/** Sustituye brillo/player/procesador de cada cámara por la lectura real de VNNOX. Sin VNNOX configurado
 * deja la lista igual; configurado pero sin lectura vigente, deja esos campos vacíos («Por conectar»). */
async function conTelemetria(cams) {
  if (!configured()) return cams;
  const t = await telemetria();
  return cams.map(c => {
    if (!PANTALLAS[c.id]) return c;
    const x = t && t[c.id];
    return { ...c, info: { ...(c.info || {}), brillo: x ? x.brillo : null, player: x ? x.player : null, procesador: x ? x.procesador : null, ...(x ? { telemetria: x.telemetria } : {}) } };
  });
}

function _reset() { cache = null; intento = null; falloHasta = 0; }
module.exports = { PANTALLAS, SIN_HW, configured, telemetria, conTelemetria, armar, _deps: deps, _reset };
