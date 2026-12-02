/* VEO Territorios · Dashboard de venta (app externa «VEO · Inventario DOOH», Cloudflare Worker con acceso privado).
 * El servidor de VEO inicia sesión con la cuenta de servicio (DASHBOARD_VENTA_USER / DASHBOARD_VENTA_PASSWORD, sólo en Vercel)
 * y sirve el dashboard bajo /api/venta en la misma ventana de VEO, con botón para regresar. La contraseña y la cookie
 * del dashboard nunca llegan al navegador. Sólo se reenvían las rutas que usa el dashboard.
 */
'use strict';
const BASE = () => String(process.env.DASHBOARD_VENTA_URL || 'https://white-water-29e8.idlefelix.workers.dev').trim().replace(/\/+$/, '');
const configured = () => !!(String(process.env.DASHBOARD_VENTA_USER || '').trim() && String(process.env.DASHBOARD_VENTA_PASSWORD || ''));
const TIMEOUT = 20000, SESSION_MS = 7 * 3600 * 1000; // la del dashboard dura 8 h
let session = null, inflight = null;

async function login() {
  const b = BASE();
  const body = new URLSearchParams({ username: String(process.env.DASHBOARD_VENTA_USER).trim(), password: String(process.env.DASHBOARD_VENTA_PASSWORD) });
  const r = await fetch(b + '/login', { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: b, Referer: b + '/login' }, body, signal: AbortSignal.timeout(TIMEOUT) });
  const set = (typeof r.headers.getSetCookie === 'function' ? r.headers.getSetCookie() : [r.headers.get('set-cookie') || '']).join('\n');
  const m = /(__Host-veo=[^;\s]+)/.exec(set);
  if (!(r.status === 303 || r.status === 302) || !m) throw Object.assign(new Error('No fue posible iniciar sesión en el Dashboard de venta (' + r.status + ').'), { status: 502 });
  session = { cookie: m[1], exp: Date.now() + SESSION_MS };
  return session;
}
async function getSession(force = false) {
  if (!force && session && Date.now() < session.exp) return session;
  if (!inflight) inflight = login().finally(() => { inflight = null; });
  return inflight;
}
const expired = r => r.status === 401 || ((r.status === 302 || r.status === 303) && /\/login/.test(r.headers.get('location') || ''));
async function call(path, init = {}) {
  for (let i = 0; ; i++) {
    const s = await getSession(i > 0);
    const r = await fetch(BASE() + path, { ...init, redirect: 'manual', headers: { ...(init.headers || {}), Cookie: s.cookie, Origin: BASE(), Referer: BASE() + '/' }, signal: AbortSignal.timeout(TIMEOUT) });
    if (expired(r) && i === 0) { session = null; continue; }
    return r;
  }
}
// Rutas del dashboard permitidas (lo que usa su página): lectura de inventario/analítica y guardado de inventario.
const ALLOWED = [{ re: /^\/api\/inventory$/, methods: ['GET', 'PUT'] }, { re: /^\/api\/analytics\/dashboard$/, methods: ['GET'] }];

/** Página principal del dashboard, adaptada para vivir bajo /api/venta con botón de regreso. */
async function page() {
  const r = await call('/', { method: 'GET' });
  if (!r.ok) throw Object.assign(new Error('El Dashboard de venta respondió ' + r.status + '.'), { status: 502 });
  let html = await r.text();
  html = html.split("'/api/inventory'").join("'/api/venta/api/inventory'").split("'/api/analytics/dashboard?'").join("'/api/venta/api/analytics/dashboard?'");
  const back = `<a href="/?vista=operacion" id="veo-back" title="Regresar a VEO · Cámaras en vivo" style="position:fixed;left:16px;bottom:16px;z-index:2147483647;display:inline-flex;align-items:center;gap:8px;padding:12px 18px;border-radius:999px;background:linear-gradient(110deg,#fa3979,#ff5274);color:#fff;font:800 13px/1 'DM Sans',system-ui,sans-serif;letter-spacing:.4px;text-decoration:none;box-shadow:0 10px 28px #0009">← REGRESAR A VEO</a>`;
  html = /<\/body>/i.test(html) ? html.replace(/<\/body>/i, back + '</body>') : html + back;
  return html;
}
/** Reenvía una llamada de la página del dashboard. */
async function api(path, method, query, body) {
  const rule = ALLOWED.find(a => a.re.test(path));
  if (!rule || !rule.methods.includes(method)) return { status: 404, type: 'application/json', body: JSON.stringify({ error: 'Ruta no permitida.' }) };
  const qs = new URLSearchParams(); for (const [k, v] of Object.entries(query || {})) if (k !== 'route') for (const x of [].concat(v)) qs.append(k, String(x));
  const init = { method, headers: { Accept: 'application/json' } };
  if (method === 'PUT') { init.headers['Content-Type'] = 'application/json'; init.body = typeof body === 'string' ? body : JSON.stringify(body ?? {}); }
  const r = await call(path + (qs.toString() ? '?' + qs : ''), init);
  return { status: r.status, type: r.headers.get('content-type') || 'application/json', body: Buffer.from(await r.arrayBuffer()) };
}
function _reset() { session = null; inflight = null; }
module.exports = { configured, page, api, _reset, ALLOWED };
