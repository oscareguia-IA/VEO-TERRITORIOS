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
const TEMP_ALTA = 70; // °C en una tarjeta receptora: a partir de aquí se marca en ámbar (sólo aviso, no cambia el estado)
const MAX_LISTA = 6;   // tarjetas con problema que se nombran una por una; el resto se cuenta

// Tarjetas receptoras: cada lectura trae `position` «0200 03 PP 05 NN» (PP = salida del T60, NN = lugar en la cadena,
// decimal) y la topología trae la misma tarjeta como `physicalDataKey` «0200 03 PP 05 HH» (NN en hex) con su salida,
// su lugar en la cadena y su x/y en la pantalla. Cruzándolas se sabe qué tarjeta exacta falla o dejó de responder.
const llaveTopo = pos => { const m = /^(\d{6})(\d{2})(\d{2})(\d{1,3})$/.exec(String(pos || '')); return m ? m[1] + m[2] + m[3] + (+m[4]).toString(16).toUpperCase().padStart(2, '0') : null; };
function revisarTarjetas(rc) {
  const lecturas = (rc?.monitor || []).filter(Boolean), topo = (rc?.topology?.topologys || []).filter(t => t && t.physicalDataKey);
  if (!lecturas.length) return null; // sin lecturas no se puede saber si responden (lo cubre «Sin datos de hardware»)
  const xs = [...new Set(topo.map(t => +t.x))].sort((a, b) => a - b), ys = [...new Set(topo.map(t => +t.y))].sort((a, b) => a - b);
  const porLlave = new Map(topo.map(t => [String(t.physicalDataKey).toUpperCase(), t]));
  const nombre = (t, pos) => {
    if (t) return `Salida ${+t.portIndex + 1} · tarjeta ${+t.connectIndex + 1} (fila ${ys.indexOf(+t.y) + 1}, columna ${xs.indexOf(+t.x) + 1})`;
    const m = /^\d{6}(\d{2})\d{2}(\d{1,3})$/.exec(String(pos || '')); return m ? `Salida ${+m[1] + 1} · tarjeta ${+m[2] + 1}` : `Tarjeta ${pos || 'sin posición'}`;
  };
  const vistas = new Set(), problemas = [], conFalla = [];
  let ok = 0, caliente = null;
  for (const c of lecturas) {
    const k = llaveTopo(c.position), t = k && porLlave.get(k); if (k) vistas.add(k);
    const temp = num(c.temperature);
    if (temp != null && (!caliente || temp > caliente.temp)) caliente = { temp, donde: nombre(t, c.position) };
    if (c.status === false) conFalla.push(`${nombre(t, c.position)}: reporta falla`); else ok++;
  }
  // Conexiones: toda tarjeta de la topología que no mandó lectura dejó de responder. Si en una salida faltan todas
  // desde cierta tarjeta hasta el final de la cadena, el corte está en el cable que llega a la primera que falta.
  const faltan = topo.filter(t => !vistas.has(String(t.physicalDataKey).toUpperCase()));
  const porSalida = new Map();
  for (const t of topo) { const p = +t.portIndex; if (!porSalida.has(p)) porSalida.set(p, []); porSalida.get(p).push(t); }
  for (const [p, cadena] of [...porSalida].sort((a, b) => a[0] - b[0])) {
    const sinResp = faltan.filter(t => +t.portIndex === p); if (!sinResp.length) continue;
    const orden = cadena.map(t => +t.connectIndex).sort((a, b) => a - b), desde = Math.min(...sinResp.map(t => +t.connectIndex));
    const esCola = sinResp.length >= 2 && orden.filter(i => i >= desde).length === sinResp.length;
    if (esCola && desde === orden[0]) problemas.push(`Salida ${p + 1}: ninguna de sus ${cadena.length} tarjetas responde · revisar el cable de la salida ${p + 1} del procesador`);
    else if (esCola) problemas.push(`Salida ${p + 1}: no responden de la tarjeta ${desde + 1} a la ${orden[orden.length - 1] + 1} (${sinResp.length}) · revisar el cable entre la tarjeta ${desde} y la ${desde + 1}`);
    else for (const t of sinResp.sort((a, b) => a.connectIndex - b.connectIndex)) problemas.push(`${nombre(t)}: sin respuesta`);
  }
  problemas.unshift(...conFalla);
  const total = Math.max(topo.length, lecturas.length), conProblema = conFalla.length + faltan.length;
  const salidas = [...porSalida].sort((a, b) => a[0] - b[0]).map(([p, c]) => ({ salida: p + 1, tarjetas: c.length }));
  const temps = lecturas.map(c => num(c.temperature)).filter(t => t != null);
  return {
    tarjetas: { total, ok: total - conProblema, conProblema, salidas, problemas: problemas.length > MAX_LISTA ? [...problemas.slice(0, MAX_LISTA), `y ${problemas.length - MAX_LISTA} más`] : problemas },
    temperatura: temps.length ? { max: Math.round(Math.max(...temps)), min: Math.round(Math.min(...temps)), promedio: Math.round(temps.reduce((a, b) => a + b, 0) / temps.length), alta: Math.max(...temps) >= TEMP_ALTA, donde: caliente && caliente.donde } : null,
  };
}

// Convierte las 3 respuestas de VNNOX en `info` por pantalla, con el formato que pinta la app (infoHtml)
// y el correo del agente: brillo 0-100, player {estado,detalle}, procesador {estado,detalle},
// tarjetas {total,ok,conProblema,salidas,problemas[]} y temperatura {max,min,promedio,alta,donde} (°C).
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
    const rev = revisarTarjetas(hw?.receivingCard);
    const malas = rev ? rev.tarjetas.conProblema : 0;
    const alarmas = ['receivingCard', 'monitorCard', 'masterControl', 'smartModule'].reduce((n, k) => n + ((hw?.[k]?.alarm || []).length), 0);
    const st = num(sc?.status);
    // Sin tarjetas receptoras reportadas no hay temperatura ni voltaje que vigilar: «Sin Alarma» sería engañoso.
    const sinHw = !tarjetas.length && !alarmas && (st === 1 || st === null) && !!(sc || hw);
    const estado = malas ? 'Alarma' : st === 4 ? 'Falla' : alarmas ? 'Alarma' : st === 3 ? 'En riesgo' : st === 2 ? 'Sin conexión' : sinHw ? SIN_HW : st === 1 ? 'Sin Alarma' : null;
    const rep = fechaCorta(hw?.masterControl?.basics?.reportTime);
    // El número de tarjetas y la temperatura van en sus propios campos; aquí sólo queda lo que explica la alarma.
    const detalle = estado === SIN_HW ? `VNNOX no reporta tarjetas receptoras${rep ? ` · último reporte de hardware: ${rep}` : ''}` : [malas ? `${malas} de ${rev.tarjetas.total} tarjetas receptoras con problema` : '',
      !malas && alarmas ? `${alarmas} alarma${alarmas === 1 ? '' : 's'} de hardware` : ''].filter(Boolean).join(' · ');
    out[id] = { brillo: b != null && b >= 0 ? b : null, player, procesador: estado ? { estado, ...(detalle ? { detalle } : {}) } : null,
      tarjetas: rev ? rev.tarjetas : null, temperatura: rev ? rev.temperatura : null, telemetria: { fuente: 'VNNOX', actualizado } };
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

/** Sustituye brillo/player/procesador/tarjetas/temperatura de cada cámara por la lectura real de VNNOX. Sin VNNOX configurado
 * deja la lista igual; configurado pero sin lectura vigente, deja esos campos vacíos («Por conectar»). */
async function conTelemetria(cams) {
  if (!configured()) return cams;
  const t = await telemetria();
  return cams.map(c => {
    if (!PANTALLAS[c.id]) return c;
    const x = t && t[c.id];
    return { ...c, info: { ...(c.info || {}), brillo: x ? x.brillo : null, player: x ? x.player : null, procesador: x ? x.procesador : null, tarjetas: x ? x.tarjetas : null, temperatura: x ? x.temperatura : null, ...(x ? { telemetria: x.telemetria } : {}) } };
  });
}

function _reset() { cache = null; intento = null; falloHasta = 0; }
module.exports = { PANTALLAS, SIN_HW, configured, telemetria, conTelemetria, armar, _deps: deps, _reset };
