/* VEO Territorios · Cámaras Hikvision en vivo (Hik-Connect for Teams OpenAPI → reproductor EZUIKit, protocolo ezopen).
 *
 * Flujo (sobre: errorCode "0" = éxito; si no, { errorCode, message }):
 *   1. POST /api/hccgw/platform/v1/token/get {appKey, secretKey} → accessToken (~7 días, expireTime en SEGUNDOS)
 *      + areaDomain (base para las siguientes llamadas, encabezado `Token`). En caché hasta 1 h antes de vencer.
 *   2. GET  /api/hccgw/platform/v1/streamtoken/get → appToken (token del reproductor) + streamAreaDomain,
 *      expireTime en MILISEGUNDOS. En caché; se entrega con ≥ 1 día de vida.
 *   3. POST /api/hccgw/video/v1/live/address/get → URL ezopen:// por cámara. Sólo protocolo 1 (ezopen):
 *      las NVR tienen cifrado de video y HLS/RTMP/FLV fallan con EVZ60019.
 *
 * Al navegador sólo llegan la URL ezopen y el stream token. AppKey, AppSecret y accessToken se quedan aquí.
 * Los errores se enmascaran para que nunca se filtren llaves, tokens ni códigos de verificación de las NVR.
 * Variables (sólo en Vercel): HIKCONNECT_APP_KEY, HIKCONNECT_APP_SECRET, HIKCONNECT_DEVICE_CODES="SERIE:codigo,…",
 * HIKCONNECT_API_BASE (opcional).
 */
'use strict';

// Identificadores de cámaras: no son secretos.
const CAMERAS = {
  'ruiz-cortines-oriente': { site: 'Av. Ruiz Cortines', match: 'ruiz cortines', view: 'Vista Oriente', navori: 'RC_ORI', deviceSerial: 'GK9770536', channel: 4, resourceId: '9c9530fbdc1b4b168b8ad86c2d3ca162' },
  'ruiz-cortines-poniente': { site: 'Av. Ruiz Cortines', match: 'ruiz cortines', view: 'Vista Poniente', navori: 'RC_PON', deviceSerial: 'GK9770536', channel: 3, resourceId: 'd2f1b0c24f914cb6b59538d2942cc9f1' },
  'abraham-lincoln-oriente': { site: 'Av. Abraham Lincoln', match: 'lincoln', view: 'Vista Oriente', navori: 'LIN_ORI', deviceSerial: 'GK9770568', channel: 4, resourceId: '4299734b348f4cbc923e39fca2c41857' },
  'abraham-lincoln-poniente': { site: 'Av. Abraham Lincoln', match: 'lincoln', view: 'Vista Poniente', navori: 'LIN_PON', deviceSerial: 'GK9770568', channel: 3, resourceId: 'e023a5bdc7c244f1841870e36e1fcf33' },
};

const DEFAULT_BASE = 'https://ius.hikcentralconnect.com';
const TIMEOUT_MS = 15000;
const TOKEN_MARGIN_MS = 60 * 60000;          // renueva el token de la OpenAPI 1 h antes de vencer
const STREAM_TOKEN_MARGIN_MS = 24 * 60 * 60000; // entrega stream tokens con ≥ 1 día de vida
const FAILURE_TTL_MS = 5 * 60000;            // tras un fallo, no insistir durante 5 min
const LIVE_URL_TTL_S = 600;                  // vida de la URL ezopen solicitada

class HikConnectError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

function env(name) {
  const v = String(process.env[name] || '').trim();
  if (!v) throw new HikConnectError('config', `Falta la variable ${name}`);
  return v;
}
const apiBase = () => (String(process.env.HIKCONNECT_API_BASE || '').trim() || DEFAULT_BASE).replace(/\/+$/, '');

/** HIKCONNECT_DEVICE_CODES="SERIE:codigo,SERIE:codigo" → código de verificación por número de serie de NVR. */
function deviceCodes() {
  const map = new Map();
  for (const pair of String(process.env.HIKCONNECT_DEVICE_CODES || '').replace(/^["']|["']$/g, '').split(',')) {
    const i = pair.indexOf(':');
    if (i <= 0) continue;
    const serial = pair.slice(0, i).trim().toUpperCase(), code = pair.slice(i + 1).trim();
    if (serial && code) map.set(serial, code);
  }
  return map;
}

/** Enmascara llaves, tokens y códigos en cualquier mensaje que pueda llegar a una respuesta o a un log. */
function redact(msg) {
  let out = String(msg)
    .replace(/(app_?secret|secret_?key|app_?key|access_?token|app_?token|token|code)(\s*=\s*|"\s*:\s*")[^\s"&,}]+/gi, '$1$2***')
    .replace(/ezopen:\/\/[^@\s/"]+@/gi, 'ezopen://***@');
  const secrets = [process.env.HIKCONNECT_APP_SECRET, process.env.HIKCONNECT_APP_KEY, accessToken.peek()?.token, streamToken.peek()?.appToken, ...deviceCodes().values()];
  for (const s of secrets) if (s && String(s).trim().length >= 4) out = out.split(String(s).trim()).join('***');
  return out;
}

async function send(label, url, init) {
  let res;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    throw new HikConnectError('network', `Hik-Connect ${label}: ${redact(e && e.message || e)}`);
  }
  let body;
  try { body = await res.json(); } catch (_) { throw new HikConnectError('http', `Hik-Connect ${label}: HTTP ${res.status} sin JSON`); }
  if (!body || String(body.errorCode) !== '0') {
    const apiCode = body && body.errorCode ? String(body.errorCode) : `HTTP ${res.status}`;
    const message = body && body.message ? redact(String(body.message)) : '';
    // p. ej. OPEN000006 "TOKEN_NOT_FOUND" = token inválido o vencido.
    const badToken = /token/i.test(message) || apiCode === 'OPEN000006';
    throw new HikConnectError(badToken ? 'bad_token' : 'api', `Hik-Connect ${label}: ${apiCode}${message ? ' — ' + message : ''}`);
  }
  if (body.data == null) throw new HikConnectError('http', `Hik-Connect ${label}: respuesta sin datos`);
  return body.data;
}

/** Caché en memoria con deduplicación de llamadas en curso y caché corta de fallos. */
function cached(load) {
  let value = null, failure = null, inflight = null;
  return {
    peek: () => value,
    clear() { value = null; failure = null; },
    async get() {
      const now = Date.now();
      if (value && now < value.expiresAt) return value;
      if (failure && now < failure.until) throw failure.error;
      if (!inflight) {
        inflight = load()
          .then(v => { value = v; failure = null; return v; })
          .catch(error => { failure = { error, until: Date.now() + FAILURE_TTL_MS }; throw error; })
          .finally(() => { inflight = null; });
      }
      return inflight;
    },
  };
}

/** Cuándo renovar un valor que vence de verdad en `expiresAt` (ms). */
function refreshAt(expiresAt, margin) {
  const now = Date.now();
  if (!Number.isFinite(expiresAt) || expiresAt <= now) return now + 60000;
  const ttl = expiresAt - now;
  return now + (ttl > 2 * margin ? ttl - margin : ttl / 2);
}

const accessToken = cached(async () => {
  const data = await send('token', `${apiBase()}/api/hccgw/platform/v1/token/get`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ appKey: env('HIKCONNECT_APP_KEY'), secretKey: env('HIKCONNECT_APP_SECRET') }),
  });
  if (!data.accessToken) throw new HikConnectError('http', 'Hik-Connect token: sin accessToken');
  const area = typeof data.areaDomain === 'string' && data.areaDomain.startsWith('https://') ? data.areaDomain : apiBase();
  return { token: data.accessToken, base: area.replace(/\/+$/, ''), expiresAt: refreshAt(Number(data.expireTime) * 1000, TOKEN_MARGIN_MS) };
});

/** Llamada autenticada; si el token fue invalidado, lo descarta y reintenta una vez. */
async function call(label, path, init = {}) {
  for (let attempt = 0; ; attempt++) {
    const { token, base } = await accessToken.get();
    try {
      return await send(label, `${base}${path}`, { ...init, headers: { 'Content-Type': 'application/json', ...(init.headers || {}), Token: token } });
    } catch (e) {
      if (attempt === 0 && e instanceof HikConnectError && e.code === 'bad_token') {
        if (accessToken.peek()?.token === token) accessToken.clear();
        continue;
      }
      throw e;
    }
  }
}

const streamToken = cached(async () => {
  const data = await call('streamtoken', '/api/hccgw/platform/v1/streamtoken/get', { method: 'GET' });
  if (!data.appToken || !data.streamAreaDomain) throw new HikConnectError('http', 'Hik-Connect streamtoken: respuesta incompleta');
  const realExpiresAt = Number(data.expireTime); // epoch ms
  if (!Number.isFinite(realExpiresAt)) throw new HikConnectError('http', 'Hik-Connect streamtoken: expireTime inválido');
  return { appToken: data.appToken, domain: String(data.streamAreaDomain).replace(/\/+$/, ''), realExpiresAt, expiresAt: refreshAt(realExpiresAt, STREAM_TOKEN_MARGIN_MS) };
});

async function liveUrl(cam, quality) {
  const data = await call('live/address', '/api/hccgw/video/v1/live/address/get', {
    method: 'POST',
    body: JSON.stringify({
      resourceId: cam.resourceId, deviceSerial: cam.deviceSerial, channelNo: cam.channel,
      type: '1',                       // en vivo
      protocol: 1,                     // ezopen: HLS/RTMP/FLV se rechazan con el cifrado activo
      quality: quality === 'main' ? 1 : 2, // 1 = principal/HD, 2 = secundaria (bajo consumo)
      code: cam.code,                  // código de verificación de la NVR: regresa dentro de la URL ezopen
      expireTime: LIVE_URL_TTL_S,
    }),
  });
  if (!data.url || !String(data.url).startsWith('ezopen://')) throw new HikConnectError('http', 'Hik-Connect live/address: sin URL ezopen');
  return data.url;
}

/** ¿Están configuradas las variables? (no revela valores) */
const configured = () => !!(String(process.env.HIKCONNECT_APP_KEY || '').trim() && String(process.env.HIKCONNECT_APP_SECRET || '').trim() && deviceCodes().size);
// DATOS DE PRUEBA (2026-12-01, a petición de VEO): mismos valores para las 4 pantallas mientras se conectan
// las bases reales. Para quitarlos, dejar TEST_INFO = null. Formato: ver infoHtml() en public/assets/crm.js.
const TEST_INFO = { brillo: 95, player: { estado: 'En Operación' }, procesador: { estado: 'Sin Alarma' } }; // la potencia es real (lib/electrico.js)
/** Lista pública de cámaras para la interfaz (sin series ni recursos). `match`: texto que identifica al predio del sitio (alias/dirección). */
const cameraList = () => Object.entries(CAMERAS).map(([id, c]) => ({ id, site: c.site, view: c.view, match: c.match, navori: c.navori, ...(TEST_INFO ? { info: { ...TEST_INFO } } : {}) }));

/** Stream en vivo de una cámara, o null si el screenId no existe. Nunca lanza error. */
async function getCameraStream(screenId, quality = 'sub') {
  if (!Object.prototype.hasOwnProperty.call(CAMERAS, screenId)) return null;
  const cam = CAMERAS[screenId];
  try {
    const code = deviceCodes().get(cam.deviceSerial.toUpperCase());
    if (!code) throw new HikConnectError('config', `Falta el código de verificación de ${cam.deviceSerial} en HIKCONNECT_DEVICE_CODES`);
    const [url, stream] = await Promise.all([liveUrl({ ...cam, code }, quality), streamToken.get()]);
    return { screenId, quality, source: 'live', protocol: 'ezopen', url, streamToken: stream.appToken, streamDomain: stream.domain, expiresAt: new Date(stream.realExpiresAt).toISOString() };
  } catch (e) {
    const error = redact(e && e.message || e);
    console.error('VEO_CAMARA', screenId, error); // ya enmascarado; nunca se registra la URL ezopen
    return { screenId, quality, source: 'error', error };
  }
}

/* Intermediario para la API REST de EZVIZ que usa el reproductor (iusopen.ezvizlife.com).
 * Su certificado encadena a «GlobalSign Root CA – R3», raíz que Chrome ya no acepta (ERR_CERT_AUTHORITY_INVALID);
 * Node sí la acepta. El video (WebSocket a vtm*.ezvizlife.com) sigue yendo directo del navegador a EZVIZ.
 * Sólo reenvía /api/lapp/* y /api/service/* al dominio de streaming que entregó Hik-Connect. */
const PROXY_PATH=/^\/api\/(lapp|service)\/[A-Za-z0-9/_.-]{1,160}$/;
const DROP_HEADERS=/^(host|cookie|origin|referer|connection|content-length|accept-encoding|authorization|x-csrf-token|x-forwarded-.*|x-vercel-.*|x-real-ip|forwarded|via|cdn-loop|sec-.*|te|upgrade|keep-alive|transfer-encoding|proxy-.*)$/i;
async function proxyEzviz({ path, method, query, headers, body }) {
  if (!PROXY_PATH.test(path) || path.includes('..')) return { status: 404, type: 'application/json', body: JSON.stringify({ code: '404', msg: 'Ruta no permitida' }) };
  const { domain } = await streamToken.get();
  if (!/^https:\/\/[a-z0-9.-]+\.(ezvizlife|ys7|hik-connect|hikcentralconnect)\.com$/i.test(domain)) throw new HikConnectError('config', 'Dominio de streaming inesperado');
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query || {})) { if (k === 'route') continue; for (const x of [].concat(v)) qs.append(k, String(x)); }
  const h = {};
  for (const [k, v] of Object.entries(headers || {})) if (!DROP_HEADERS.test(k) && v != null) h[k] = Array.isArray(v) ? v.join(', ') : String(v);
  let payload;
  if (method !== 'GET' && method !== 'HEAD' && body != null && body !== '') {
    const ct = String(h['content-type'] || '').toLowerCase();
    if (Buffer.isBuffer(body) || typeof body === 'string') payload = body;
    else if (ct.includes('application/json')) payload = JSON.stringify(body);
    else { const f = new URLSearchParams(); for (const [k, v] of Object.entries(body)) for (const x of [].concat(v)) f.append(k, x == null ? '' : String(x)); payload = f.toString(); if (!ct) h['content-type'] = 'application/x-www-form-urlencoded'; }
  }
  let r;
  try { r = await fetch(`${domain}${path}${qs.toString() ? '?' + qs : ''}`, { method, headers: h, body: payload, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'manual' }); }
  catch (e) { throw new HikConnectError('network', 'EZVIZ: ' + redact(e && e.message || e)); }
  return { status: r.status, type: r.headers.get('content-type') || 'application/json', body: Buffer.from(await r.arrayBuffer()) };
}

function _reset() { accessToken.clear(); streamToken.clear(); }
module.exports = { CAMERAS, getCameraStream, proxyEzviz, configured, cameraList, redact, _reset };
