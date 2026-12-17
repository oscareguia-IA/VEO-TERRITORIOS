/* VEO Territorios · almacenamiento de archivos en DigitalOcean Spaces (API compatible con S3).
 * Firma AWS Signature V4 con node:crypto (sin dependencias). Todo va por URL prefirmadas de vida corta:
 * el navegador sube y descarga directo del Space; la llave secreta nunca sale del servidor.
 * Variables: SPACES_ACCESS_KEY_ID, SPACES_SECRET_ACCESS_KEY, SPACES_BUCKET, SPACES_REGION (nyc3), SPACES_PREFIX (veo/).
 */
'use strict';
const crypto = require('node:crypto');
const cfg = () => {
  const id = String(process.env.SPACES_ACCESS_KEY_ID || '').trim(), secret = String(process.env.SPACES_SECRET_ACCESS_KEY || '').trim();
  const bucket = String(process.env.SPACES_BUCKET || '').trim(), region = String(process.env.SPACES_REGION || 'nyc3').trim();
  let prefix = String(process.env.SPACES_PREFIX ?? 'veo/').trim(); if (prefix && !prefix.endsWith('/')) prefix += '/';
  return { id, secret, bucket, region, prefix, host: `${bucket}.${region}.digitaloceanspaces.com` };
};
const enabled = () => { const c = cfg(); return !!(c.id && c.secret && c.bucket); };
const hmac = (k, s) => crypto.createHmac('sha256', k).update(s).digest();
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
// Codificación estricta RFC 3986 por segmento (S3 la exige para la firma).
const enc = s => encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const keyPath = key => '/' + String(key).split('/').map(enc).join('/');
function signingKey(secret, date, region) { return hmac(hmac(hmac(hmac('AWS4' + secret, date), region), 's3'), 'aws4_request'); }
const stamp = (d = new Date()) => { const iso = d.toISOString().replace(/[:-]|\.\d{3}/g, ''); return { amz: iso, date: iso.slice(0, 8) }; };

/** URL prefirmada (método, llave completa dentro del bucket, segundos, parámetros extra firmados). */
function presign(method, objectKey, expires = 600, extra = {}) {
  const c = cfg(), { amz, date } = stamp(), scope = `${date}/${c.region}/s3/aws4_request`;
  const q = { 'X-Amz-Algorithm': 'AWS4-HMAC-SHA256', 'X-Amz-Credential': `${c.id}/${scope}`, 'X-Amz-Date': amz, 'X-Amz-Expires': String(Math.max(1, Math.min(604800, expires | 0))), 'X-Amz-SignedHeaders': 'host', ...extra };
  const qs = Object.keys(q).sort().map(k => `${enc(k)}=${enc(q[k])}`).join('&');
  const path = keyPath(objectKey);
  const canonical = [method, path, qs, `host:${c.host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const sig = crypto.createHmac('sha256', signingKey(c.secret, date, c.region)).update(['AWS4-HMAC-SHA256', amz, scope, sha(canonical)].join('\n')).digest('hex');
  return `https://${c.host}${path}?${qs}&X-Amz-Signature=${sig}`;
}
/** Petición firmada en encabezados (para operaciones del servidor: HEAD, DELETE, CORS, listados). */
async function request(method, objectKey = '', { query = {}, body = '', headers = {} } = {}) {
  const c = cfg(), { amz, date } = stamp(), scope = `${date}/${c.region}/s3/aws4_request`;
  const payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : String(body);
  const ph = sha(payload);
  const h = { host: c.host, 'x-amz-content-sha256': ph, 'x-amz-date': amz, ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim()])) };
  const names = Object.keys(h).sort();
  const qs = Object.keys(query).sort().map(k => `${enc(k)}=${enc(query[k])}`).join('&');
  const path = objectKey ? keyPath(objectKey) : '/';
  const canonical = [method, path, qs, names.map(n => `${n}:${h[n]}\n`).join(''), names.join(';'), ph].join('\n');
  const sig = crypto.createHmac('sha256', signingKey(c.secret, date, c.region)).update(['AWS4-HMAC-SHA256', amz, scope, sha(canonical)].join('\n')).digest('hex');
  const auth = `AWS4-HMAC-SHA256 Credential=${c.id}/${scope}, SignedHeaders=${names.join(';')}, Signature=${sig}`;
  const { host, ...send } = h;
  // Sin cuerpo vacío: Spaces responde 501 a un DELETE que llega con Transfer-Encoding.
  return fetch(`https://${c.host}${path}${qs ? '?' + qs : ''}`, { method, headers: { ...send, Authorization: auth }, body: method === 'GET' || method === 'HEAD' || !payload.length ? undefined : payload, signal: AbortSignal.timeout(30000) });
}
/** Llave completa del objeto: prefijo de VEO + ruta que guarda la base (storage_path / thumb_path). */
const objectKey = path => cfg().prefix + String(path).replace(/^\/+/, '');
/** Asegura que el CORS del bucket acepte cargas del navegador desde estos orígenes (p. ej. los dos dominios de la
 * app). Copia la regla que ya permite PUT (mismos métodos, encabezados y vigencia) cambiando sólo el origen y conserva
 * todas las reglas existentes. Idempotente: si ya están, no escribe nada. PutBucketCors exige Content-MD5. */
async function ensureCorsOrigins(origins) {
  const r = await request('GET', '', { query: { cors: '' } });
  if (!r.ok) throw new Error(`Spaces GET cors: HTTP ${r.status}`);
  const rules = (await r.text()).match(/<CORSRule>[\s\S]*?<\/CORSRule>/g) || [];
  const faltan = origins.filter(o => !rules.some(x => x.includes(`<AllowedOrigin>${o}</AllowedOrigin>`)));
  if (!faltan.length) return { cambiado: false, agregados: [] };
  const base = rules.find(x => x.includes('<AllowedMethod>PUT</AllowedMethod>') && x.includes('<AllowedOrigin>'));
  if (!base) throw new Error('Spaces cors: no hay una regla con PUT para copiar');
  const nuevas = faltan.map(o => { let primera = true; return base.replace(/<ID>[\s\S]*?<\/ID>/g, '').replace(/<AllowedOrigin>[\s\S]*?<\/AllowedOrigin>/g, () => primera ? (primera = false, `<AllowedOrigin>${o}</AllowedOrigin>`) : ''); });
  const body = `<?xml version="1.0" encoding="UTF-8"?><CORSConfiguration>${rules.join('')}${nuevas.join('')}</CORSConfiguration>`;
  const md5 = crypto.createHash('md5').update(body).digest('base64');
  const p = await request('PUT', '', { query: { cors: '' }, body, headers: { 'content-md5': md5, 'content-type': 'application/xml' } });
  if (!p.ok) throw new Error(`Spaces PUT cors: HTTP ${p.status} ${(await p.text().catch(() => '')).slice(0, 160)}`);
  return { cambiado: true, agregados: faltan };
}
module.exports = { enabled, cfg, presign, request, objectKey, ensureCorsOrigins };
