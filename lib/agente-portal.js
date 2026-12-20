'use strict';
/* Reconoce al portal IA VantaMedia por la identidad que Vercel firma para cada proyecto (OIDC): no hay claves guardadas ni
 * compartidas. Sólo se acepta el proyecto ia-vantamedia en producción, del mismo equipo, y sólo para consultar GET /api/agente/portal.
 * Los identificadores de abajo no son secretos: lo que se valida es la firma. */
const { createPublicKey, verify } = require('node:crypto');

const EMISOR = 'https://oidc.vercel.com/oeguia';
const PUBLICO = 'https://vercel.com/oeguia';
const EQUIPO = 'team_Npu3ko6uPTQo0xCrFL59LVWf';
const PROYECTO = 'prj_lI9vMROwOejURRJ20Hoxs2mydzIZ';
let llaves = { at: 0, keys: [] };

async function llave(kid) {
  const hay = () => llaves.keys.find((k) => k.kid === kid && k.kty === 'RSA');
  // Se vuelven a pedir si cambiaron, pero no más de una vez por minuto.
  if (!hay() && Date.now() - llaves.at > 60_000) {
    llaves.at = Date.now();
    const r = await fetch(EMISOR + '/.well-known/jwks', { signal: AbortSignal.timeout(4000) });
    if (r.ok) llaves.keys = (await r.json()).keys || [];
  }
  return hay();
}
const parte = (s) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));

async function esPortal(req) {
  try {
    const token = /^Bearer ([\w-]+\.[\w-]+\.[\w-]+)$/.exec(req.headers.authorization || '')?.[1];
    if (!token || token.length > 5000) return false;
    const [cab, cuerpo, firma] = token.split('.');
    const h = parte(cab), p = parte(cuerpo), ahora = Date.now() / 1000;
    if (h.alg !== 'RS256' || p.iss !== EMISOR || p.aud !== PUBLICO || p.owner_id !== EQUIPO || p.project_id !== PROYECTO || p.environment !== 'production') return false;
    if (!(p.exp > ahora) || !(p.nbf <= ahora + 60)) return false;
    const k = await llave(h.kid);
    return !!k && verify('RSA-SHA256', Buffer.from(cab + '.' + cuerpo), createPublicKey({ key: k, format: 'jwk' }), Buffer.from(firma, 'base64url'));
  } catch (e) {
    console.error('agente del portal', e?.message);
    return false;
  }
}
module.exports = { esPortal };
