/* Pruebas del backend sin red ni base real: se simula PostgREST/Storage de Supabase en memoria. */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.SUPABASE_URL = 'https://fake.supabase.co';
process.env.SUPABASE_SECRET_KEY = 'sb_secret_' + 'x'.repeat(31);
process.env.VEO_SESSION_SECRET = 's'.repeat(48);

const api = require('../api/main.js');
const { hashPassword, checkPassword, signedSession, decodeSession } = api._internal;

// ── Supabase falso ──────────────────────────────────────────────
let db, lastQueries, rpcLocks;
function resetDb() {
  db = { veo_users: [], veo_predios: [], veo_documents: [], veo_comments: [], veo_requests: [], veo_activity: [], veo_agente_destinatarios: [], veo_agente_recorridos: [] };
  lastQueries = [];
  rpcLocks = {};
}
const matches = (row, field, cond) => {
  const [op, ...rest] = cond.split('.'); const val = rest.join('.');
  if (op === 'eq') return String(row[field]) === val;
  throw new Error('op no soportado ' + op);
};
function applyFilters(rows, params) {
  for (const [k, v] of params) {
    if (['select', 'order', 'limit'].includes(k)) continue;
    if (k === 'or') {
      const conds = v.slice(1, -1).split(',').map(c => { const [f, ...r] = c.split('.'); return [f, r.join('.')]; });
      rows = rows.filter(r => conds.some(([f, c]) => matches(r, f, c)));
    } else rows = rows.filter(r => matches(r, k, v));
  }
  const limit = params.get('limit'); return limit ? rows.slice(0, +limit) : rows;
}
const json = (status, body) => ({ ok: status < 400, status, json: async () => body, arrayBuffer: async () => Buffer.from('JPEG-FALSO') });
global.fetch = async (url, opts = {}) => {
  const u = new URL(url); const method = opts.method || 'GET';
  if (u.pathname.startsWith('/storage/v1/')) {
    if (u.pathname.includes('/object/upload/sign/') || u.pathname.includes('/object/sign/')) return json(200, { url: '/x?token=tok' });
    if (u.pathname.includes('/object/info/')) return json(200, { size: 1234 });
    return json(200, {});
  }
  const name = u.pathname.replace('/rest/v1/', '');
  lastQueries.push({ name, method, params: Object.fromEntries(u.searchParams) });
  if (name.startsWith('rpc/')) { const a = JSON.parse(opts.body || '{}'); const keys = a.p_keys || [a.p_key]; return json(200, name === 'rpc/veo_login_check' ? Math.max(0, ...keys.map(k => rpcLocks[k] || 0)) : 0); }
  const table = db[name]; if (!table) return json(404, { code: 'PGRST' });
  const body = opts.body ? JSON.parse(opts.body) : null;
  if (method === 'GET') return json(200, applyFilters(table, u.searchParams));
  if (method === 'POST') { const row = { id: table.length + 1, created_at: new Date().toISOString(), active: true, phase: 'BUSQUEDA_FACTIBILIDAD', ...body }; table.push(row); return json(201, [row]); }
  if (method === 'PATCH') { const rows = applyFilters(table, u.searchParams); rows.forEach(r => Object.assign(r, body)); return json(200, rows); }
  if (method === 'DELETE') { const rows = applyFilters(table, u.searchParams); db[name] = table.filter(r => !rows.includes(r)); return json(200, rows); }
};

// ── Petición/respuesta falsas ───────────────────────────────────
async function call(method, route, { body, cookie, csrf, origin, extra, qs } = {}) {
  const headers = { host: 'veocrm.vercel.app', ...(extra || {}) };
  if (cookie) headers.cookie = cookie;
  if (csrf) headers['x-csrf-token'] = csrf;
  if (origin !== undefined) headers.origin = origin; else if (method !== 'GET') headers.origin = 'https://veocrm.vercel.app';
  const req = { method, headers, query: { route, ...(qs || {}) }, body };
  const res = { statusCode: 200, headers: {}, writableEnded: false, chunks: '',
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, end(x) { this.chunks += x || ''; this.writableEnded = true; } };
  await api(req, res);
  let data = null; try { data = JSON.parse(res.chunks); } catch { data = res.chunks; }
  return { status: res.statusCode, data, headers: res.headers };
}
async function addUser(username, role, password = 'clave-segura-123') {
  const u = { id: db.veo_users.length + 1, username, display_name: username.toUpperCase(), role, active: true,
    must_change_password: false, session_version: 1, password_hash: await hashPassword(password) };
  db.veo_users.push(u); return u;
}
async function loginAs(username, password = 'clave-segura-123') {
  const r = await call('POST', 'login', { body: { username, password } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const cookie = r.headers['set-cookie'].split(';')[0];
  const boot = await call('GET', 'bootstrap', { cookie });
  return { cookie, csrf: boot.data.csrf, boot };
}

test.beforeEach(resetDb);

// ── Contraseñas y sesiones ──────────────────────────────────────
test('hash scrypt verifica la correcta y rechaza la incorrecta', async () => {
  const h = await hashPassword('mi-clave-larga');
  assert.match(h, /^scrypt\$/);
  assert.equal(await checkPassword('mi-clave-larga', h), true);
  assert.equal(await checkPassword('otra', h), false);
  assert.equal(await checkPassword('x', 'basura'), false);
});

test('sesión firmada: válida, alterada y expirada', () => {
  const t = signedSession({ id: 7, session_version: 2 });
  assert.equal(decodeSession(t).sub, 7);
  const [b, sig] = t.split('.');
  const forged = Buffer.from(JSON.stringify({ sub: 1, sv: 2, exp: Date.now() + 1e9 })).toString('base64url');
  assert.equal(decodeSession(forged + '.' + sig), null);
  assert.equal(decodeSession(b + '.AAAA'), null);
  const expired = Buffer.from(JSON.stringify({ sub: 7, sv: 2, exp: Date.now() - 1 })).toString('base64url');
  assert.equal(decodeSession(expired + '.' + sig), null);
});

// ── Login ───────────────────────────────────────────────────────
test('login correcto pone cookie HttpOnly/Secure; incorrecto da 401', async () => {
  await addUser('ana', 'admin');
  const bad = await call('POST', 'login', { body: { username: 'ana', password: 'mala' } });
  assert.equal(bad.status, 401);
  const ok = await call('POST', 'login', { body: { username: 'ana', password: 'clave-segura-123' } });
  assert.equal(ok.status, 200);
  assert.match(ok.headers['set-cookie'], /HttpOnly; Secure; SameSite=Lax/);
});

test('usuario inexistente o inactivo da el mismo 401', async () => {
  const u = await addUser('beto', 'broker'); u.active = false;
  for (const username of ['beto', 'nadie']) {
    const r = await call('POST', 'login', { body: { username, password: 'clave-segura-123' } });
    assert.equal(r.status, 401); assert.equal(r.data.detail, 'Credenciales incorrectas.');
  }
});

test('sin cookie no hay acceso; sesión revocada al subir session_version', async () => {
  assert.equal((await call('GET', 'bootstrap')).status, 401);
  const u = await addUser('ana', 'admin');
  const { cookie } = await loginAs('ana');
  u.session_version = 2;
  assert.equal((await call('GET', 'bootstrap', { cookie })).status, 401);
});

test('la sesión vence tras 15 minutos sin actividad y cada petición la renueva', async () => {
  const t = signedSession({ id: 7, session_version: 2 });
  const d = decodeSession(t);
  assert.ok(d.exp - Date.now() <= 15 * 60 * 1000 + 1000, 'vigencia máxima de 15 min por inactividad');
  const viejo = signedSession({ id: 7, session_version: 2 }, Date.now() - 8 * 24 * 3600 * 1000);
  assert.equal(decodeSession(viejo), null, 'tope absoluto de 7 días desde el inicio de sesión');
  await addUser('ana', 'admin');
  const { cookie, csrf } = await loginAs('ana');
  const ping = await call('GET', 'ping', { cookie });
  assert.equal(ping.status, 200);
  const renovada = ping.headers['set-cookie'];
  assert.match(renovada || '', /veo_sesion=/, 'la actividad renueva la cookie');
  const cookie2 = renovada.split(';')[0];
  const boot2 = await call('GET', 'bootstrap', { cookie: cookie2 });
  assert.equal(boot2.data.csrf, csrf, 'el token CSRF no cambia al renovar la sesión');
  assert.equal((await call('POST', 'logout', { cookie: cookie2, csrf })).status, 200);
});

test('predio EN OPERACIÓN es de sólo lectura salvo desbloqueo con credenciales de administrador', async () => {
  await addUser('ana', 'admin'); const beto = await addUser('beto', 'broker');
  db.veo_predios.push({ id: 1, code: 'VEO-01-00001', alias: 'Operando', broker_id: beto.id, created_by: beto.id, active: true, phase: 'EN_OPERACION', corridor_id: 1 },
                      { id: 2, code: 'VEO-01-00002', alias: 'Otro', broker_id: beto.id, created_by: beto.id, active: true, phase: 'EN_OPERACION', corridor_id: 1 });
  const b = await loginAs('beto');
  const det = await call('GET', 'predios/1', { cookie: b.cookie });
  assert.equal(det.data.locked, true); assert.equal(det.data.unlocked, false);
  const editar = (extra, id = 1) => call('PATCH', `predios/${id}`, { cookie: b.cookie, csrf: b.csrf, body: { alias: 'Cambio' }, extra });
  assert.equal((await editar()).status, 423, 'sin desbloqueo no se edita');
  assert.equal((await call('POST', 'predios/1/comments', { cookie: b.cookie, csrf: b.csrf, body: { body: 'nota' } })).status, 423);
  assert.equal((await call('POST', 'predios/1/documents/complete', { cookie: b.cookie, csrf: b.csrf, body: { doc_type: 'operacion', storage_path: '1/x.jpg', original_filename: 'x.jpg' } })).status, 423);
  // contraseña equivocada o credenciales que no son de administrador
  assert.equal((await call('POST', 'predios/1/unlock', { cookie: b.cookie, csrf: b.csrf, body: { username: 'ana', password: 'mala' } })).status, 401);
  assert.equal((await call('POST', 'predios/1/unlock', { cookie: b.cookie, csrf: b.csrf, body: { username: 'beto', password: 'clave-segura-123' } })).status, 401);
  const ok = await call('POST', 'predios/1/unlock', { cookie: b.cookie, csrf: b.csrf, body: { username: 'ana', password: 'clave-segura-123' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  const h = { 'x-veo-unlock': ok.data.token };
  assert.equal((await editar(h)).status, 200, 'con desbloqueo sí se edita');
  assert.equal((await editar(h, 2)).status, 423, 'el desbloqueo es sólo para ese predio');
  assert.equal((await editar({ 'x-veo-unlock': ok.data.token.replace(/.$/, c => c === 'A' ? 'B' : 'A') })).status, 423, 'token alterado no sirve');
  assert.ok(db.veo_activity.some(x => x.kind === 'desbloqueo' && /autorizó/.test(x.detail)), 'queda en la bitácora');
});

test('reporte ejecutivo: sólo admin, supervisor y legal; sin datos de contacto', async () => {
  await addUser('ana', 'admin'); await addUser('lucia', 'legal'); const beto = await addUser('beto', 'broker');
  db.veo_predios.push({ id: 1, code: 'VEO-01-00001', alias: 'Sitio', broker_id: beto.id, created_by: beto.id, active: true, phase: 'SEGUIMIENTO', corridor_id: 1, telefono: '8110000000', email: 'x@y.com', propietario: 'Dueño' });
  db.veo_documents.push({ id: 1, predio_id: 1, doc_type: 'foto', storage_path: '1/a.jpg', original_filename: 'foto_predio_1.jpg' });
  assert.equal((await call('GET', 'report', { cookie: (await loginAs('beto')).cookie })).status, 403);
  for (const u of ['ana', 'lucia']) {
    const r = await call('GET', 'report', { cookie: (await loginAs(u)).cookie });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const p = r.data.predios[0];
    assert.equal(p.code, 'VEO-01-00001'); assert.equal(p.broker_name, 'BETO'); assert.equal(p.images.length, 1);
    assert.ok(Array.isArray(p.next_requirements));
    assert.equal(p.telefono, undefined); assert.equal(p.email, undefined); assert.equal(p.propietario, undefined);
  }
});

test('bootstrap nunca expone password_hash', async () => {
  await addUser('ana', 'admin'); await addUser('beto', 'broker');
  const { boot } = await loginAs('ana');
  assert.ok(!JSON.stringify(boot.data).includes('password_hash'));
  assert.ok(!JSON.stringify(boot.data).includes('scrypt$'));
});

// ── CSRF / origen ───────────────────────────────────────────────
test('escrituras exigen token CSRF y origen propio', async () => {
  await addUser('ana', 'admin');
  const { cookie, csrf } = await loginAs('ana');
  const body = { alias: 'X', corridor_id: 1, lat: 25.6, lng: -100.3 };
  assert.equal((await call('POST', 'predios', { cookie, body })).status, 403);
  assert.equal((await call('POST', 'predios', { cookie, csrf, body, origin: 'https://malo.com' })).status, 403);
  assert.equal((await call('POST', 'predios', { cookie, csrf, body })).status, 200);
});

// ── Permisos por rol ────────────────────────────────────────────
test('broker sólo ve y edita sus predios', async () => {
  await addUser('ana', 'admin'); const beto = await addUser('beto', 'broker'); const caro = await addUser('caro', 'broker');
  db.veo_predios.push({ id: 1, code: 'VEO-01-00001', alias: 'De Beto', broker_id: beto.id, created_by: 1, active: true, phase: 'BUSQUEDA_FACTIBILIDAD' },
                      { id: 2, code: 'VEO-01-00002', alias: 'De Caro', broker_id: caro.id, created_by: 1, active: true, phase: 'BUSQUEDA_FACTIBILIDAD' });
  const { cookie, csrf, boot } = await loginAs('beto');
  assert.deepEqual(boot.data.predios.map(p => p.id), [1]);
  const q = lastQueries.find(x => x.name === 'veo_predios' && x.params.broker_id);
  assert.ok(q, 'la consulta de predios del broker debe filtrarse en la base');
  assert.equal((await call('GET', 'predios/2', { cookie })).status, 404);
  assert.equal((await call('PATCH', 'predios/2', { cookie, csrf, body: { alias: 'robado' } })).status, 404);
  assert.equal((await call('PATCH', 'predios/1', { cookie, csrf, body: { alias: 'ok' } })).status, 200);
});

test('On Hold: el broker bloquea los suyos con motivo; sólo el administrador desbloquea', async () => {
  const ana = await addUser('ana', 'admin'); const beto = await addUser('beto', 'broker'); const caro = await addUser('caro', 'broker');
  db.veo_predios.push({ id: 1, code: 'VEO-01-00001', alias: 'De Beto', broker_id: beto.id, created_by: 1, active: true, phase: 'SEGUIMIENTO' },
                      { id: 2, code: 'VEO-01-00002', alias: 'De Caro', broker_id: caro.id, created_by: 1, active: true, phase: 'SEGUIMIENTO' });
  const b = await loginAs('beto');
  // Motivo obligatorio
  assert.equal((await call('POST', 'predios/1/on-hold', { cookie: b.cookie, csrf: b.csrf, body: { on_hold: true, reason: 'no' } })).status, 400);
  // El broker no puede tocar un predio ajeno
  assert.equal((await call('POST', 'predios/2/on-hold', { cookie: b.cookie, csrf: b.csrf, body: { on_hold: true, reason: 'motivo válido' } })).status, 404);
  // Bloquea el propio con motivo
  const puso = await call('POST', 'predios/1/on-hold', { cookie: b.cookie, csrf: b.csrf, body: { on_hold: true, reason: 'En pausa por permiso municipal' } });
  assert.equal(puso.status, 200);
  const p1 = db.veo_predios.find(p => p.id === 1);
  assert.equal(p1.on_hold, true);
  assert.equal(p1.on_hold_reason, 'En pausa por permiso municipal');
  assert.equal(p1.on_hold_by, beto.id);
  assert.ok(p1.on_hold_at);
  // El broker NO puede desbloquear
  assert.equal((await call('POST', 'predios/1/on-hold', { cookie: b.cookie, csrf: b.csrf, body: { on_hold: false } })).status, 403);
  assert.equal(db.veo_predios.find(p => p.id === 1).on_hold, true);
  // El administrador sí
  const a = await loginAs('ana');
  const quito = await call('POST', 'predios/1/on-hold', { cookie: a.cookie, csrf: a.csrf, body: { on_hold: false } });
  assert.equal(quito.status, 200);
  const p1b = db.veo_predios.find(p => p.id === 1);
  assert.equal(p1b.on_hold, false);
  assert.equal(p1b.on_hold_reason, null);
  assert.equal(p1b.on_hold_by, null);
});

test('On Hold congela el predio: no se edita, borra ni agrega hasta quitarlo', async () => {
  const ana = await addUser('ana', 'admin'); const beto = await addUser('beto', 'broker');
  db.veo_predios.push({ id: 1, code: 'VEO-01-00001', alias: 'Pausado', broker_id: beto.id, created_by: 1, active: true, phase: 'SEGUIMIENTO', on_hold: true, on_hold_reason: 'pausa', on_hold_by: beto.id });
  db.veo_documents.push({ id: 1, predio_id: 1, doc_type: 'foto', storage_path: '1/a.jpg', original_filename: 'a.jpg' });
  const b = await loginAs('beto');
  // Todas las mutaciones quedan bloqueadas con 423 mientras está On Hold (incluso para el broker dueño)
  assert.equal((await call('PATCH', 'predios/1', { cookie: b.cookie, csrf: b.csrf, body: { alias: 'nuevo' } })).status, 423);
  assert.equal((await call('POST', 'predios/1/comments', { cookie: b.cookie, csrf: b.csrf, body: { body: 'nota' } })).status, 423);
  assert.equal((await call('POST', 'predios/1/documents/sign', { cookie: b.cookie, csrf: b.csrf, body: { doc_type: 'foto', original_filename: 'x.jpg', size_bytes: 10 } })).status, 423);
  assert.equal((await call('POST', 'predios/1/request', { cookie: b.cookie, csrf: b.csrf, body: {} })).status, 423);
  assert.equal((await call('DELETE', 'documents/1', { cookie: b.cookie, csrf: b.csrf, body: {} })).status, 423);
  // El administrador tampoco puede editar mientras siga On Hold
  const a = await loginAs('ana');
  assert.equal((await call('PATCH', 'predios/1', { cookie: a.cookie, csrf: a.csrf, body: { alias: 'admin edita' } })).status, 423);
  // Tras quitar el On Hold, se puede editar de nuevo
  assert.equal((await call('POST', 'predios/1/on-hold', { cookie: a.cookie, csrf: a.csrf, body: { on_hold: false } })).status, 200);
  assert.equal((await call('PATCH', 'predios/1', { cookie: a.cookie, csrf: a.csrf, body: { alias: 'admin edita' } })).status, 200);
});

test('Cancelar: el broker cancela los suyos con motivo; sólo el administrador reactiva; congela el predio', async () => {
  const ana = await addUser('ana', 'admin'); const beto = await addUser('beto', 'broker'); const caro = await addUser('caro', 'broker');
  db.veo_predios.push({ id: 1, code: 'VEO-01-00001', alias: 'De Beto', broker_id: beto.id, created_by: 1, active: true, phase: 'SEGUIMIENTO' },
                      { id: 2, code: 'VEO-01-00002', alias: 'De Caro', broker_id: caro.id, created_by: 1, active: true, phase: 'SEGUIMIENTO' });
  const b = await loginAs('beto');
  // Motivo obligatorio y no puede cancelar un predio ajeno
  assert.equal((await call('POST', 'predios/1/cancelar', { cookie: b.cookie, csrf: b.csrf, body: { cancelled: true, reason: 'no' } })).status, 400);
  assert.equal((await call('POST', 'predios/2/cancelar', { cookie: b.cookie, csrf: b.csrf, body: { cancelled: true, reason: 'motivo válido' } })).status, 404);
  // Cancela el propio con motivo
  assert.equal((await call('POST', 'predios/1/cancelar', { cookie: b.cookie, csrf: b.csrf, body: { cancelled: true, reason: 'El cliente desistió del proyecto' } })).status, 200);
  const p1 = db.veo_predios.find(p => p.id === 1);
  assert.equal(p1.cancelled, true);
  assert.equal(p1.cancelled_reason, 'El cliente desistió del proyecto');
  assert.equal(p1.cancelled_by, beto.id);
  // Congelado: ninguna mutación procede mientras siga cancelado
  assert.equal((await call('PATCH', 'predios/1', { cookie: b.cookie, csrf: b.csrf, body: { alias: 'x' } })).status, 423);
  assert.equal((await call('POST', 'predios/1/comments', { cookie: b.cookie, csrf: b.csrf, body: { body: 'nota' } })).status, 423);
  // El broker NO puede reactivar
  assert.equal((await call('POST', 'predios/1/cancelar', { cookie: b.cookie, csrf: b.csrf, body: { cancelled: false } })).status, 403);
  // El administrador sí reactiva y entonces se puede editar
  const a = await loginAs('ana');
  assert.equal((await call('POST', 'predios/1/cancelar', { cookie: a.cookie, csrf: a.csrf, body: { cancelled: false } })).status, 200);
  const p1b = db.veo_predios.find(p => p.id === 1);
  assert.equal(p1b.cancelled, false);
  assert.equal(p1b.cancelled_reason, null);
  assert.equal((await call('PATCH', 'predios/1', { cookie: a.cookie, csrf: a.csrf, body: { alias: 'reactivado' } })).status, 200);
});

test('al reasignar un predio, el broker que lo creó pierde el acceso', async () => {
  await addUser('ana', 'admin'); const beto = await addUser('beto', 'broker'); const caro = await addUser('caro', 'broker');
  // Beto lo registró, pero hoy está asignado a Caro
  db.veo_predios.push({ id: 1, code: 'VEO-01-00001', alias: 'Reasignado', broker_id: caro.id, created_by: beto.id, active: true, phase: 'BUSQUEDA_FACTIBILIDAD', propietario: 'Dueño', telefono: '8110000000' });
  const b = await loginAs('beto');
  assert.deepEqual(b.boot.data.predios.map(p => p.id), []);
  assert.equal((await call('GET', 'predios/1', { cookie: b.cookie })).status, 404);
  assert.equal((await call('PATCH', 'predios/1', { cookie: b.cookie, csrf: b.csrf, body: { telefono: 'x' } })).status, 404);
  assert.equal((await call('POST', 'predios/1/comments', { cookie: b.cookie, csrf: b.csrf, body: { body: 'hola' } })).status, 404);
  const c = await loginAs('caro');
  assert.deepEqual(c.boot.data.predios.map(p => p.id), [1]);
});

test('predio registrado por broker queda a su nombre y no ve a otros brokers', async () => {
  await addUser('ana', 'admin'); const beto = await addUser('beto', 'broker'); const caro = await addUser('caro', 'broker');
  const { cookie, csrf, boot } = await loginAs('beto');
  assert.deepEqual(boot.data.users.map(u => u.id), [beto.id], 'el broker sólo recibe su propia cuenta');
  const r = await call('POST', 'predios', { cookie, csrf, body: { alias: 'Para Caro', corridor_id: 1, lat: 25.67, lng: -100.31, broker_id: caro.id } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(db.veo_predios.find(p => p.alias === 'Para Caro').broker_id, beto.id, 'se ignora el broker enviado');
  const r2 = await call('POST', 'predios', { cookie, csrf, body: { alias: 'Sin broker', corridor_id: 1, lat: 25.67, lng: -100.31, broker_id: null } });
  assert.equal(db.veo_predios.find(p => p.id === r2.data.id).broker_id, beto.id);
  assert.equal((await call('PATCH', `predios/${r2.data.id}`, { cookie, csrf, body: { alias: 'Sin broker', broker_id: caro.id } })).status, 200);
  assert.equal(db.veo_predios.find(p => p.id === r2.data.id).broker_id, beto.id, 'el broker no puede reasignar');
  const admin = await loginAs('ana');
  assert.ok(admin.boot.data.users.length >= 3, 'supervisión sigue viendo a todo el equipo');
});

test('nuevo predio no se marca como verificado y ya no existe la revalidación', async () => {
  await addUser('beto', 'broker');
  const { cookie, csrf } = await loginAs('beto');
  const r = await call('POST', 'predios', { cookie, csrf, body: { alias: 'Nuevo', corridor_id: 1, lat: 25.67, lng: -100.31 } });
  assert.equal(r.status, 200);
  assert.equal(db.veo_predios[0].geo_status, undefined);
  assert.equal((await call('POST', 'predios/1/geo/revalidate', { cookie, csrf, body: {} })).status, 404);
});

test('contraseñas: temporal desde 4 caracteres; la personal desde 7', async () => {
  await addUser('ana', 'admin');
  const a = await loginAs('ana');
  assert.equal((await call('POST', 'users', { ...a, body: { username: 'corta', password: '123' } })).status, 400);
  assert.equal((await call('POST', 'me/password', { ...a, body: { current_password: 'clave-segura-123', new_password: '123456' } })).status, 400, 'la contraseña personal sigue pidiendo 7');
  assert.equal((await call('POST', 'users', { ...a, body: { username: 'siete', password: '1234567' } })).status, 200);
  const r = await call('POST', 'me/password', { ...a, body: { current_password: 'clave-segura-123', new_password: 'abc1234' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
});

test('foto de fase 1 se acepta sin georreferencia; si trae GPS se guarda', async () => {
  const beto = await addUser('beto', 'broker');
  db.veo_predios.push({ id: 1, code: 'VEO-01-00001', alias: 'Foto', broker_id: beto.id, created_by: beto.id, active: true, phase: 'BUSQUEDA_FACTIBILIDAD', corridor_id: 1 });
  const { cookie, csrf } = await loginAs('beto');
  const sinGps = await call('POST', 'predios/1/documents/complete', { cookie, csrf, body: { doc_type: 'foto', storage_path: '1/abc-foto.jpg', original_filename: 'foto.jpg' } });
  assert.equal(sinGps.status, 200, JSON.stringify(sinGps.data));
  assert.equal(db.veo_documents[0].geo_lat, undefined);
  const conGps = await call('POST', 'predios/1/documents/complete', { cookie, csrf, body: { doc_type: 'foto', storage_path: '1/def-foto.jpg', original_filename: 'foto2.jpg', geo_lat: 25.67, geo_lng: -100.31, geo_source: 'exif' } });
  assert.equal(conGps.status, 200, JSON.stringify(conGps.data));
  assert.equal(db.veo_documents[1].geo_lat, 25.67);
});

test('los archivos se renombran según lo solicitado (foto_predio_1, recibo_predial_1…)', async () => {
  const beto = await addUser('beto', 'broker');
  db.veo_predios.push({ id: 1, code: 'VEO-01-00001', alias: 'Nombres', broker_id: beto.id, created_by: beto.id, active: true, phase: 'BUSQUEDA_FACTIBILIDAD', corridor_id: 1 });
  const { cookie, csrf } = await loginAs('beto');
  const up = (doc_type, f) => call('POST', 'predios/1/documents/complete', { cookie, csrf, body: { doc_type, storage_path: `1/${f}`, original_filename: f } });
  assert.equal((await up('foto', 'WhatsApp Image 2026-11-18 at 10.15.32.jpeg')).status, 200);
  await up('foto', 'IMG-20261118-WA0007.JPG');
  await up('predial', 'WhatsApp Image 2026-11-18 at 11.00.00.png');
  await up('operacion', 'VID-20261118-WA0001.mp4');
  assert.deepEqual(db.veo_documents.map(d => d.original_filename), ['foto_predio_1.jpg', 'foto_predio_2.jpg', 'recibo_predial_1.png', 'operacion_1.mp4']);
  const sign = await call('POST', 'predios/1/documents/sign', { cookie, csrf, body: { doc_type: 'foto', original_filename: 'WhatsApp Image.jpeg', size_bytes: 1000 } });
  assert.doesNotMatch(sign.data.storage_path || '', /WhatsApp/);
});

test('fase 1 → contacto: el video con dron es opcional', async () => {
  const beto = await addUser('beto', 'broker');
  db.veo_predios.push({ id: 1, code: 'VEO-01-00001', alias: 'Sin dron', broker_id: beto.id, created_by: beto.id, active: true, phase: 'BUSQUEDA_FACTIBILIDAD', corridor_id: 1, lat: 25.67, lng: -100.31, score: 80, dron_url: null });
  db.veo_documents.push({ id: 1, predio_id: 1, doc_type: 'foto', storage_path: '1/f.jpg' }, { id: 2, predio_id: 1, doc_type: 'satelital', storage_path: '1/s.png' });
  const { cookie, csrf } = await loginAs('beto');
  const det = await call('GET', 'predios/1', { cookie });
  assert.ok(!det.data.next_requirements.some(x => /dron/i.test(x.label)), 'el dron no debe aparecer como requisito');
  const r = await call('POST', 'predios/1/request', { cookie, csrf, body: {} });
  assert.equal(r.status, 200, JSON.stringify(r.data));
});

test('fase 5 EN OPERACIÓN: exige expediente de cierre completo; luego fotos/videos de operación sólo con desbloqueo', async () => {
  await addUser('ana', 'admin'); const beto = await addUser('beto', 'broker');
  db.veo_predios.push({ id: 1, code: 'VEO-02-00001', alias: 'Cerrado', broker_id: beto.id, created_by: beto.id, active: true, phase: 'CIERRE', corridor_id: 2, lat: 25.6, lng: -100.2, score: 80, permiso_status: 'en_tramite', clausula_condicional: true });
  const b = await loginAs('beto');
  // Sin expediente completo no se puede solicitar
  let det = await call('GET', 'predios/1', { cookie: b.cookie });
  assert.ok(det.data.next_requirements.length > 0);
  assert.equal((await call('POST', 'predios/1/request', { ...b, body: {} })).status, 400);
  // Expediente completo: contrato, estudios, permiso municipal y permiso autorizado
  // Mecánica de suelos y documento de permiso municipal son opcionales: no se adjuntan y aun así se puede avanzar
  for (const [i, t] of ['contrato', 'memoria_calculo', 'factibilidad_electrica', 'programa_obra'].entries())
    db.veo_documents.push({ id: i + 1, predio_id: 1, doc_type: t, storage_path: `1/${t}.pdf` });
  // Falta el permiso autorizado: todavía no se puede solicitar
  det = await call('GET', 'predios/1', { cookie: b.cookie });
  assert.deepEqual(det.data.next_requirements.filter(x => !x.done).map(x => x.label), ['Permiso municipal autorizado']);
  assert.ok(det.data.next_requirements.some(x => x.label === 'Evidencia de programa de obra' && x.done));
  db.veo_predios[0].permiso_status = 'autorizado';
  assert.equal((await call('POST', 'predios/1/request', { ...b, body: {} })).status, 200);
  const a = await loginAs('ana');
  const r = db.veo_requests[0];
  r.status = 'pendiente'; // el Supabase simulado no aplica el valor por defecto de la columna
  assert.equal(r.to_phase, 'EN_OPERACION');
  assert.equal((await call('POST', `requests/${r.id}/resolve`, { ...a, body: { decision: 'aprobada' } })).status, 200);
  assert.equal(db.veo_predios[0].phase, 'EN_OPERACION');
  // En operación: no hay fase siguiente; el expediente queda bloqueado y las fotos/videos de
  // operación se suben tras desbloquear con credenciales del administrador.
  det = await call('GET', 'predios/1', { cookie: b.cookie });
  assert.deepEqual(det.data.next_requirements, []);
  assert.equal(det.data.readiness.complete, true);
  assert.equal(det.data.locked, true);
  assert.equal((await call('POST', 'predios/1/request', { ...b, body: {} })).status, 400);
  const body = { doc_type: 'operacion', storage_path: '1/x-sitio.mp4', original_filename: 'sitio.mp4' };
  assert.equal((await call('POST', 'predios/1/documents/complete', { ...b, body })).status, 423);
  const un = await call('POST', 'predios/1/unlock', { ...b, body: { username: 'ana', password: 'clave-segura-123' } });
  assert.equal(un.status, 200, JSON.stringify(un.data));
  const up = await call('POST', 'predios/1/documents/complete', { ...b, body, extra: { 'x-veo-unlock': un.data.token } });
  assert.equal(up.status, 200, JSON.stringify(up.data));
});

test('calificación: sin compatibilidad urbana; tráfico pesa 45%', async () => {
  const beto = await addUser('beto', 'broker');
  db.veo_predios.push({ id: 1, code: 'VEO-01-00001', alias: 'Score', broker_id: beto.id, created_by: beto.id, active: true, phase: 'BUSQUEDA_FACTIBILIDAD', corridor_id: 1 });
  const b = await loginAs('beto');
  assert.equal(b.boot.data.weights.urbana, undefined);
  assert.equal(Object.values(b.boot.data.weights).reduce((x, y) => x + y, 0), 100);
  const solo = await call('PATCH', 'predios/1', { ...b, body: { ratings_json: JSON.stringify({ flujo: 5 }) } });
  assert.equal(solo.status, 200); assert.equal(db.veo_predios[0].score, 45);
  const todo = await call('PATCH', 'predios/1', { ...b, body: { ratings_json: JSON.stringify({ flujo: 5, visibilidad: 5, electrica: 5, propietario: 5, comercial: 5, urbana: 5 }) } });
  assert.equal(todo.status, 200); assert.equal(db.veo_predios[0].score, 100);
});

test('rechazar cambio de fase exige motivo y lo registra en la bitácora', async () => {
  await addUser('ana', 'admin'); const beto = await addUser('beto', 'broker');
  db.veo_predios.push({ id: 1, code: 'VEO-01-00001', alias: 'Rechazo', broker_id: beto.id, created_by: beto.id, active: true, phase: 'BUSQUEDA_FACTIBILIDAD', corridor_id: 1 });
  db.veo_requests.push({ id: 1, predio_id: 1, from_phase: 'BUSQUEDA_FACTIBILIDAD', to_phase: 'PRIMER_CONTACTO', status: 'pendiente' });
  const a = await loginAs('ana');
  assert.equal((await call('POST', 'requests/1/resolve', { ...a, body: { decision: 'rechazada' } })).status, 400);
  assert.equal((await call('POST', 'requests/1/resolve', { ...a, body: { decision: 'rechazada', review_note: '   ' } })).status, 400);
  assert.equal(db.veo_requests[0].status, 'pendiente');
  const ok = await call('POST', 'requests/1/resolve', { ...a, body: { decision: 'rechazada', review_note: 'Falta la captura satelital' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(db.veo_requests[0].status, 'rechazada');
  assert.equal(db.veo_requests[0].review_note, 'Falta la captura satelital');
  assert.equal(db.veo_predios[0].phase, 'BUSQUEDA_FACTIBILIDAD');
  const log = db.veo_activity.find(x => x.kind === 'fase');
  assert.match(log.detail, /Rechazó el avance a Primer contacto\. Motivo: Falta la captura satelital/);
  assert.equal(log.predio_id, 1);
});

test('permiso municipal: se puede marcar Autorizado sin adjuntar el documento', async () => {
  await addUser('ana', 'admin');
  db.veo_predios.push({ id: 1, code: 'VEO-01-00001', alias: 'Permiso', broker_id: null, created_by: 1, active: true, phase: 'CIERRE', corridor_id: 1 });
  const a = await loginAs('ana');
  const r = await call('PATCH', 'predios/1', { ...a, body: { permiso_status: 'autorizado' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(db.veo_predios[0].permiso_status, 'autorizado');
  const det = await call('GET', 'predios/1', { cookie: a.cookie });
  assert.ok(!det.data.readiness.items.some(x => /documento de permiso/i.test(x.label)));
});

test('fase 2 → 3 exige el recibo de pago del predial', async () => {
  const beto = await addUser('beto', 'broker');
  db.veo_predios.push({ id: 1, code: 'VEO-01-00001', alias: 'Predial', broker_id: beto.id, created_by: beto.id, active: true, phase: 'PRIMER_CONTACTO', corridor_id: 1,
    propietario: 'Dueño', telefono: '8110000000', fecha_contacto: '2026-11-16', interes: 'interesado' });
  const b = await loginAs('beto');
  let det = await call('GET', 'predios/1', { cookie: b.cookie });
  const req = det.data.next_requirements.find(x => /predial/i.test(x.label));
  assert.ok(req && !req.done, 'el recibo del predial debe aparecer como requisito pendiente');
  assert.equal((await call('POST', 'predios/1/request', { ...b, body: {} })).status, 400);
  const up = await call('POST', 'predios/1/documents/complete', { ...b, body: { doc_type: 'predial', storage_path: '1/x-predial.pdf', original_filename: 'predial.pdf' } });
  assert.equal(up.status, 200, JSON.stringify(up.data));
  det = await call('GET', 'predios/1', { cookie: b.cookie });
  assert.ok(det.data.next_requirements.every(x => x.done));
  assert.equal((await call('POST', 'predios/1/request', { ...b, body: {} })).status, 200);
});

test('miniaturas: se registran por foto y el mapa las usa; el original no cambia', async () => {
  const beto = await addUser('beto', 'broker'); const caro = await addUser('caro', 'broker');
  db.veo_predios.push({ id: 1, code: 'VEO-01-00001', alias: 'Foto', broker_id: beto.id, created_by: beto.id, active: true, phase: 'EN_OPERACION', corridor_id: 1 });
  db.veo_documents.push({ id: 1, predio_id: 1, doc_type: 'foto', storage_path: '1/a-foto.jpg', original_filename: 'foto_predio_1.jpg' },
                        { id: 2, predio_id: 1, doc_type: 'contrato', storage_path: '1/b-contrato.pdf', original_filename: 'contrato_1.pdf' });
  const b = await loginAs('beto');
  assert.equal(b.boot.data.predios[0].media[0].thumb, false);
  const s1 = await call('POST', 'documents/1/thumb/sign', { ...b, body: {} });
  assert.equal(s1.status, 200, 'se permite aunque el predio esté bloqueado en operación: es sólo una miniatura');
  assert.equal(s1.data.thumb_path, 'thumbs/1/1.jpg');
  assert.equal((await call('POST', 'documents/1/thumb/complete', { ...b, body: {} })).status, 200);
  assert.equal(db.veo_documents[0].thumb_path, 'thumbs/1/1.jpg'); assert.equal(db.veo_documents[0].storage_path, '1/a-foto.jpg');
  assert.equal((await call('POST', 'documents/2/thumb/sign', { ...b, body: {} })).status, 400, 'un PDF no lleva miniatura');
  const c = await loginAs('caro');
  assert.equal((await call('POST', 'documents/1/thumb/sign', { ...c, body: {} })).status, 404, 'otro broker no ve el predio');
  const thumb = await call('GET', 'documents/1/content', { cookie: b.cookie, qs: { size: 'thumb' } });
  assert.equal(thumb.status, 302); assert.match(thumb.headers.location, /thumbs\/1\/1\.jpg/); assert.match(thumb.headers['cache-control'], /max-age=600/);
  const full = await call('GET', 'documents/1/content', { cookie: b.cookie });
  assert.match(full.headers.location, /1\/a-foto\.jpg/);
  assert.equal((await loginAs('beto')).boot.data.predios[0].media[0].thumb, true);
});

test('mapa: el pin muestra hasta 10 fotos, incluidas las HEIC de iPhone (al final)', async () => {
  const beto = await addUser('beto', 'broker');
  db.veo_predios.push({ id: 1, code: 'VEO-01-00001', alias: 'Muchas fotos', broker_id: beto.id, created_by: beto.id, active: true, phase: 'BUSQUEDA_FACTIBILIDAD', corridor_id: 1 });
  let id = 0; const doc = (f, t = 'foto') => db.veo_documents.push({ id: ++id, predio_id: 1, doc_type: t, storage_path: `1/${f}`, original_filename: f });
  for (let i = 1; i <= 6; i++) doc(`foto_predio_${i}.heic`);
  for (let i = 1; i <= 6; i++) doc(`foto_${i}.jpg`);
  doc('recibo.jpg', 'predial');
  const { boot } = await loginAs('beto');
  const media = boot.data.predios[0].media;
  assert.equal(media.length, 10, 'máximo 10');
  assert.ok(media.slice(0, 6).every(m => m.name.endsWith('.jpg')), 'primero las que se ven en cualquier navegador');
  assert.equal(media.filter(m => m.name.endsWith('.heic')).length, 4);
  assert.ok(!media.some(m => m.name === 'recibo.jpg'), 'documentos que no son fotos no salen en el mapa');
});

test('mapa: en EN OPERACIÓN sólo fotos del predio y de operación; otras fases sin cambio', async () => {
  const beto = await addUser('beto', 'broker');
  db.veo_predios.push({ id: 1, code: 'VEO-01-00001', alias: 'Operando', broker_id: beto.id, created_by: beto.id, active: true, phase: 'EN_OPERACION', corridor_id: 1 },
                      { id: 2, code: 'VEO-01-00002', alias: 'Buscando', broker_id: beto.id, created_by: beto.id, active: true, phase: 'BUSQUEDA_FACTIBILIDAD', corridor_id: 1 });
  const geo = { geo_lat: 25.6, geo_lng: -100.3, geo_source: 'exif' };
  let id = 0; const doc = (predio_id, doc_type, f) => db.veo_documents.push({ id: ++id, predio_id, doc_type, storage_path: `${predio_id}/${f}`, original_filename: f, ...geo });
  doc(1, 'foto', 'predio.jpg'); doc(1, 'satelital', 'sat.png'); doc(1, 'dron', 'dron.mp4'); doc(1, 'operacion', 'pantalla.jpg'); doc(1, 'operacion', 'noche.mp4');
  doc(2, 'foto', 'p2.jpg'); doc(2, 'satelital', 's2.png');
  const { boot } = await loginAs('beto');
  const p1 = boot.data.predios.find(p => p.id === 1), p2 = boot.data.predios.find(p => p.id === 2);
  assert.deepEqual(p1.media.map(m => m.name).sort(), ['noche.mp4', 'pantalla.jpg', 'predio.jpg']);
  assert.deepEqual(p2.media.map(m => m.name).sort(), ['p2.jpg', 's2.png']);
  assert.deepEqual(boot.data.photos.filter(f => f.predio_id === 1).map(f => f.filename).sort(), ['noche.mp4', 'pantalla.jpg', 'predio.jpg']);
});

test('sólo admin crea usuarios; broker no exporta CSV', async () => {
  await addUser('ana', 'admin'); await addUser('beto', 'broker');
  const b = await loginAs('beto');
  assert.equal((await call('POST', 'users', { ...b, body: { username: 'nuevo', password: 'clave-segura-123' } })).status, 403);
  assert.equal((await call('GET', 'export.csv', { cookie: b.cookie })).status, 403);
  const a = await loginAs('ana');
  assert.equal((await call('POST', 'users', { ...a, body: { username: 'nuevo', password: 'clave-segura-123' } })).status, 200);
});

test('rol DG tiene los mismos privilegios que admin', async () => {
  await addUser('dir', 'dg'); const beto = await addUser('beto', 'broker');
  db.veo_predios.push({ id: 1, code: 'VEO-01-00001', alias: 'Operando', broker_id: beto.id, created_by: beto.id, active: true, phase: 'EN_OPERACION', corridor_id: 1 });
  const d = await loginAs('dir');
  assert.ok(d.boot.data.users.length >= 2, 've a todo el equipo');
  const nuevo = await call('POST', 'users', { ...d, body: { username: 'nuevo', password: 'clave-segura-123', role: 'dg' } });
  assert.equal(nuevo.status, 200, 'gestiona credenciales y crea otro DG');
  assert.equal((await call('GET', 'export.csv', { cookie: d.cookie })).status, 200);
  assert.equal((await call('GET', 'report', { cookie: d.cookie })).status, 200);
  const b = await loginAs('beto');
  const ok = await call('POST', 'predios/1/unlock', { cookie: b.cookie, csrf: b.csrf, body: { username: 'dir', password: 'clave-segura-123' } });
  assert.equal(ok.status, 200, 'sus credenciales desbloquean predios en operación');
  assert.equal((await call('DELETE', 'predios/1', { ...d, body: { confirmation_code: 'VEO-01-00001' }, extra: { 'x-veo-unlock': (await call('POST', 'predios/1/unlock', { ...d, body: { username: 'dir', password: 'clave-segura-123' } })).data.token } })).status, 200, 'puede eliminar predios');
});

test('contraseña temporal puede ser sólo números (mínimo 4)', async () => {
  await addUser('ana', 'admin');
  const a = await loginAs('ana');
  assert.equal((await call('POST', 'users', { ...a, body: { username: 'corto', password: '123' } })).status, 400);
  const r = await call('POST', 'users', { ...a, body: { username: 'pin', password: '4821' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const p = await loginAs('pin', '4821');
  assert.equal(p.boot.data.must_change_password, true, 'debe cambiarla al ingresar');
});

test('usuario puede ser un nombre con espacios y acentos', async () => {
  await addUser('ana', 'admin');
  const a = await loginAs('ana');
  const r = await call('POST', 'users', { ...a, body: { username: '  Juan   Pérez ', password: '1234' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok(db.veo_users.some(u => u.username === 'juan pérez'));
  const l = await call('POST', 'login', { body: { username: 'JUAN PÉREZ', password: '1234' } });
  assert.equal(l.status, 200, 'entra sin importar mayúsculas ni espacios extra');
  assert.equal((await call('POST', 'users', { ...a, body: { username: 'a<b>c', password: '1234' } })).status, 400);
});

test('admin ve qué cuentas están bloqueadas por intentos fallidos y puede desbloquearlas', async () => {
  await addUser('ana', 'admin'); await addUser('beto', 'broker');
  rpcLocks['u:beto'] = 600;
  const a = await loginAs('ana');
  const beto = a.boot.data.users.find(u => u.username === 'beto');
  assert.equal(beto.login_locked_s, 600, 'el admin ve el bloqueo');
  assert.ok(!JSON.stringify(a.boot.data.users).includes('password_hash'));
  const b2 = await call('POST', `users/${beto.id}/unlock-login`, { ...a, body: {} });
  assert.equal(b2.status, 200, JSON.stringify(b2.data));
  assert.ok(lastQueries.some(q => q.name === 'rpc/veo_login_reset'), 'se limpia el bloqueo');
  assert.ok(db.veo_activity.some(x => /Desbloqueó el acceso de beto/.test(x.detail)));
  delete rpcLocks['u:beto'];
  const b = await loginAs('beto');
  assert.equal((await call('POST', `users/${beto.id}/unlock-login`, { ...b, body: {} })).status, 403, 'un broker no puede');
  assert.equal(b.boot.data.users[0].login_locked_s, undefined);
});

test('CSV neutraliza fórmulas de Excel', async () => {
  await addUser('ana', 'admin');
  db.veo_predios.push({ id: 1, code: 'VEO-01-00001', alias: '=HYPERLINK("http://x")', propietario: '+52 81', active: true });
  const { cookie } = await loginAs('ana');
  const r = await call('GET', 'export.csv', { cookie });
  assert.equal(r.status, 200);
  assert.ok(r.data.includes(`"'=HYPERLINK(""http://x"")"`));
  assert.ok(r.data.includes(`"'+52 81"`));
});

test('docs_count y pending_count por predio', async () => {
  await addUser('ana', 'admin');
  db.veo_predios.push({ id: 1, code: 'A', alias: 'a', active: true }, { id: 2, code: 'B', alias: 'b', active: true });
  db.veo_documents.push({ id: 1, predio_id: 1, doc_type: 'otro', storage_path: '1/a' }, { id: 2, predio_id: 1, doc_type: 'otro', storage_path: '1/b' });
  db.veo_requests.push({ id: 1, predio_id: 2, status: 'pendiente' }, { id: 2, predio_id: 2, status: 'aprobada' });
  const { boot } = await loginAs('ana');
  const byId = Object.fromEntries(boot.data.predios.map(p => [p.id, p]));
  assert.equal(byId[1].docs_count, 2); assert.equal(byId[1].pending_count, 0);
  assert.equal(byId[2].docs_count, 0); assert.equal(byId[2].pending_count, 1);
});

test('ruta desconocida da 404 y no existe endpoint de diagnóstico', async () => {
  const fs = require('node:fs'), path = require('node:path');
  assert.equal(fs.existsSync(path.join(__dirname, '..', 'api', 'verificar_supabase.js')), false);
  await addUser('ana', 'admin');
  const { cookie } = await loginAs('ana');
  assert.equal((await call('GET', 'no-existe', { cookie })).status, 404);
});

test('límite de escrituras responde 429 con Retry-After', async () => {
  const ana = await addUser('ana', 'admin');
  const { cookie, csrf } = await loginAs('ana');
  rpcLocks['escritura:' + ana.id] = 45;
  const r = await call('POST', 'predios', { cookie, csrf, body: { alias: 'X', corridor_id: 1, lat: 25.6, lng: -100.3 } });
  assert.equal(r.status, 429); assert.equal(r.headers['retry-after'], '45');
  assert.equal((await call('GET', 'bootstrap', { cookie })).status, 200, 'las lecturas no se limitan');
  const ws = lastQueries.filter(q => q.name === 'rpc/veo_login_fail');
  assert.ok(ws.length > 0);
});

// ── Traductor a SQL para PostgreSQL directo (DigitalOcean) ──────────────
test('pgrest: traduce consultas a SQL parametrizado sin concatenar valores', () => {
  const { build } = require('../lib/pgrest.js');
  let q = build('veo_predios', { query: { select: '*', active: 'eq.true', broker_id: 'eq.7', order: 'updated_at.desc', limit: 3000 } });
  assert.equal(q.text, 'select * from "veo_predios" where "active" = $1 and "broker_id" = $2 order by "updated_at" desc limit 3000');
  assert.deepEqual(q.values, ['true', '7']);
  q = build('veo_users', { query: { username: "eq.x' or 1=1 --" } });
  assert.deepEqual(q.values, ["x' or 1=1 --"]); assert.ok(!q.text.includes('1=1'), 'el valor nunca entra al SQL');
  q = build('veo_users', { method: 'POST', data: { username: 'a', role: 'broker' } });
  assert.equal(q.text, 'insert into "veo_users" ("username", "role") values ($1, $2) returning *');
  q = build('veo_users', { method: 'PATCH', query: { id: 'eq.3' }, data: { active: false } });
  assert.equal(q.text, 'update "veo_users" set "active" = $1 where "id" = $2 returning *');
  q = build('rpc/veo_login_fail', { method: 'POST', data: { p_key: 'u:x', p_max: 5, p_window_s: 900, p_lock_s: 900 } });
  assert.equal(q.mode, 'scalar'); assert.match(q.text, /^select "veo_login_fail"\("p_key" => \$1/);
  assert.throws(() => build('pg_shadow', {}), /no permitida/);
  assert.throws(() => build('veo_users', { query: { 'id;drop table x': 'eq.1' } }), /inválido/);
  assert.throws(() => build('veo_users', { query: { order: 'id;drop' } }), /inválido/);
  assert.throws(() => build('veo_users', { method: 'DELETE', query: {} }), /sin filtro/);
  assert.throws(() => build('veo_users', { method: 'PATCH', query: {}, data: { active: false } }), /sin filtro/);
  assert.throws(() => build('rpc/pg_sleep', { method: 'POST', data: {} }), /no permitida/);
});
test('pgrest: sin DATABASE_URL se sigue usando Supabase', () => {
  const { enabled } = require('../lib/pgrest.js');
  const prev = process.env.DATABASE_URL; delete process.env.DATABASE_URL; assert.equal(enabled(), false);
  process.env.DATABASE_URL = 'postgres://u:p@h:1/db'; assert.equal(enabled(), true);
  process.env.VEO_DB_PROVIDER = 'supabase'; assert.equal(enabled(), false);
  delete process.env.VEO_DB_PROVIDER; if (prev === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = prev;
});

// ── Cámaras Hikvision en vivo ─────────────────────────────────────
test('cámaras: sólo Administrador y DG; flujo token → streamtoken → ezopen sin filtrar llaves', async () => {
  resetDb();
  const hik = require('../lib/hikconnect.js'); hik._reset();
  const KEY = 'APPKEY-prueba-123', SECRET = 'SECRETO-prueba-456', CODE = 'cOdE77';
  Object.assign(process.env, { HIKCONNECT_APP_KEY: KEY, HIKCONNECT_APP_SECRET: SECRET, HIKCONNECT_DEVICE_CODES: `GK9770536:${CODE},GK9770568:otro9` });
  const calls = []; const prev = global.fetch;
  global.fetch = async (url, opts = {}) => {
    const u = new URL(url);
    if (u.hostname === 'iusopen.ezvizlife.com') { calls.push({ ezviz: u.pathname + u.search, method: opts.method, headers: opts.headers || {}, body: opts.body }); return { ok: true, status: 200, headers: new Map([['content-type', 'application/json']]), arrayBuffer: async () => new TextEncoder().encode('{"code":"200","data":{"url":"x"}}').buffer }; }
    if (!u.hostname.endsWith('hikcentralconnect.com')) return prev(url, opts);
    calls.push({ path: u.pathname, headers: opts.headers || {}, body: opts.body ? JSON.parse(opts.body) : null });
    const ok = data => ({ ok: true, status: 200, json: async () => ({ errorCode: '0', data }) });
    if (u.pathname.endsWith('/token/get')) return ok({ accessToken: 'AT-1', expireTime: Math.floor(Date.now() / 1000) + 7 * 86400, areaDomain: 'https://ius.hikcentralconnect.com' });
    if (u.pathname.endsWith('/streamtoken/get')) return ok({ appToken: 'ST-1', streamAreaDomain: 'https://iusopen.ezvizlife.com', expireTime: Date.now() + 7 * 864e5 });
    if (u.pathname.endsWith('/live/address/get')) return ok({ url: `ezopen://${CODE}@open.ys7.com/GK9770536/4.live` });
    return { ok: false, status: 404, json: async () => ({ errorCode: 'X' }) };
  };
  try {
    await addUser('ana', 'admin'); await addUser('dir', 'dg'); await addUser('sup', 'supervisor'); await addUser('tec', 'tecnico'); await addUser('beto', 'broker'); await addUser('lucia', 'legal');
    const a = await loginAs('ana');
    assert.equal(a.boot.data.cameras.length, 4);
    assert.ok(!JSON.stringify(a.boot.data.cameras).includes('GK977'), 'la lista no expone series de NVR');
    assert.deepEqual(a.boot.data.cameras[0].info, { brillo: 95, player: { estado: 'En Operación' }, procesador: { estado: 'Sin Alarma' }, potencia: null }, 'datos de prueba por pantalla; la potencia sólo es real (sin lectura = null, nunca los 19 kW de prueba)');
    { const sv = await loginAs('sup'); assert.equal(sv.boot.data.cameras.length, 4, 'el Supervisor también ve las cámaras'); }
    { const tc = await loginAs('tec'); assert.equal(tc.boot.data.cameras.length, 4, 'el Técnico también ve las cámaras');
      assert.equal((await call('GET', 'camera/ruiz-cortines-oriente', { cookie: tc.cookie })).status, 200, 'el Técnico abre el video'); }
    for (const u of ['beto', 'lucia']) {
      const s = await loginAs(u); assert.equal(s.boot.data.cameras, undefined, u);
      assert.equal((await call('GET', 'camera/ruiz-cortines-oriente', { cookie: s.cookie })).status, 403, u);
    }
    assert.equal((await call('GET', 'camera/ruiz-cortines-oriente')).status, 401, 'sin sesión no hay video');
    const d = await loginAs('dir');
    const r = await call('GET', 'camera/ruiz-cortines-oriente', { cookie: d.cookie, qs: { quality: 'main' } });
    assert.equal(r.status, 200); assert.equal(r.data.source, 'live'); assert.equal(r.data.streamToken, 'ST-1');
    assert.match(r.data.url, /^ezopen:\/\//); assert.equal(r.data.quality, 'main');
    const body = JSON.stringify(r.data); assert.ok(!body.includes(KEY) && !body.includes(SECRET) && !body.includes('AT-1'), 'nunca llegan las llaves ni el accessToken');
    const live = calls.findLast(c => c.path.endsWith('/live/address/get'));
    assert.deepEqual([live.body.deviceSerial, live.body.channelNo, live.body.protocol, live.body.quality, live.body.code], ['GK9770536', 4, 1, 1, CODE]);
    assert.equal(live.headers.Token, 'AT-1');
    await call('GET', 'camera/abraham-lincoln-poniente', { cookie: d.cookie });
    assert.equal(calls.filter(c => c.path.endsWith('/token/get')).length, 1, 'token en caché');
    assert.equal((await call('GET', 'camera/no-existe', { cookie: d.cookie })).status, 404);
    // Intermediario REST de EZVIZ (el certificado de su API no lo acepta Chrome).
    const px = await call('POST', 'ezviz/api/lapp/live/url/ezopen', { cookie: d.cookie, body: { accessToken: 'ST-1', deviceSerial: 'GK9770536' }, extra: { 'content-type': 'application/x-www-form-urlencoded', deviceserial: 'GK9770536', cookie: d.cookie }, qs: { a: '1' } });
    assert.equal(px.status, 200, JSON.stringify(px.data)); assert.equal(px.data.code, '200');
    const fwd = calls.find(c => c.ezviz && c.ezviz.startsWith('/api/lapp/live/url/ezopen'));
    assert.equal(fwd.ezviz, '/api/lapp/live/url/ezopen?a=1'); assert.equal(fwd.body, 'accessToken=ST-1&deviceSerial=GK9770536');
    assert.equal(fwd.headers.deviceserial, 'GK9770536'); assert.equal(fwd.headers.cookie, undefined, 'nunca se reenvían cookies de VEO');
    assert.equal((await call('GET', 'ezviz/api/otra/cosa', { cookie: d.cookie })).status, 404, 'sólo rutas lapp/service');
    assert.equal((await call('GET', 'ezviz/api/lapp/x', { cookie: (await loginAs('beto')).cookie })).status, 403, 'broker no');
    assert.equal((await call('GET', 'ezviz/api/lapp/x')).status, 401, 'sin sesión no hay intermediario');
    // Errores: se enmascaran llaves y códigos.
    assert.equal(hik.redact(`fallo ${SECRET} ${KEY} ezopen://${CODE}@x code=${CODE}`).includes(SECRET), false);
    assert.ok(!hik.redact(`ezopen://${CODE}@host`).includes(CODE));
  } finally {
    global.fetch = prev; hik._reset();
    for (const k of ['HIKCONNECT_APP_KEY', 'HIKCONNECT_APP_SECRET', 'HIKCONNECT_DEVICE_CODES']) delete process.env[k];
  }
});
test('cámaras: sin variables configuradas no aparecen', async () => {
  resetDb(); await addUser('ana', 'admin');
  const a = await loginAs('ana'); assert.equal(a.boot.data.cameras, undefined);
  assert.equal((await call('GET', 'camera/ruiz-cortines-oriente', { cookie: a.cookie })).status, 503);
});

// ── Archivos en DigitalOcean Spaces ──────────────────────────────
test('spaces: subir, verificar tamaño, ver y borrar usan el Space con URL firmadas (sin Supabase Storage)', async () => {
  resetDb();
  Object.assign(process.env, { SPACES_ACCESS_KEY_ID: 'DO00PRUEBA', SPACES_SECRET_ACCESS_KEY: 'secreto-prueba', SPACES_BUCKET: 'dooh-media', SPACES_REGION: 'nyc3', SPACES_PREFIX: 'veo/' });
  const prev = global.fetch, calls = [];
  global.fetch = async (url, opts = {}) => {
    const u = new URL(url);
    if (u.hostname === 'dooh-media.nyc3.digitaloceanspaces.com') {
      calls.push({ method: opts.method || 'GET', path: decodeURIComponent(u.pathname), auth: (opts.headers || {}).Authorization || '' });
      return { ok: true, status: 200, headers: new Map([['content-length', '2048']]), text: async () => '' };
    }
    if (u.pathname.startsWith('/storage/v1/')) throw new Error('No debe usarse Supabase Storage');
    return prev(url, opts);
  };
  try {
    const beto = await addUser('beto', 'broker');
    db.veo_predios.push({ id: 1, code: 'VEO-01-00001', alias: 'Sitio', broker_id: beto.id, created_by: beto.id, active: true, phase: 'BUSQUEDA_FACTIBILIDAD', corridor_id: 1 });
    const b = await loginAs('beto');
    const s = await call('POST', 'predios/1/documents/sign', { ...b, body: { doc_type: 'foto', original_filename: 'foto.jpg', size_bytes: 2048 } });
    assert.equal(s.status, 200, JSON.stringify(s.data));
    const up = new URL(s.data.url);
    assert.equal(up.hostname, 'dooh-media.nyc3.digitaloceanspaces.com');
    assert.ok(decodeURIComponent(up.pathname).startsWith('/veo/1/'), 'bajo el prefijo veo/');
    assert.ok(up.searchParams.get('X-Amz-Signature') && up.searchParams.get('X-Amz-Expires') === '900');
    assert.ok(!s.data.url.includes('secreto-prueba'), 'la llave secreta nunca sale del servidor');
    const c = await call('POST', 'predios/1/documents/complete', { ...b, body: { doc_type: 'foto', storage_path: s.data.storage_path, original_filename: 'foto.jpg' } });
    assert.equal(c.status, 200, JSON.stringify(c.data));
    assert.ok(calls.some(x => x.method === 'HEAD' && x.path === '/veo/' + s.data.storage_path && x.auth.startsWith('AWS4-HMAC-SHA256')));
    const v = await call('GET', `documents/${c.data.id}/content`, { cookie: b.cookie });
    assert.equal(v.status, 302); assert.match(v.headers.location, /^https:\/\/dooh-media\.nyc3\.digitaloceanspaces\.com\/veo\/1\/.*X-Amz-Signature=/);
    const d = await call('DELETE', `documents/${c.data.id}`, { ...b });
    assert.ok(d.status < 300, JSON.stringify(d.data));
    assert.ok(calls.some(x => x.method === 'DELETE' && x.path === '/veo/' + s.data.storage_path));
  } finally {
    global.fetch = prev;
    for (const k of ['SPACES_ACCESS_KEY_ID', 'SPACES_SECRET_ACCESS_KEY', 'SPACES_BUCKET', 'SPACES_REGION', 'SPACES_PREFIX']) delete process.env[k];
  }
});

// ── Pauta de Navori por pantalla ─────────────────────────────────
test('navori: día en curso, sin Default media; VENTA y FILLER por pantalla con spots y slots', async () => {
  const pgrest = require('../lib/pgrest.js'), navori = require('../lib/navori.js');
  assert.match(navori.SQL, /America\/Monterrey/); assert.match(navori.SQL, /max\(a\.impressions\)/, 'cada creativo se cuenta una vez'); assert.equal(navori.CAPACIDAD_SLOTS, 6480); assert.match(navori.SQL, /<> 'default media'/); assert.doesNotMatch(navori.SQL, /- \$1/);
  navori._reset();
  navori._src.db = { enabled: () => true, raw: async sql => /as fecha/.test(sql) ? [{ fecha: '2026-12-01', sincronizado: '2026-12-02T01:14:27Z' }] : [
      { g: 'RC_ORI', tipo: 'venta', c: 'CNCI', spots: '301', slots: '301' },
      { g: 'RC_ORI', tipo: 'venta', c: 'JULIO ZEPEDA', spots: '101', slots: '202' },
      { g: 'RC_ORI', tipo: 'filler', c: 'INFO7', spots: '4085', slots: '9428' },
      { g: 'LIN_PON', tipo: 'filler', c: 'VEO', spots: '627', slots: '1568' }] };
  try {
    const p = await navori.pauta();
    assert.deepEqual(p.periodo, { fecha: '2026-12-01', actualizado: '2026-12-02T01:14:27Z' });
    assert.deepEqual(p.pantallas.RC_ORI.venta, [{ cliente: 'CNCI', spots: 301, slots: 301 }, { cliente: 'JULIO ZEPEDA', spots: 101, slots: 202 }]);
    assert.deepEqual(p.pantallas.RC_ORI.filler, [{ cliente: 'INFO7', spots: 4085, slots: 9428 }]);
    assert.deepEqual(p.pantallas.LIN_PON, { venta: [], filler: [{ cliente: 'VEO', spots: 627, slots: 1568 }] });
    // /api/pauta: sólo Admin/DG y por id de cámara
    resetDb(); await addUser('ana', 'admin'); await addUser('sup', 'supervisor'); await addUser('lucia', 'legal');
    const a = await loginAs('ana'); const r = await call('GET', 'pauta', { cookie: a.cookie });
    assert.equal(r.status, 200); assert.deepEqual(r.data.pantallas['ruiz-cortines-oriente'].filler, [{ cliente: 'INFO7', spots: 4085, slots: 9428 }]);
    assert.deepEqual(r.data.pantallas['abraham-lincoln-oriente'], { venta: [], filler: [] }); assert.equal(r.data.capacidad, 6480);
    assert.equal((await call('GET', 'pauta', { cookie: (await loginAs('sup')).cookie })).status, 200, 'supervisor sí');
    await addUser('tec', 'tecnico'); assert.equal((await call('GET', 'pauta', { cookie: (await loginAs('tec')).cookie })).status, 200, 'técnico sí');
    assert.equal((await call('GET', 'pauta', { cookie: (await loginAs('lucia')).cookie })).status, 403, 'legal no');
  } finally { navori._src.db = pgrest; navori._reset(); }
});

test('telemetría: la vista de Operación relee VNNOX cada minuto (Admin, Supervisión y Técnico)', async () => {
  const vn = require('../lib/vnnox.js'), prev = { k: process.env.VNNOX_APP_KEY, s: process.env.VNNOX_APP_SECRET }, d0 = { ...vn._deps };
  let t = Date.parse('2026-12-21T18:00:00Z'), temp = 57, n = 0;
  process.env.VNNOX_APP_KEY = 'k'; process.env.VNNOX_APP_SECRET = 's'; vn._reset();
  Object.assign(vn._deps, { now: () => t, dormir: async () => {}, fetch: async url => { n++; return { ok: true, status: 200, json: async () => url.includes('/player/list') ? { rows: [{ sn: '25C23A000004426', onlineStatus: 1 }] }
    : url.includes('/screen/list') ? { items: [{ sn: '25C23A000004426-00', status: 1, brightness: 80 }] } : { value: [{ sn: '25C23A000004426', receivingCard: { monitor: [{ status: true, temperature: String(temp) }], alarm: [] } }] } }; } });
  try {
    resetDb(); await addUser('ana', 'admin'); await addUser('lucia', 'legal');
    const a = await loginAs('ana'), pide = () => call('GET', 'telemetria', { cookie: a.cookie });
    let r = await pide(); assert.equal(r.status, 200);
    assert.equal(r.data.pantallas['ruiz-cortines-oriente'].brillo, 80);
    assert.equal(r.data.pantallas['ruiz-cortines-oriente'].temperatura.max, 57);
    assert.deepEqual([r.data.pantallas['ruiz-cortines-oriente'].tarjetas.ok, r.data.pantallas['ruiz-cortines-oriente'].tarjetas.total], [1, 1], 'tarjetas y temperatura en sus propios campos');
    assert.equal(r.data.pantallas['ruiz-cortines-oriente'].telemetria.fuente, 'VNNOX');
    temp = 61; t += 30000; r = await pide(); assert.equal(r.data.pantallas['ruiz-cortines-oriente'].temperatura.max, 57, 'dentro del minuto, la misma lectura');
    t += 30000; r = await pide(); assert.equal(r.data.pantallas['ruiz-cortines-oriente'].temperatura.max, 61, 'al minuto, la lectura nueva');
    assert.equal(n, 6);
    assert.equal((await call('GET', 'telemetria', { cookie: (await loginAs('lucia')).cookie })).status, 403, 'legal no');
  } finally {
    Object.assign(vn._deps, d0); vn._reset();
    for (const [k, v] of [['VNNOX_APP_KEY', prev.k], ['VNNOX_APP_SECRET', prev.s]]) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

// ── Dashboard de venta (app externa) ──────────────────────────────
test('dashboard de venta: VEO inicia sesión, sirve la página con regreso y sólo reenvía sus rutas (Admin/DG)', async () => {
  resetDb();
  const vd = require('../lib/ventadash.js'); vd._reset();
  Object.assign(process.env, { DASHBOARD_VENTA_USER: 'analytics', DASHBOARD_VENTA_PASSWORD: 'clave-secreta-xyz', DASHBOARD_VENTA_URL: 'https://dash.example.workers.dev' });
  const prev = global.fetch, seen = [];
  global.fetch = async (url, opts = {}) => {
    const u = new URL(url);
    if (u.hostname !== 'dash.example.workers.dev') return prev(url, opts);
    seen.push({ path: u.pathname + u.search, method: opts.method || 'GET', cookie: (opts.headers || {}).Cookie, body: opts.body ? String(opts.body) : '' });
    const H = (o) => ({ get: k => o[k.toLowerCase()] ?? null, getSetCookie: () => o['set-cookie'] ? [o['set-cookie']] : [] });
    if (u.pathname === '/login') return { status: 303, ok: false, headers: H({ location: '/', 'set-cookie': '__Host-veo=SESION1; Path=/; Secure; HttpOnly' }), text: async () => '' };
    if (u.pathname === '/') return { status: 200, ok: true, headers: H({ 'content-type': 'text/html' }), text: async () => "<html><body><script>fetch('/api/inventory');fetch('/api/analytics/dashboard?'+q)</script></body></html>" };
    return { status: 200, ok: true, headers: H({ 'content-type': 'application/json' }), arrayBuffer: async () => new TextEncoder().encode('{"ok":true}').buffer };
  };
  try {
    await addUser('ana', 'admin'); await addUser('sup', 'supervisor'); await addUser('tec', 'tecnico'); await addUser('lucia', 'legal');
    const a = await loginAs('ana');
    const pg = await call('GET', 'venta', { cookie: a.cookie });
    assert.equal(pg.status, 200); assert.match(pg.headers['content-type'], /text\/html/);
    assert.ok(pg.data.includes("'/api/venta/api/inventory'") && pg.data.includes("'/api/venta/api/analytics/dashboard?'"), 'rutas reescritas');
    assert.ok(pg.data.includes('REGRESAR A VEO') && pg.data.includes('/?vista=operacion'), 'botón de regreso');
    assert.ok(!pg.data.includes('clave-secreta-xyz') && !pg.data.includes('SESION1'), 'ni contraseña ni cookie llegan al navegador');
    const login = seen.find(x => x.path === '/login'); assert.match(login.body, /username=analytics/);
    assert.equal(seen.find(x => x.path === '/').cookie, '__Host-veo=SESION1');
    assert.equal((await call('GET', 'venta/api/analytics/dashboard', { cookie: a.cookie, qs: { from: '2026-12-01', to: '2026-12-01' } })).status, 200);
    assert.ok(seen.some(x => x.path === '/api/analytics/dashboard?from=2026-12-01&to=2026-12-01'));
    const put = await call('PUT', 'venta/api/inventory', { cookie: a.cookie, body: { version: 1, state: {} } });
    assert.equal(put.status, 200); assert.equal(seen.at(-1).method, 'PUT'); assert.equal(seen.at(-1).body, '{"version":1,"state":{}}');
    assert.equal((await call('GET', 'venta/api/otra', { cookie: a.cookie })).status, 404, 'sólo rutas del dashboard');
    assert.equal((await call('PUT', 'predios/1', { cookie: a.cookie, csrf: a.csrf, body: {} })).status, 405, 'PUT sólo para el dashboard');
    assert.equal((await call('GET', 'venta', { cookie: (await loginAs('sup')).cookie })).status, 200, 'supervisor sí');
    assert.equal((await call('GET', 'venta', { cookie: (await loginAs('tec')).cookie })).status, 200, 'técnico sí');
    const s = await loginAs('lucia'); const deny = await call('GET', 'venta', { cookie: s.cookie });
    assert.equal(deny.status, 302); assert.equal(deny.headers.location, '/?vista=operacion');
    const anon = await call('GET', 'venta'); assert.equal(anon.status, 302, 'sin sesión regresa a VEO');
  } finally {
    global.fetch = prev; vd._reset();
    for (const k of ['DASHBOARD_VENTA_USER', 'DASHBOARD_VENTA_PASSWORD', 'DASHBOARD_VENTA_URL']) delete process.env[k];
  }
});

test('predio en operación (sólo lectura): se pueden VER sus documentos sin desbloquear, pero no borrarlos', async () => {
  resetDb();
  const beto = await addUser('beto', 'broker');
  db.veo_predios.push({ id: 1, code: 'VEO-11-00011', alias: 'CNCI', broker_id: beto.id, created_by: beto.id, active: true, phase: 'EN_OPERACION', corridor_id: 11 });
  db.veo_documents.push({ id: 7, predio_id: 1, doc_type: 'permiso_municipal', storage_path: '1/permiso.pdf', original_filename: 'permiso_municipal_1.pdf', size_bytes: 1000 });
  const b = await loginAs('beto');
  const v = await call('GET', 'documents/7/content', { cookie: b.cookie });
  assert.equal(v.status, 302, 'ver documento en sólo lectura');
  assert.equal((await call('DELETE', 'documents/7', { cookie: b.cookie, csrf: b.csrf })).status, 423, 'borrar sigue bloqueado');
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'public', 'assets', 'crm.js'), 'utf8');
  assert.match(src, /const keep=new Set\(\[[^\]]*'view-doc'/, 'el botón VER no se apaga en sólo lectura');
});

test('reporte: cada foto trae liga directa firmada (sin redirección) para la presentación', async () => {
  resetDb();
  Object.assign(process.env, { SPACES_ACCESS_KEY_ID: 'DO00PRUEBA', SPACES_SECRET_ACCESS_KEY: 'secreto-prueba', SPACES_BUCKET: 'dooh-media', SPACES_REGION: 'nyc3', SPACES_PREFIX: 'veo/' });
  try {
    await addUser('ana', 'admin');
    db.veo_predios.push({ id: 6, code: 'VEO-06-00015', alias: 'Morones Prieto', active: true, phase: 'BUSQUEDA_FACTIBILIDAD', corridor_id: 6 });
    db.veo_documents.push({ id: 30, predio_id: 6, doc_type: 'foto', storage_path: '6/a-foto.jpg', thumb_path: 'thumbs/6/30.jpg', original_filename: 'foto_predio_1.jpg' });
    const a = await loginAs('ana'); const r = await call('GET', 'report', { cookie: a.cookie });
    assert.equal(r.status, 200);
    const img = r.data.predios.find(p => p.id === 6).images[0];
    assert.match(img.url, /^https:\/\/dooh-media\.nyc3\.digitaloceanspaces\.com\/veo\/thumbs\/6\/30\.jpg\?.*X-Amz-Expires=3600/);
    assert.equal(img.path, undefined, 'no se expone la ruta interna');
    assert.ok(!r.data.predios.some(p => JSON.stringify(p).includes('secreto-prueba')));
  } finally { for (const k of ['SPACES_ACCESS_KEY_ID', 'SPACES_SECRET_ACCESS_KEY', 'SPACES_BUCKET', 'SPACES_REGION', 'SPACES_PREFIX']) delete process.env[k]; }
});

// ── Agente de monitoreo (resumen diario por correo) ─────────────
// Por omisión la lectura está completa (corte de las 23:59 y pauta de hoy en las dos pantallas), así que el envío
// diario sale. `corte: false` simula que no hay corte; `hoy: null` que Navori no responde la pauta de hoy.
const CORTE_OK = [
  { pantalla: 'LIN_ORI', horas: 17, sincronizado: '2026-12-09T05:00:00Z', capturado_at: '2026-12-09T05:59:00Z', clientes: [{ tipo: 'venta', cliente: 'BEBIDAS MUNDIALES', spots: 500, slots: 500 }, { tipo: 'filler', cliente: 'INFO7', spots: 3000, slots: 7000 }] },
  { pantalla: 'RC_ORI', horas: 3, sincronizado: '2026-12-09T05:00:00Z', capturado_at: '2026-12-09T05:59:01Z', clientes: [{ tipo: 'filler', cliente: 'VEO', spots: 900, slots: 1000 }] },
];
const HOY_OK = { periodo: { actualizado: '2026-12-09T13:58:00Z' }, pantallas: {
  LIN_ORI: { venta: [{ cliente: 'BEBIDAS MUNDIALES', spots: 20, slots: 20 }], filler: [{ cliente: 'INFO7', spots: 90, slots: 200 }] },
  RC_ORI: { venta: [], filler: [{ cliente: 'VEO', spots: 30, slots: 30 }] } } };
function agenteFalso({ camaraCaida = false, corte = CORTE_OK, hoy = HOY_OK, appDest = null, antier = null, actividad = null, prediosExtra = [] } = {}) {
  const ag = require('../lib/agente.js'), prev = { ...ag._src }, enviados = [];
  const ahora = new Date('2026-12-09T14:00:00Z');
  // LIN_ORI: sobrecupo (7,500 de 6,480 slots). RC_ORI: sólo 3 h reproducidas (posible pantalla apagada).
  const pantallas = [{ pantalla: 'LIN_ORI', horas: 17, sincronizado: '2026-12-09T05:00:00Z' }, { pantalla: 'RC_ORI', horas: 3, sincronizado: '2026-12-09T05:00:00Z' }];
  const clientes = [
    { pantalla: 'LIN_ORI', tipo: 'venta', cliente: 'BEBIDAS MUNDIALES', spots: 500, slots: 500 },
    { pantalla: 'LIN_ORI', tipo: 'filler', cliente: 'INFO7', spots: 3000, slots: 7000 },
    { pantalla: 'RC_ORI', tipo: 'filler', cliente: 'VEO', spots: 900, slots: 1000 },
  ];
  const consultas = [];
  const pdfCalls = { n: 0 }; // cuántas veces se "generó" el PDF del reporte
  const envios = new Map(); // candado idempotente simulado: fecha -> { fecha, para, resend_id }
  const llaves = new Set(); // Idempotency-Key ya usadas en el Resend falso
  const revisiones = new Map(); // revisión previa simulada: fecha -> { estado, resend_id }
  Object.assign(ag._src, {
    now: () => ahora,
    db: { raw: async (sql, vals) => {
      // Candado del envío diario (veo_agente_envios).
      if (sql.includes('insert into veo_agente_envios') && sql.includes('do nothing')) {
        if (envios.has(vals[0])) return [];
        envios.set(vals[0], { fecha: vals[0], para: null, resend_id: null });
        return [{ fecha: vals[0] }];
      }
      // Retomar un candado vencido (fila sin resend_id de un intento que murió). `vencido: true` lo simula.
      if (sql.includes('update veo_agente_envios')) {
        const row = envios.get(vals[0]);
        if (row && row.resend_id == null && row.vencido) { row.vencido = false; return [{ fecha: vals[0] }]; }
        return [];
      }
      if (sql.includes('select resend_id from veo_agente_envios')) { const row = envios.get(vals[0]); return row ? [row] : []; }
      if (sql.includes('insert into veo_agente_envios') && sql.includes('do update')) {
        envios.set(vals[0], { fecha: vals[0], para: vals[1], resend_id: vals[2] });
        return [];
      }
      if (sql.includes('delete from veo_agente_envios')) {
        const row = envios.get(vals[0]);
        if (row && row.resend_id == null) envios.delete(vals[0]);
        return [];
      }
      // Revisión previa (veo_agente_revisiones) y quién recibe sus avisos.
      if (sql.includes('select estado from veo_agente_revisiones')) { const row = revisiones.get(vals[0]); return row ? [row] : []; }
      if (sql.includes('insert into veo_agente_revisiones')) { revisiones.set(vals[0], { estado: vals[1], resend_id: vals[2] ?? revisiones.get(vals[0])?.resend_id ?? null }); return []; }
      if (sql.includes('revision_previa = true')) return (appDest || []).filter(d => d.revision_previa);
      if (sql.includes('aviso_admin = true')) return (appDest || []).filter(d => d.aviso_admin);
      if (sql.includes('recorridos = true')) return (appDest || []).filter(d => d.recorridos);
      if (sql.includes('from veo_agente_destinatarios')) return appDest || [];
      if (sql.includes('veo_navori_cierre')) { if (!corte) throw Object.assign(new Error('relation "veo_navori_cierre" does not exist'), { code: '42P01' }); return corte; }
      if (sql.includes('navori_sync_log')) return [{ ultimo_ok: '2026-12-09T04:37:00Z', fallas: 0, error: null }];
      if (sql.includes('vendidos_dia')) return antier || [];
      if (sql.includes('as cliente')) { consultas.push(vals); return clientes; }
      if (sql.includes('as sincronizado')) { consultas.push(vals); return pantallas; }
      if (sql.includes('as ayer')) return [{ ayer: '2026-12-08' }];
      if (sql.includes('from veo_predios')) return [
        { id: 1, code: 'VEO-11-00011', alias: 'CNCI <b>', phase: 'EN_OPERACION', permiso_status: 'autorizado', clausula_condicional: true, broker_id: 2, broker: 'BETO', ultimo_movimiento: '2026-11-01T00:00:00Z', docs: ['contrato', 'memoria_calculo', 'factibilidad_electrica'] },
        { id: 2, code: 'VEO-06-00015', alias: 'Morones', phase: 'PRIMER_CONTACTO', permiso_status: 'rechazado', clausula_condicional: false, broker_id: null, broker: null, ultimo_movimiento: '2026-11-20T00:00:00Z', docs: [] },
        ...prediosExtra,
      ];
      if (sql.includes('from veo_activity')) return actividad || [{ kind: 'alta', detail: 'Nuevo predio VEO-06-00015', user_name: 'BETO', created_at: '2026-12-09T01:00:00Z', code: 'VEO-06-00015', alias: 'Morones' }];
      if (sql.includes('from veo_requests')) return [{ code: 'VEO-06-00015', alias: 'Morones', from_phase: 'PRIMER_CONTACTO', to_phase: 'SEGUIMIENTO', requester_name: 'BETO', created_at: '2026-12-05T14:00:00Z' }];
      throw new Error('consulta inesperada');
    } },
    hik: { configured: () => true, cameraList: () => [{ id: 'lincoln-oriente', site: 'Av. Lincoln', view: 'Oriente', navori: 'LIN_ORI' }, { id: 'rc-oriente', site: 'Av. Ruiz Cortines', view: 'Oriente', navori: 'RC_ORI' }],
      getCameraStream: async id => ({ source: camaraCaida && id === 'rc-oriente' ? 'error' : 'live' }) },
    // Imita a Resend: una Idempotency-Key repetida no vuelve a mandar el correo (409 invalid_idempotent_request).
    fetch: async (url, init) => {
      const k = init.headers['Idempotency-Key'];
      if (k && llaves.has(k)) return { ok: false, status: 409, json: async () => ({ name: 'invalid_idempotent_request', message: 'ya usada' }) };
      if (k) llaves.add(k);
      enviados.push({ url, init, body: JSON.parse(init.body) }); return { ok: true, status: 200, json: async () => ({ id: 'correo-1' }) };
    },
    reportePdf: async () => { pdfCalls.n++; return Buffer.from('%PDF-FAKE'); },
    dormir: async () => {},
    navori: { pauta: async () => hoy },
  });
  return { ag, enviados, consultas, envios, llaves, pdfCalls, revisiones, restaurar: () => Object.assign(ag._src, prev) };
}

test('agente: detecta pantallas caídas, sobrecupo, cámara sin señal y pendientes del CRM', async () => {
  const { ag, consultas, restaurar } = agenteFalso({ camaraCaida: true, corte: false });
  try {
    const r = await ag.reporte();
    assert.deepEqual(consultas, [['2026-12-08'], ['2026-12-08']], 'Navori se consulta del día de ayer');
    const t = r.alertas.map(a => `${a.nivel}|${a.area}|${a.texto}`).join('\n');
    assert.match(t, /alta\|Pantallas\|RC_ORI: ayer sólo reprodujo 3 h/);
    assert.match(t, /media\|Pantallas\|LIN_ORI: programación al 116 %/);
    assert.match(t, /alta\|Cámaras\|Av\. Ruiz Cortines · Oriente/);
    assert.match(t, /alta\|Predios\|VEO-11-00011 .*EN OPERACIÓN con el expediente incompleto: falta Programa de obra/);
    assert.match(t, /alta\|Predios\|VEO-06-00015 Morones: el permiso municipal fue rechazado/);
    assert.match(t, /media\|Predios\|VEO-06-00015 Morones no tiene broker/);
    assert.match(t, /media\|CRM\|.*lleva 4 días sin respuesta/);
    assert.match(t, /media\|Pantallas\|No hay corte de las 23:59/, 'sin corte se avisa que es la lectura actual');
    assert.match(t, /media\|CRM\|1 predio lleva más de 14 días sin movimiento/, 'el predio en operación no cuenta como estancado');
    assert.equal(r.alertas[0].nivel, 'alta', 'urgentes primero');
    const h = ag.html(r);
    assert.ok(h.includes('CNCI &lt;b&gt;') && !h.includes('CNCI <b>'), 'el texto de los predios se escapa');
    const lin = r.pantallas.find(p => p.pantalla === 'LIN_ORI');
    assert.deepEqual([lin.totalVenta.slots, lin.totalFiller.slots, lin.usados, lin.libre, lin.pct], [500, 7000, 7500, 0, 116]);
    assert.ok(h.includes('BEBIDAS MUNDIALES') && h.includes('Total VENTA') && h.includes('Total FILLER'), 'clientes de venta y filler en el correo');
    assert.match(ag.texto(r), /VENTA · BEBIDAS MUNDIALES: 500 spots · 500 slots/);
    await ag.reporte('2026-12-01');
    assert.deepEqual(consultas.slice(-2), [['2026-12-01'], ['2026-12-01']], 'la vista previa puede pedir otro día');
  } finally { restaurar(); }
});

test('agente: más de 24 h reproducidas en un día se marca como dato no confiable, no como sobrecupo', () => {
  const ag = require('../lib/agente.js');
  const r = ag.analizar({ ayer: '2026-12-07', generado: '2026-12-08T14:00:00Z', camaras: null, sync: null, predios: [], actividad: [], solicitudes: [], errores: [],
    pantallas: [{ pantalla: 'LIN_ORI', horas: 34.9 }], clientes: [{ pantalla: 'LIN_ORI', tipo: 'filler', cliente: 'INFO7', spots: 9000, slots: 12504 }] });
  const t = r.alertas.map(a => a.texto).join('\n');
  assert.match(t, /más de 24 horas reproducidas en un día: LIN_ORI \(34\.9 h\)/);
  assert.doesNotMatch(t, /LIN_ORI: programación al/, 'no se reporta como sobrecupo');
  assert.ok(ag.html(r).includes('193 %</b> <span') && ag.html(r).includes('no confiable: 34.9 h'));
});

test('agente: la tarea programada exige CRON_SECRET y manda el correo con Resend', async () => {
  resetDb();
  const { enviados, restaurar } = agenteFalso();
  const prevEnv = { ...process.env };
  Object.assign(process.env, { CRON_SECRET: 'c'.repeat(32), RESEND_API_KEY: 're_prueba', VEO_AGENTE_PARA: 'dg@veo.mx, ventas@veo.mx' });
  try {
    assert.equal((await call('GET', 'agente/diario')).status, 401, 'sin secreto');
    assert.equal((await call('GET', 'agente/diario', { extra: { authorization: 'Bearer otro' } })).status, 401, 'secreto equivocado');
    const r = await call('GET', 'agente/diario', { extra: { authorization: 'Bearer ' + 'c'.repeat(32) } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(enviados.length, 1);
    const e = enviados[0];
    assert.equal(e.url, 'https://api.resend.com/emails');
    assert.equal(e.init.headers.Authorization, 'Bearer re_prueba');
    assert.deepEqual(e.body.to, ['dg@veo.mx', 'ventas@veo.mx']);
    assert.match(e.body.subject, /^VEO Territorios · Resumen del 9 dic · \d+ alertas/);
    assert.ok(e.body.html.includes('Resumen diario') && e.body.text.includes('ALERTAS'));
    delete process.env.CRON_SECRET;
    assert.equal((await call('GET', 'agente/diario', { extra: { authorization: 'Bearer ' } })).status, 401, 'sin CRON_SECRET configurado nunca corre');
  } finally { restaurar(); for (const k of ['CRON_SECRET', 'RESEND_API_KEY', 'VEO_AGENTE_PARA']) if (prevEnv[k] === undefined) delete process.env[k]; else process.env[k] = prevEnv[k]; }
});

test('agente: el disparador externo (AGENTE_TRIGGER_TOKEN) también autoriza /agente/diario', async () => {
  resetDb();
  const { enviados, restaurar } = agenteFalso();
  const prevEnv = { ...process.env };
  const tok = 't'.repeat(40);
  delete process.env.CRON_SECRET;
  Object.assign(process.env, { RESEND_API_KEY: 're_prueba', VEO_AGENTE_PARA: 'dg@veo.mx', AGENTE_TRIGGER_TOKEN: tok });
  try {
    assert.equal((await call('GET', 'agente/diario', { extra: { authorization: 'Bearer malo' } })).status, 401, 'token equivocado');
    const r = await call('GET', 'agente/diario', { extra: { authorization: 'Bearer ' + tok } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(enviados.length, 1, 'el disparador externo manda el correo');
  } finally { restaurar(); for (const k of ['CRON_SECRET', 'RESEND_API_KEY', 'VEO_AGENTE_PARA', 'AGENTE_TRIGGER_TOKEN']) if (prevEnv[k] === undefined) delete process.env[k]; else process.env[k] = prevEnv[k]; }
});

test('agente: candado idempotente — con dos disparadores sólo se envía una vez al día', async () => {
  resetDb();
  const { ag, enviados, envios, restaurar } = agenteFalso();
  const prevEnv = { ...process.env };
  Object.assign(process.env, { RESEND_API_KEY: 're_prueba', VEO_AGENTE_PARA: 'dg@veo.mx' });
  try {
    const a = await ag.diario();
    assert.equal(a.enviado.para, 1, 'el primer disparador manda el correo');
    assert.equal(enviados.length, 1);
    const b = await ag.diario();
    assert.ok(b.enviado.omitido, 'el segundo disparador del mismo día no duplica');
    assert.equal(enviados.length, 1, 'no se mandó un segundo correo');
    assert.equal(envios.size, 1, 'queda un solo registro del día');
  } finally { restaurar(); for (const k of ['RESEND_API_KEY', 'VEO_AGENTE_PARA']) if (prevEnv[k] === undefined) delete process.env[k]; else process.env[k] = prevEnv[k]; }
});

test('agente: «forzar» (enviar ahora) y «solo» (prueba) se saltan el candado', async () => {
  resetDb();
  const { ag, enviados, restaurar } = agenteFalso();
  const prevEnv = { ...process.env };
  Object.assign(process.env, { RESEND_API_KEY: 're_prueba', VEO_AGENTE_PARA: 'dg@veo.mx' });
  try {
    await ag.diario();
    assert.equal(enviados.length, 1);
    const f = await ag.diario({ forzar: true });
    assert.ok(!f.enviado.omitido, 'forzar no se omite');
    assert.equal(enviados.length, 2, 'forzar envía aunque el candado esté puesto');
    const s = await ag.diario({ solo: 'oscar@vantamedia.mx' });
    assert.equal(s.enviado.fuente, 'prueba');
    assert.equal(enviados.length, 3, 'la prueba también envía');
    assert.deepEqual(enviados[2].body.to, ['oscar@vantamedia.mx'], 'la prueba va sólo a ese correo');
  } finally { restaurar(); for (const k of ['RESEND_API_KEY', 'VEO_AGENTE_PARA']) if (prevEnv[k] === undefined) delete process.env[k]; else process.env[k] = prevEnv[k]; }
});

test('agente: adjunta el reporte ejecutivo (PDF) sólo a quien lo tiene activado, generándolo una vez', async () => {
  resetDb();
  const appDest = [
    { email: 'dg@veo.mx', nombre: 'Dani', activo: true, ver_alertas: true, ver_cierre: true, ver_hoy: true, ver_estatus: true, ver_crm: true, ver_predios: true, adj_reporte: true },
    { email: 'ops@veo.mx', nombre: '', activo: true, ver_alertas: true, ver_cierre: true, ver_hoy: true, ver_estatus: true, ver_crm: true, ver_predios: true, adj_reporte: false },
  ];
  const { ag, enviados, pdfCalls, restaurar } = agenteFalso({ appDest });
  const prevEnv = { ...process.env };
  Object.assign(process.env, { RESEND_API_KEY: 're_prueba', VEO_AGENTE_PARA: 'x@veo.mx' });
  try {
    const res = await ag.diario();
    assert.equal(res.enviado.para, 2);
    assert.equal(res.enviado.adjunto, true, 'hubo adjunto');
    assert.equal(pdfCalls.n, 1, 'el PDF se genera una sola vez para todos');
    const pdfAtt = e => (e.body.attachments || []).find(x => x.content_type === 'application/pdf');
    const dg = enviados.find(e => e.body.to[0] === 'dg@veo.mx'), ops = enviados.find(e => e.body.to[0] === 'ops@veo.mx');
    assert.ok(pdfAtt(dg), 'dg (activado) recibe el PDF');
    assert.ok(!pdfAtt(ops), 'ops (no activado) NO recibe el PDF');
    assert.match(pdfAtt(dg).filename, /^Reporte ejecutivo VEO .*\.pdf$/);
  } finally { restaurar(); for (const k of ['RESEND_API_KEY', 'VEO_AGENTE_PARA']) if (prevEnv[k] === undefined) delete process.env[k]; else process.env[k] = prevEnv[k]; }
});

test('agente: si la generación del PDF falla, el correo se manda igual sin adjunto', async () => {
  resetDb();
  const appDest = [{ email: 'dg@veo.mx', nombre: 'Dani', activo: true, ver_alertas: true, ver_cierre: true, ver_hoy: true, ver_estatus: true, ver_crm: true, ver_predios: true, adj_reporte: true }];
  const { ag, enviados, restaurar } = agenteFalso({ appDest });
  ag._src.reportePdf = async () => { throw new Error('chromium no disponible'); };
  const prevEnv = { ...process.env };
  Object.assign(process.env, { RESEND_API_KEY: 're_prueba', VEO_AGENTE_PARA: 'x@veo.mx' });
  try {
    const res = await ag.diario();
    assert.equal(res.enviado.para, 1);
    assert.equal(res.enviado.adjunto, false, 'sin adjunto porque falló');
    assert.equal(enviados.length, 1, 'el correo sí se manda');
    assert.ok(!(enviados[0].body.attachments || []).find(x => x.content_type === 'application/pdf'), 'no hay PDF adjunto');
  } finally { restaurar(); for (const k of ['RESEND_API_KEY', 'VEO_AGENTE_PARA']) if (prevEnv[k] === undefined) delete process.env[k]; else process.env[k] = prevEnv[k]; }
});

test('agente: si el envío falla, el candado se libera para que el otro disparador reintente', async () => {
  resetDb();
  const falso = agenteFalso();
  const { ag, enviados, envios, restaurar } = falso;
  const prevEnv = { ...process.env };
  Object.assign(process.env, { RESEND_API_KEY: 're_prueba', VEO_AGENTE_PARA: 'dg@veo.mx' });
  let falla = true;
  ag._src.fetch = async (url, init) => {
    if (falla) { falla = false; return { ok: false, status: 502, json: async () => ({ message: 'rechazado' }) }; }
    enviados.push({ url, init, body: JSON.parse(init.body) }); return { ok: true, status: 200, json: async () => ({ id: 'correo-1' }) };
  };
  try {
    await assert.rejects(() => ag.diario(), /Resend/, 'el primer intento falla en Resend');
    assert.equal(envios.size, 0, 'tras fallar, el candado queda liberado');
    const r = await ag.diario();
    assert.ok(!r.enviado.omitido);
    assert.equal(enviados.length, 1, 'el reintento sí manda el correo');
  } finally { restaurar(); for (const k of ['RESEND_API_KEY', 'VEO_AGENTE_PARA']) if (prevEnv[k] === undefined) delete process.env[k]; else process.env[k] = prevEnv[k]; }
});

const ENV_AGENTE = ['RESEND_API_KEY', 'VEO_AGENTE_PARA'];
const restaurarEnv = (prev, ks) => { for (const k of ks) if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; };
const DEST = (email, extra = {}) => ({ email, nombre: '', activo: true, ver_alertas: true, ver_cierre: true, ver_hoy: true, ver_estatus: true, ver_crm: true, ver_predios: true, adj_reporte: false, ...extra });

test('agente: antes de las 7:00 no corre; de 7:00 a 7:59 programa el correo en Resend para las 8:00:00 en punto', async () => {
  const appDest = [DEST('dg@veo.mx'), DEST('ops@veo.mx')];
  const { ag, enviados, envios, restaurar } = agenteFalso({ appDest });
  ag._src.now = () => new Date('2026-12-09T12:50:00Z'); // 6:50 Monterrey
  const prevEnv = { ...process.env };
  Object.assign(process.env, { RESEND_API_KEY: 're_prueba', VEO_AGENTE_PARA: 'x@veo.mx' });
  try {
    const r = await ag.diario();
    assert.equal(r.estado, 'temprano');
    assert.equal(enviados.length, 0, 'no se manda nada');
    assert.equal(envios.size, 0, 'el candado queda libre');
    ag._src.now = () => new Date('2026-12-09T13:41:00Z'); // 7:41: lo dispara el cron de Vercel de las 7
    const p = await ag.diario();
    assert.equal(p.estado, 'programado');
    assert.equal(enviados.length, 2, 'uno por destinatario');
    for (const e of enviados) {
      assert.equal(e.body.scheduled_at, '2026-12-09T14:00:00.000Z', 'Resend lo entrega a las 8:00:00 de Monterrey');
      assert.match(e.init.headers['Idempotency-Key'], /^veo-agente\/2026-12-09\//);
      assert.match(e.body.html, /08:00|8:00/, 'el encabezado dice la hora en que llega');
    }
    assert.match(envios.get('2026-12-09').resend_id, /^programado:/);
    // A las 8:00 llegan GitHub / el cron de respaldo: no se duplica.
    ag._src.now = () => new Date('2026-12-09T14:00:05Z');
    const otra = await ag.diario();
    assert.equal(otra.estado, 'ya_enviado');
    assert.match(otra.enviado.motivo, /programado/);
    assert.equal(enviados.length, 2);
  } finally { restaurar(); restaurarEnv(prevEnv, ENV_AGENTE); }
});

test('agente: a las 7:xx con la lectura incompleta NO programa nada; a las 8:00 sigue el flujo normal', async () => {
  const { ag, enviados, envios, restaurar } = agenteFalso({ hoy: VACIO });
  ag._src.now = () => new Date('2026-12-09T13:41:00Z');
  const prevEnv = { ...process.env };
  Object.assign(process.env, { RESEND_API_KEY: 're_prueba', VEO_AGENTE_PARA: 'dg@veo.mx' });
  try {
    assert.equal((await ag.diario()).estado, 'esperando_datos');
    assert.equal(enviados.length, 0);
    assert.equal(envios.size, 0, 'el candado queda libre para las 8:00');
    ag._src.navori = { _reset: () => {}, pauta: async () => HOY_OK };
    ag._src.now = () => new Date('2026-12-09T14:02:00Z');
    assert.equal((await ag.diario()).estado, 'enviado');
    assert.equal(enviados[0].body.scheduled_at, undefined, 'después de las 8:00 sale de inmediato');
  } finally { restaurar(); restaurarEnv(prevEnv, ENV_AGENTE); }
});

test('agente: la prueba va programada a 1 minuto (mismo camino que el envío de las 8:00)', async () => {
  const { ag, enviados, restaurar } = agenteFalso();
  const prevEnv = { ...process.env };
  Object.assign(process.env, { RESEND_API_KEY: 're_prueba', VEO_AGENTE_PARA: 'dg@veo.mx' });
  try {
    const r = await ag.diario({ solo: 'dg@veo.mx' });
    assert.equal(r.estado, 'enviado');
    assert.equal(enviados[0].body.scheduled_at, '2026-12-09T14:01:00.000Z');
    assert.deepEqual(enviados[0].body.to, ['dg@veo.mx']);
  } finally { restaurar(); restaurarEnv(prevEnv, ENV_AGENTE); }
});

test('agente: el estado distingue «ya_enviado» de «en_curso», y un candado vencido se retoma', async () => {
  const { ag, enviados, envios, restaurar } = agenteFalso();
  const prevEnv = { ...process.env };
  Object.assign(process.env, { RESEND_API_KEY: 're_prueba', VEO_AGENTE_PARA: 'dg@veo.mx' });
  try {
    // Otro intento tomó el candado hace un momento y sigue mandando.
    envios.set('2026-12-09', { fecha: '2026-12-09', para: null, resend_id: null });
    assert.equal((await ag.diario()).estado, 'en_curso');
    assert.equal(enviados.length, 0, 'no duplica mientras otro envía');
    // Ese intento murió (Vercel lo cortó): el candado vence y el siguiente intento lo retoma.
    envios.get('2026-12-09').vencido = true;
    const r = await ag.diario();
    assert.equal(r.estado, 'enviado');
    assert.equal(enviados.length, 1);
    assert.equal(envios.get('2026-12-09').resend_id, 'correo-1', 'queda registrado como enviado');
    assert.equal((await ag.diario()).estado, 'ya_enviado');
    assert.equal(enviados.length, 1);
  } finally { restaurar(); restaurarEnv(prevEnv, ENV_AGENTE); }
});

test('agente: llave de Resend por día y destinatario; un reintento no duplica y «enviar ahora» no la usa', async () => {
  const appDest = [DEST('dg@veo.mx'), DEST('Ops@Veo.mx')];
  const { ag, enviados, envios, restaurar } = agenteFalso({ appDest });
  const prevEnv = { ...process.env };
  Object.assign(process.env, { RESEND_API_KEY: 're_prueba', VEO_AGENTE_PARA: 'x@veo.mx' });
  try {
    await ag.diario();
    assert.deepEqual(enviados.map(e => e.init.headers['Idempotency-Key']), ['veo-agente/2026-12-09/dg@veo.mx', 'veo-agente/2026-12-09/ops@veo.mx']);
    // Un intento que murió después de mandar: el candado se retoma, pero Resend no repite a nadie.
    envios.set('2026-12-09', { fecha: '2026-12-09', para: null, resend_id: null, vencido: true });
    const r = await ag.diario();
    assert.equal(r.estado, 'enviado', 'cuenta como enviado');
    assert.equal(enviados.length, 2, 'nadie recibe el correo dos veces');
    // «Enviar ahora» (manual) siempre manda, sin llave.
    await ag.diario({ forzar: true });
    assert.equal(enviados.length, 4);
    assert.ok(enviados.slice(2).every(e => !e.init.headers['Idempotency-Key']), 'el envío manual no lleva llave');
  } finally { restaurar(); restaurarEnv(prevEnv, ENV_AGENTE); }
});

test('agente: si un destinatario falla, los demás sí lo reciben y el reintento sólo le llega al que faltó', async () => {
  const appDest = [DEST('a@veo.mx'), DEST('b@veo.mx'), DEST('c@veo.mx')];
  const falso = agenteFalso({ appDest });
  const { ag, enviados, envios, restaurar } = falso;
  const fetchBase = ag._src.fetch;
  let bFalla = true;
  ag._src.fetch = async (url, init) => {
    if (bFalla && JSON.parse(init.body).to[0] === 'b@veo.mx') { bFalla = false; return { ok: false, status: 500, json: async () => ({ message: 'error temporal' }) }; }
    return fetchBase(url, init);
  };
  const prevEnv = { ...process.env };
  Object.assign(process.env, { RESEND_API_KEY: 're_prueba', VEO_AGENTE_PARA: 'x@veo.mx' });
  try {
    await assert.rejects(() => ag.diario(), /fallaron 1 de 3: b@veo\.mx/);
    assert.deepEqual(enviados.map(e => e.body.to[0]), ['a@veo.mx', 'c@veo.mx'], 'a y c sí lo recibieron');
    assert.equal(envios.size, 0, 'el candado se libera para reintentar');
    const r = await ag.diario();
    assert.equal(r.estado, 'enviado');
    assert.deepEqual(enviados.map(e => e.body.to[0]), ['a@veo.mx', 'c@veo.mx', 'b@veo.mx'], 'el reintento sólo le llega a b');
  } finally { restaurar(); restaurarEnv(prevEnv, ENV_AGENTE); }
});

const VACIO = { periodo: { actualizado: null }, pantallas: {} };

test('agente: si a las 8:00 Navori aún no tiene datos de hoy, relee y espera; no le manda nada a nadie', async () => {
  const { ag, enviados, envios, restaurar } = agenteFalso();
  let lecturas = 0;
  ag._src.navori = { _reset: () => {}, pauta: async () => { lecturas++; return VACIO; } };
  const prevEnv = { ...process.env };
  Object.assign(process.env, { RESEND_API_KEY: 're_prueba', VEO_AGENTE_PARA: 'dg@veo.mx' });
  delete process.env.VEO_AGENTE_ESPERA_HOY_MIN;
  try {
    const r = await ag.diario();
    assert.equal(r.estado, 'esperando_datos');
    assert.equal(lecturas, 2, 'leyó Navori dos veces antes de darla por vacía');
    assert.ok(r.revision.some(c => c.nombre === 'Lectura de hoy' && !c.ok), 'la revisión dice qué falta');
    assert.equal(enviados.length, 0, 'no manda un correo con «0 vendidos»');
    assert.equal(envios.size, 0, 'el candado queda libre para la siguiente revisión');
  } finally { restaurar(); restaurarEnv(prevEnv, ENV_AGENTE); }
});

test('agente: si pasado el margen la lectura sigue incompleta, retiene el correo y sólo avisa al administrador', async () => {
  const appDest = [DEST('oscar_eguia@vantamedia.mx', { aviso_admin: true }), DEST('dg@veo.mx'), DEST('ops@veo.mx')];
  const { ag, enviados, envios, restaurar } = agenteFalso({ appDest, hoy: VACIO });
  const dbBase = ag._src.db.raw;
  ag._src.db = { raw: async (sql, vals) => sql.includes('aviso_admin = true') ? appDest.filter(d => d.aviso_admin) : dbBase(sql, vals) };
  ag._src.now = () => new Date('2026-12-09T14:16:00Z'); // 8:16
  const prevEnv = { ...process.env };
  Object.assign(process.env, { RESEND_API_KEY: 're_prueba', VEO_AGENTE_PARA: 'x@veo.mx' });
  try {
    const r = await ag.diario();
    assert.equal(r.estado, 'retenido');
    assert.equal(enviados.length, 1, 'un solo correo');
    const e = enviados[0].body;
    assert.deepEqual(e.to, ['oscar_eguia@vantamedia.mx'], 'sólo al administrador');
    assert.match(e.subject, /Correo del agente retenido/);
    assert.match(e.html, /no le mandé el resumen a nadie/);
    assert.match(e.html, /Enviar ahora a todos/);
    assert.match(e.html, /Navori todavía no reporta reproducciones de hoy/);
    assert.match(e.text, /CORREO RETENIDO/);
    assert.match(envios.get('2026-12-09').resend_id, /^retenido:/);
    // Los disparadores siguientes no envían nada más.
    const otra = await ag.diario();
    assert.equal(otra.estado, 'ya_enviado');
    assert.match(otra.enviado.motivo, /retuvo/);
    assert.equal(enviados.length, 1);
    // El administrador revisa y decide enviarlo a todos: «Enviar ahora».
    await ag.diario({ forzar: true });
    assert.deepEqual(enviados.slice(1).map(x => x.body.to[0]).sort(), ['dg@veo.mx', 'ops@veo.mx', 'oscar_eguia@vantamedia.mx']);
  } finally { restaurar(); restaurarEnv(prevEnv, ENV_AGENTE); }
});

test('agente: retiene también si falta el corte de las 23:59 o una pantalla no tiene datos de hoy', async () => {
  const ag = require('../lib/agente.js');
  const { restaurar } = agenteFalso({ corte: false });
  try {
    let r = await ag.reporte();
    const checks = nombre => r.__v.checks.find(c => c.nombre === nombre);
    r.__v = ag._validar(r);
    assert.equal(r.__v.ok, false);
    assert.match(checks('Cierre de ayer').detalle, /no hay corte de las 23:59/i);
    ag._src.navori = { pauta: async () => ({ periodo: {}, pantallas: { LIN_ORI: HOY_OK.pantallas.LIN_ORI } }) };
    r = await ag.reporte(); r.__v = ag._validar(r);
    assert.match(checks('Lectura de hoy').detalle, /Sin datos de hoy en RC_ORI/);
  } finally { restaurar(); }
  const ok = agenteFalso();
  try { const r = await ok.ag.reporte(); assert.equal(ok.ag._validar(r).ok, true, 'con todo completo la lectura es válida'); } finally { ok.restaurar(); }
});

test('agente: si los datos llegan durante la espera, sale a todos; «enviar ahora» no espera; la prueba muestra la revisión', async () => {
  const { ag, enviados, restaurar } = agenteFalso({ hoy: VACIO });
  const prevEnv = { ...process.env };
  Object.assign(process.env, { RESEND_API_KEY: 're_prueba', VEO_AGENTE_PARA: 'dg@veo.mx' });
  try {
    const s = await ag.diario({ solo: 'dg@veo.mx' });
    assert.equal(s.estado, 'enviado', 'la prueba siempre sale');
    assert.match(enviados.at(-1).body.html, /Revisión de la lectura: hay datos incompletos/);
    assert.equal((await ag.diario()).estado, 'esperando_datos');
    ag._src.navori = { pauta: async () => HOY_OK }; ag._src.now = () => new Date('2026-12-09T14:05:00Z');
    assert.equal((await ag.diario()).estado, 'enviado');
    const h = enviados.at(-1).body.html;
    assert.match(h, /Vendidos hoy/); assert.doesNotMatch(h, /Revisión de la lectura|retenido/i);
    ag._src.navori = { pauta: async () => VACIO };
    assert.equal((await ag.diario({ forzar: true })).estado, 'enviado', '«enviar ahora» no espera');
    assert.match(enviados.at(-1).body.html, /Navori todavía no reporta reproducciones de hoy/);
  } finally { restaurar(); restaurarEnv(prevEnv, ENV_AGENTE); }
});

test('agente: «Prueba» desde la app manda sólo a ese destinatario (Admin/DG) y no toca el candado', async () => {
  resetDb();
  const appDest = [DEST('dg@veo.mx', { id: 1 }), DEST('ops@veo.mx', { id: 2 })];
  const { enviados, envios, restaurar } = agenteFalso({ appDest });
  const prevEnv = { ...process.env };
  Object.assign(process.env, { RESEND_API_KEY: 're_prueba', VEO_AGENTE_PARA: 'x@veo.mx' });
  try {
    await addUser('ana', 'admin'); await addUser('beto', 'broker');
    const a = await loginAs('ana'), b = await loginAs('beto');
    db.veo_agente_destinatarios.push({ id: 2, email: 'ops@veo.mx', nombre: '', activo: true });
    assert.equal((await call('POST', 'agente/destinatarios/2/prueba', { cookie: b.cookie, csrf: b.csrf, body: {} })).status, 403, 'un broker no puede');
    const r = await call('POST', 'agente/destinatarios/2/prueba', { cookie: a.cookie, csrf: a.csrf, body: {} });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(enviados.length, 1);
    assert.deepEqual(enviados[0].body.to, ['ops@veo.mx'], 'sólo a ese destinatario');
    assert.equal(envios.size, 0, 'no toma el candado del día');
    assert.equal((await call('POST', 'agente/destinatarios/99/prueba', { cookie: a.cookie, csrf: a.csrf, body: {} })).status, 404);
  } finally { restaurar(); restaurarEnv(prevEnv, ENV_AGENTE); }
});

test('agente: con destinatarios dados de alta en la app, manda un correo personalizado por persona', async () => {
  const appDest = [
    { email: 'dg@veo.mx', nombre: 'Dani', activo: true, ver_alertas: true, ver_cierre: true, ver_hoy: true, ver_estatus: true, ver_crm: true, ver_predios: true },
    { email: 'pantallas@veo.mx', nombre: '', activo: true, ver_alertas: false, ver_cierre: true, ver_hoy: false, ver_estatus: false, ver_crm: false, ver_predios: false },
  ];
  const { ag, enviados, restaurar } = agenteFalso({ appDest });
  const prevEnv = { ...process.env };
  Object.assign(process.env, { RESEND_API_KEY: 're_prueba', VEO_AGENTE_PARA: 'respaldo@veo.mx' });
  try {
    const res = await ag.diario();
    assert.equal(res.enviado.fuente, 'app', 'usa la lista de la app, no la variable de respaldo');
    assert.equal(res.enviado.para, 2);
    assert.equal(enviados.length, 2, 'un correo por destinatario');
    const dg = enviados.find(e => e.body.to[0] === 'dg@veo.mx'), pan = enviados.find(e => e.body.to[0] === 'pantallas@veo.mx');
    assert.ok(dg && pan, 'cada quien recibe su propio correo');
    assert.ok(dg.body.html.includes('¡Hola, Dani!'), 'saludo personalizado con el nombre');
    assert.ok(dg.body.html.includes('Resumen del CRM') && dg.body.html.includes('Estatus operativo de las pantallas'), 'DG recibe todas las secciones');
    assert.ok(pan.body.html.includes('¡Hola, Pantallas!'), 'sin nombre, se usa el primer nombre del correo');
    assert.ok(pan.body.html.includes('Pantallas · cierre de ayer'), 'pantallas recibe el cierre que pidió');
    assert.ok(!pan.body.html.includes('Resumen del CRM') && !pan.body.html.includes('Puntos de atención'), 'pantallas no recibe las secciones que desmarcó');
  } finally { restaurar(); for (const k of ['RESEND_API_KEY', 'VEO_AGENTE_PARA']) if (prevEnv[k] === undefined) delete process.env[k]; else process.env[k] = prevEnv[k]; }
});

test('agente: primer nombre desde el correo y frase del día variable', () => {
  const ag = require('../lib/agente.js');
  assert.equal(ag.nombreDeEmail('oscar_eguia@vantamedia.mx'), 'Oscar');
  assert.equal(ag.nombreDeEmail('ANA.LOPEZ@veo.mx'), 'Ana');
  assert.equal(ag.nombreDeEmail('dg@veo.mx'), 'Dg');
  assert.equal(ag.nombreDeEmail(''), '');
  // Determinista por día (misma frase todo el día) y cambia de un día a otro.
  const f1 = ag.fraseDelDia('2026-12-09T14:00:00Z'), f1b = ag.fraseDelDia('2026-12-09T23:00:00Z');
  const f2 = ag.fraseDelDia('2026-12-10T14:00:00Z');
  assert.equal(f1, f1b, 'la frase no cambia dentro del mismo día');
  assert.ok(typeof f1 === 'string' && f1.length > 0);
  // En al menos una semana hay variación de frase.
  const semana = [9, 10, 11, 12, 13, 14, 15].map(d => ag.fraseDelDia(`2026-12-${String(d).padStart(2, '0')}T14:00:00Z`));
  assert.ok(new Set(semana).size >= 3, 'las frases varían a lo largo de la semana');
});

test('agente: alta, edición y baja de destinatarios desde la app (sólo Admin/DG)', async () => {
  resetDb();
  const { restaurar } = agenteFalso();
  try {
    await addUser('ana', 'admin'); await addUser('beto', 'broker');
    const b = await loginAs('beto');
    assert.equal((await call('GET', 'agente/destinatarios', { cookie: b.cookie })).status, 403, 'un broker no puede verlos');
    const a = await loginAs('ana');
    let r = await call('POST', 'agente/destinatarios', { cookie: a.cookie, csrf: a.csrf, body: { email: 'DG@Veo.MX', nombre: 'Dani', ver_crm: false } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const id = r.data.id;
    r = await call('GET', 'agente/destinatarios', { cookie: a.cookie });
    const d = r.data.destinatarios.find(x => x.id === id);
    assert.equal(d.email, 'dg@veo.mx', 'el correo se normaliza a minúsculas');
    assert.equal(d.activo, true); assert.equal(d.ver_crm, false, 'respeta la sección desmarcada'); assert.equal(d.ver_alertas, true, 'las demás quedan activas');
    r = await call('PATCH', 'agente/destinatarios/' + id, { cookie: a.cookie, csrf: a.csrf, body: { activo: false, ver_hoy: false } });
    assert.equal(r.status, 200);
    r = await call('GET', 'agente/destinatarios', { cookie: a.cookie });
    const d2 = r.data.destinatarios.find(x => x.id === id);
    assert.equal(d2.activo, false); assert.equal(d2.ver_hoy, false); assert.equal(d2.ver_crm, false, 'lo no enviado no se altera');
    assert.equal((await call('POST', 'agente/destinatarios', { cookie: a.cookie, csrf: a.csrf, body: { email: 'no-es-correo' } })).status, 400, 'correo inválido se rechaza');
    r = await call('DELETE', 'agente/destinatarios/' + id, { cookie: a.cookie, csrf: a.csrf });
    assert.equal(r.status, 200);
    assert.equal((await call('GET', 'agente/destinatarios', { cookie: a.cookie })).data.destinatarios.length, 0, 'queda vacío tras la baja');
  } finally { restaurar(); }
});

test('agente: «enviar ahora» (Admin/DG) lee la base y manda a cada destinatario su correo', async () => {
  resetDb();
  const appDest = [
    { email: 'oscar_eguia@vantamedia.mx', nombre: '', activo: true, ver_alertas: true, ver_cierre: true, ver_hoy: true, ver_estatus: true, ver_crm: true, ver_predios: true },
    { email: 'dg@veo.mx', nombre: 'Dani', activo: true, ver_alertas: true, ver_cierre: false, ver_hoy: false, ver_estatus: false, ver_crm: true, ver_predios: false },
  ];
  const { enviados, restaurar } = agenteFalso({ appDest });
  const prevEnv = { ...process.env };
  Object.assign(process.env, { RESEND_API_KEY: 're_prueba', VEO_AGENTE_PARA: 'respaldo@veo.mx' });
  try {
    await addUser('ana', 'admin'); await addUser('beto', 'broker');
    const b = await loginAs('beto');
    assert.equal((await call('POST', 'agente/destinatarios/enviar-ahora', { cookie: b.cookie, csrf: b.csrf, body: {} })).status, 403, 'un broker no puede disparar el envío');
    const a = await loginAs('ana');
    const r = await call('POST', 'agente/destinatarios/enviar-ahora', { cookie: a.cookie, csrf: a.csrf, body: {} });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.enviado.fuente, 'app');
    assert.equal(r.data.enviado.para, 2, 'un correo por destinatario activo');
    assert.equal(enviados.length, 2);
    const osc = enviados.find(e => e.body.to[0] === 'oscar_eguia@vantamedia.mx');
    assert.ok(osc.body.html.includes('¡Hola, Oscar!'), 'saludo con el primer nombre del correo');
  } finally { restaurar(); for (const k of ['RESEND_API_KEY', 'VEO_AGENTE_PARA']) if (prevEnv[k] === undefined) delete process.env[k]; else process.env[k] = prevEnv[k]; }
});

test('agente: la vista previa es sólo para Administración y DG y no manda correo', async () => {
  resetDb();
  const { enviados, restaurar } = agenteFalso();
  try {
    await addUser('ana', 'admin'); await addUser('sofi', 'supervisor');
    const s = await loginAs('sofi');
    assert.equal((await call('GET', 'agente/vista-previa', { cookie: s.cookie })).status, 403);
    const a = await loginAs('ana');
    const r = await call('GET', 'agente/vista-previa', { cookie: a.cookie });
    assert.equal(r.status, 200);
    assert.match(r.headers['content-type'], /text\/html/);
    assert.ok(String(r.data).includes('Resumen diario · VEO Territorios'));
    assert.equal(enviados.length, 0);
  } finally { restaurar(); }
});

test('agente: las pantallas salen del corte de las 23:59 del día anterior, no de la lectura actual de Navori', async () => {
  const corte = [
    { pantalla: 'LIN_ORI', horas: 16.9, sincronizado: '2026-12-09T05:00:00Z', capturado_at: '2026-12-09T05:59:00Z', clientes: [{ tipo: 'filler', cliente: 'INFO7', spots: 1105, slots: 2366 }] },
    { pantalla: 'RC_ORI', horas: 15.9, sincronizado: '2026-12-09T05:00:00Z', capturado_at: '2026-12-09T05:59:01Z', clientes: [{ tipo: 'venta', cliente: 'BEBIDAS MUNDIALES', spots: 478, slots: 478 }, { tipo: 'filler', cliente: 'VEO', spots: 245, slots: 426 }] },
  ];
  const { ag, consultas, restaurar } = agenteFalso({ corte });
  try {
    const r = await ag.reporte();
    assert.equal(r.fuente, 'corte');
    assert.equal(consultas.length, 0, 'no se lee navori_analytics cuando hay corte');
    const rc = r.pantallas.find(p => p.pantalla === 'RC_ORI');
    assert.deepEqual([rc.totalVenta.slots, rc.totalFiller.slots, rc.usados], [478, 426, 904]);
    assert.ok(!r.alertas.some(a => /No hay corte/.test(a.texto)));
    assert.ok(ag.html(r).includes('Corte de las 23:59'));
    assert.match(ag.texto(r), /corte de las 23:59/);
  } finally { restaurar(); }
});

test('agente: Puntos de atención — clientes vs meta de 12, comparación diaria, CRM con motivos y estatus', async () => {
  const antier = [{ pantalla: 'RC_ORI', vendidos_dia: ['BEBIDAS MUNDIALES'] }, { pantalla: 'LIN_ORI', vendidos_dia: [] }];
  const actividad = [ // más reciente primero, como la consulta real
    { kind: 'on_hold', detail: 'Puso el predio en On Hold · Motivo: El dueño pide revisar en enero.', user_name: 'ANA', created_at: '2026-12-09T03:00:00Z', code: 'VEO-14-00009', alias: 'Fundidora' },
    { kind: 'cancelacion', detail: 'Canceló el predio · Motivo: La altura debe ser mayor a 22 m.', user_name: 'ANA', created_at: '2026-12-09T02:00:00Z', code: 'VEO-02-00013', alias: 'Uros Market' },
  ];
  const prediosExtra = [
    { id: 3, code: 'VEO-02-00013', alias: 'Uros Market', phase: 'SEGUIMIENTO', cancelled: true, broker_id: 2, permiso_status: 'no_iniciado', ultimo_movimiento: '2026-11-01T00:00:00Z', docs: [] },
    { id: 4, code: 'VEO-14-00009', alias: 'Fundidora', phase: 'CIERRE', on_hold: true, broker_id: 2, permiso_status: 'autorizado', clausula_condicional: true, ultimo_movimiento: '2026-11-01T00:00:00Z', docs: ['contrato', 'memoria_calculo', 'factibilidad_electrica', 'programa_obra'] },
  ];
  const { ag, enviados, restaurar } = agenteFalso({ antier, actividad, prediosExtra, corte: false });
  Object.assign(ag._src, { navori: { pauta: async () => ({ periodo: { actualizado: '2026-12-09T13:59:00Z' }, pantallas: {
    LIN_ORI: { venta: [{ cliente: 'BEBIDAS MUNDIALES', spots: 5, slots: 5 }, { cliente: 'Plaza Sendero', spots: 3, slots: 3 }], filler: [] },
    RC_ORI: { venta: [], filler: [{ cliente: 'VEO', spots: 9, slots: 9 }] } } }) } });
  const envPrev = { k: process.env.RESEND_API_KEY, p: process.env.VEO_AGENTE_PARA, x: process.env.VEO_AGENTE_PUNTOS };
  process.env.RESEND_API_KEY = 're_test'; process.env.VEO_AGENTE_PARA = 'oscar_eguia@vantamedia.mx'; delete process.env.VEO_AGENTE_PUNTOS;
  try {
    const r = await ag.reporte();
    const P = r.puntos;
    // Ayer: LIN_ORI 1 vendido (BEBIDAS MUNDIALES, que antier estaba en RC_ORI) → cambio de pantalla, sin crecer
    const lin = P.ayer.filas.find(f => f.pantalla === 'LIN_ORI');
    assert.deepEqual([lin.vendidos, lin.filler, lin.pct], [1, 11, 8], 'la barra es vendidos / 12');
    assert.equal(P.ayer.filas[0].pantalla, 'LIN_ORI', 'orden de las cámaras');
    assert.deepEqual([P.ayer.total, P.ayer.meta, P.ayer.delta], [1, 24, 0]);
    assert.match(P.ayer.comentario.texto, /Nos mantuvimos/);
    assert.match(P.ayer.comentario.texto, /BEBIDAS MUNDIALES se cambió de RC_ORI a LIN_ORI/);
    assert.match(P.ayer.comentario.consejo, /RC_ORI sigue con 0 de 12/);
    assert.match(P.ayer.comentario.consejo, /Faltan 23 clientes para la meta de 24/);
    // Hoy: entra Plaza Sendero → crecimos +1; venta cruzada sugerida
    assert.equal(P.hoy.delta, 1);
    assert.equal(P.hoy.comentario.tono, 'sube');
    assert.match(P.hoy.comentario.texto, /¡Crecimos!.*Entró Plaza Sendero en LIN_ORI/);
    assert.match(P.hoy.comentario.consejo, /BEBIDAS MUNDIALES ya compró LIN_ORI: ofrécele también RC_ORI/);
    // CRM: los cancelados no cuentan; la pausa y la cancelación aparecen con su motivo; el pipeline bajó 1
    assert.equal(r.total, 3, 'el cancelado no cuenta en el total');
    assert.deepEqual([P.crm.pipeline, P.crm.pipelineAyer, P.crm.delta], [2, 3, -1]);
    assert.deepEqual(P.crm.eventos.map(e => e.tipo), ['cancelado', 'pausa']);
    assert.equal(P.crm.eventos[0].motivo, 'La altura debe ser mayor a 22 m.');
    assert.match(P.crm.texto, /decreció.*por 1 cancelación/);
    assert.ok(!r.estancados.some(p => p.code === 'VEO-14-00009'), 'un predio en pausa no es "estancado"');
    // Estatus: RC_ORI con 3 h ayer → problema; LIN_ORI sin problema
    assert.deepEqual(P.estatus.map(x => [x.pantalla, x.ok]), [['LIN_ORI', true], ['RC_ORI', false]]);
    assert.match(P.estatus[1].problemas.join(), /sólo reprodujo 3 h/);
    // La prueba (?solo=) y el envío diario llevan el resumen nuevo; VEO_AGENTE_PUNTOS=0 lo quita del diario
    await ag.diario({ solo: 'oscar_eguia@vantamedia.mx' });
    const prueba = enviados.at(-1).body;
    assert.deepEqual(prueba.to, ['oscar_eguia@vantamedia.mx']);
    assert.ok(prueba.html.includes('Comentario del agente') && prueba.html.includes('Uros Market') && prueba.html.includes('La altura debe ser mayor a 22 m.'));
    assert.match(prueba.text, /PUNTOS DE ATENCIÓN/);
    await ag.diario({ forzar: true });
    assert.ok(enviados.at(-1).body.html.includes('Comentario del agente'), 'el envío diario a todos ya lleva el resumen nuevo');
    process.env.VEO_AGENTE_PUNTOS = '0';
    await ag.diario({ forzar: true });
    assert.ok(!enviados.at(-1).body.html.includes('Comentario del agente'), 'con VEO_AGENTE_PUNTOS=0 vuelve al formato anterior');
  } finally {
    restaurar();
    for (const [k, v] of [['RESEND_API_KEY', envPrev.k], ['VEO_AGENTE_PARA', envPrev.p], ['VEO_AGENTE_PUNTOS', envPrev.x]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

// ── Revisión previa (6:00–7:55): aviso temprano a quien tenga la casilla «Revisión previa» ──
const MTY = hhmm => new Date(`2026-12-09T${String(Number(hhmm.split(':')[0]) + 6).padStart(2, '0')}:${hhmm.split(':')[1]}:00Z`);

test('agente · revisión previa: desde las 6:00 observa; a las 6:15 avisa SÓLO a quien tiene «Revisión previa», una vez', async () => {
  const appDest = [DEST('oscar_eguia@vantamedia.mx', { aviso_admin: true }), DEST('ops@veo.mx', { revision_previa: true, activo: false }), DEST('dg@veo.mx')];
  const { ag, enviados, envios, revisiones, restaurar } = agenteFalso({ appDest, hoy: VACIO });
  const prevEnv = { ...process.env };
  Object.assign(process.env, { RESEND_API_KEY: 're_prueba', VEO_AGENTE_PARA: 'x@veo.mx' });
  try {
    ag._src.now = () => MTY('5:50');
    assert.equal((await ag.revisionPrevia()).estado, 'temprano');
    ag._src.now = () => MTY('6:05');
    const o = await ag.revisionPrevia();
    assert.equal(o.estado, 'observando');
    assert.ok(o.revision.some(c => c.nombre === 'Lectura de hoy' && !c.ok));
    assert.equal(enviados.length, 0, 'antes de las 6:15 no avisa');
    ag._src.now = () => MTY('6:16');
    const r = await ag.revisionPrevia();
    assert.equal(r.estado, 'avisado');
    assert.equal(enviados.length, 1);
    const e = enviados[0].body;
    assert.deepEqual(e.to, ['ops@veo.mx'], 'sólo al revisor (aunque esté pausado para el resumen); ni al administrador ni a los demás');
    assert.match(e.subject, /Revisión previa .*posible falla/);
    assert.match(e.html, /Revisión previa: posible falla en la lectura de hoy/);
    assert.match(e.html, /No se ha enviado nada a nadie/);
    assert.match(e.html, /6:16/);
    assert.match(e.text, /REVISIÓN PREVIA/);
    assert.equal(revisiones.get('2026-12-09').estado, 'avisado');
    assert.equal(envios.size, 0, 'no toca el candado del envío diario');
    ag._src.now = () => MTY('6:30');
    assert.equal((await ag.revisionPrevia()).estado, 'ya_avisado');
    assert.equal(enviados.length, 1, 'no repite el aviso');
    ag._src.now = () => MTY('7:56');
    assert.equal((await ag.revisionPrevia()).estado, 'fuera_de_horario');
  } finally { restaurar(); restaurarEnv(prevEnv, ENV_AGENTE); }
});

test('agente · revisión previa: con la lectura completa no avisa; sin nadie marcado avisa al administrador', async () => {
  const prevEnv = { ...process.env };
  Object.assign(process.env, { RESEND_API_KEY: 're_prueba', VEO_AGENTE_PARA: 'x@veo.mx' });
  const ok = agenteFalso({ appDest: [DEST('ops@veo.mx', { revision_previa: true })] });
  try {
    ok.ag._src.now = () => MTY('6:20');
    assert.equal((await ok.ag.revisionPrevia()).estado, 'ok');
    assert.equal((await ok.ag.revisionPrevia()).estado, 'ya_revisado');
    assert.equal(ok.enviados.length, 0);
  } finally { ok.restaurar(); }
  const sinRev = agenteFalso({ appDest: [DEST('oscar_eguia@vantamedia.mx', { aviso_admin: true }), DEST('dg@veo.mx')], hoy: VACIO });
  try {
    sinRev.ag._src.now = () => MTY('6:40'); // primera revisión ya pasadas las 6:15: avisa de una vez
    assert.equal((await sinRev.ag.revisionPrevia()).estado, 'avisado');
    assert.deepEqual(sinRev.enviados.map(x => x.body.to[0]), ['oscar_eguia@vantamedia.mx']);
  } finally { sinRev.restaurar(); }
  const nadie = agenteFalso({ appDest: [DEST('dg@veo.mx')], hoy: VACIO });
  try {
    nadie.ag._src.now = () => MTY('6:40');
    assert.equal((await nadie.ag.revisionPrevia()).estado, 'sin_destinatarios');
    assert.equal(nadie.enviados.length, 0);
  } finally { nadie.restaurar(); restaurarEnv(prevEnv, ENV_AGENTE); }
});

test('agente · revisión previa: /agente/revision exige token y la casilla se guarda desde la app', async () => {
  resetDb();
  const { enviados, restaurar } = agenteFalso({ appDest: [DEST('ops@veo.mx', { revision_previa: true })], hoy: VACIO });
  require('../lib/agente.js')._src.now = () => MTY('6:20');
  const prevEnv = { ...process.env };
  const tok = 't'.repeat(40);
  Object.assign(process.env, { RESEND_API_KEY: 're_prueba', VEO_AGENTE_PARA: 'x@veo.mx', AGENTE_TRIGGER_TOKEN: tok });
  try {
    assert.equal((await call('GET', 'agente/revision')).status, 401, 'sin token');
    const r = await call('GET', 'agente/revision', { extra: { authorization: 'Bearer ' + tok } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.estado, 'avisado');
    assert.deepEqual(enviados.map(x => x.body.to[0]), ['ops@veo.mx']);
    await addUser('ana', 'admin');
    const a = await loginAs('ana');
    const alta = await call('POST', 'agente/destinatarios', { cookie: a.cookie, csrf: a.csrf, body: { email: 'nuevo@veo.mx', revision_previa: true } });
    assert.equal(alta.status, 200, JSON.stringify(alta.data));
    const row = db.veo_agente_destinatarios.find(d => d.email === 'nuevo@veo.mx');
    assert.equal(row.revision_previa, true);
    assert.equal((await call('PATCH', 'agente/destinatarios/' + row.id, { cookie: a.cookie, csrf: a.csrf, body: { revision_previa: false } })).status, 200);
    assert.equal(db.veo_agente_destinatarios.find(d => d.id === row.id).revision_previa, false);
  } finally { restaurar(); for (const k of ['RESEND_API_KEY', 'VEO_AGENTE_PARA', 'AGENTE_TRIGGER_TOKEN']) if (prevEnv[k] === undefined) delete process.env[k]; else process.env[k] = prevEnv[k]; }
});

// ── VNNOX (telemetría real de las pantallas, sólo lectura) ──
test('vnnox: arma brillo, player y procesador por pantalla con caché y sólo rutas de lectura', async () => {
  const vn = require('../lib/vnnox.js');
  const prev = { k: process.env.VNNOX_APP_KEY, s: process.env.VNNOX_APP_SECRET }, d0 = { ...vn._deps };
  const llamadas = [];
  try {
    const cams = [{ id: 'ruiz-cortines-oriente', info: { brillo: 95, consumo: { kw: 19 } } }, { id: 'abraham-lincoln-poniente', info: {} }, { id: 'otra', info: { brillo: 50 } }];
    assert.deepEqual(await vn.conTelemetria(cams), cams, 'sin llaves no cambia nada');
    process.env.VNNOX_APP_KEY = 'k'; process.env.VNNOX_APP_SECRET = 's'; vn._reset();
    let t = Date.parse('2026-12-17T17:00:00Z'), falla = false;
    Object.assign(vn._deps, { now: () => t, dormir: async () => {}, fetch: async (url, o) => {
      llamadas.push({ url, o });
      assert.ok(o.headers.CheckSum && o.headers.Nonce && o.headers.CurTime && o.headers.AppKey === 'k');
      if (falla) return { ok: false, status: 500, json: async () => ({}) };
      const body = url.includes('/player/list') ? { rows: [{ sn: '25C23A000004426', onlineStatus: 1 }, { sn: '26519A000006413', onlineStatus: 0, lastOnlineTime: '2026-12-16 10:00:00' }] }
        : url.includes('/screen/list') ? { items: [{ sn: '25C23A000004426-00', status: 1, brightness: 95 }, { sn: '26519A000006413-00', status: 1, brightness: -1 }] }
        : { value: [{ sn: '25C23A000004426', receivingCard: { monitor: [{ status: true, temperature: '57.0' }, { status: true, temperature: '69.4' }], alarm: [] } },
                    { sn: '26519A000006413', receivingCard: { monitor: [{ status: false, temperature: '40' }, { status: true, temperature: '41' }], alarm: [] } }] };
      return { ok: true, status: 200, json: async () => body };
    } });
    const r = await vn.conTelemetria(cams);
    assert.equal(llamadas.length, 3);
    assert.ok(llamadas.every(l => /\/v2\/(player\/list|device-status-monitor\/(screen\/list|all))/.test(l.url)));
    assert.equal(r[0].info.brillo, 95); assert.deepEqual(r[0].info.consumo, { kw: 19 });
    assert.deepEqual(r[0].info.player, { estado: 'En Operación', detalle: 'En línea en VNNOX' });
    assert.deepEqual(r[0].info.procesador, { estado: 'Sin Alarma' }, 'el número de tarjetas y la temperatura ya no van en el texto');
    assert.deepEqual([r[0].info.tarjetas.ok, r[0].info.tarjetas.total, r[0].info.tarjetas.problemas], [2, 2, []]);
    assert.deepEqual([r[0].info.temperatura.max, r[0].info.temperatura.min, r[0].info.temperatura.promedio, r[0].info.temperatura.alta], [69, 57, 63, false]);
    assert.equal(r[0].info.telemetria.fuente, 'VNNOX');
    assert.equal(r[1].info.brillo, null, 'brillo -1 = sin dato');
    assert.equal(r[1].info.player.estado, 'Fuera de línea');
    assert.equal(r[1].info.procesador.estado, 'Alarma'); assert.match(r[1].info.procesador.detalle, /1 de 2 tarjetas receptoras con problema/);
    assert.deepEqual([r[1].info.tarjetas.ok, r[1].info.tarjetas.problemas.length], [1, 1]);
    assert.equal(r[2].info.brillo, 50, 'pantalla sin VNNOX no cambia');
    t += 50000; await vn.conTelemetria(cams); assert.equal(llamadas.length, 3, 'caché de menos de un minuto');
    t += 10000; await vn.conTelemetria(cams); assert.equal(llamadas.length, 6, 'al minuto se vuelve a leer');
    t += 60000; falla = true; const r2 = await vn.conTelemetria(cams);
    assert.equal(llamadas.length, 7); assert.equal(r2[0].info.brillo, 95, 'si VNNOX falla se usa la última lectura (< 1 h)');
    t += 60 * 60000; const r3 = await vn.conTelemetria(cams);
    assert.equal(r3[0].info.brillo, null, 'sin lectura vigente: «Por conectar», nunca el dato fijo');
    assert.equal(r3[0].info.player, null);
  } finally {
    Object.assign(vn._deps, d0); vn._reset();
    if (prev.k === undefined) delete process.env.VNNOX_APP_KEY; else process.env.VNNOX_APP_KEY = prev.k;
    if (prev.s === undefined) delete process.env.VNNOX_APP_SECRET; else process.env.VNNOX_APP_SECRET = prev.s;
  }
});

test('vnnox: tarjetas receptoras cruzadas con la topología: cuál falla, cuál no responde y dónde se corta el cable', () => {
  const vn = require('../lib/vnnox.js'), { analizar } = require('../lib/estatus-portal.js');
  // Pantalla de 3 columnas × 2 filas, como la real (cajas de 96 px): salida 1 = fila de abajo, salida 2 = fila de arriba.
  const topo = [], monitor = [];
  for (const [port, y] of [[0, 96], [1, 0]]) for (let i = 0; i < 3; i++) {
    topo.push({ portIndex: port, connectIndex: i, physicalDataKey: `020003${String(port).padStart(2, '0')}05${i.toString(16).toUpperCase().padStart(2, '0')}`, x: i * 96, y, width: 96, height: 96 });
    monitor.push({ position: `020003${String(port).padStart(2, '0')}05${String(i).padStart(2, '0')}`, status: true, temperature: String(40 + port * 10 + i), voltage: '4.0' });
  }
  const arma = mon => vn.armar({ players: { rows: [{ sn: '25C23A000004426', onlineStatus: 1 }] }, pantallas: { items: [{ sn: '25C23A000004426-00', status: 1, brightness: 80 }] },
    hardware: { value: [{ sn: '25C23A000004426', receivingCard: { monitor: mon, alarm: [], topology: { topologys: topo } } }] } }, 'x')['ruiz-cortines-oriente'];
  let r = arma(monitor);
  assert.deepEqual(r.procesador, { estado: 'Sin Alarma' });
  assert.deepEqual(r.tarjetas, { total: 6, ok: 6, conProblema: 0, salidas: [{ salida: 1, tarjetas: 3 }, { salida: 2, tarjetas: 3 }], problemas: [] });
  assert.deepEqual(r.temperatura, { max: 52, min: 40, promedio: 46, alta: false, donde: 'Salida 2 · tarjeta 3 (fila 1, columna 3)' });
  r = arma(monitor.map((c, i) => i === 1 ? { ...c, status: false } : c));
  assert.equal(r.procesador.estado, 'Alarma'); assert.equal(r.procesador.detalle, '1 de 6 tarjetas receptoras con problema');
  assert.deepEqual(r.tarjetas.problemas, ['Salida 1 · tarjeta 2 (fila 2, columna 2): reporta falla']); assert.equal(r.tarjetas.ok, 5);
  r = arma(monitor.filter((c, i) => i !== 0));
  assert.deepEqual(r.tarjetas.problemas, ['Salida 1 · tarjeta 1 (fila 2, columna 1): sin respuesta'], 'una sola que no responde se nombra');
  r = arma(monitor.filter((c, i) => i < 4));
  assert.deepEqual(r.tarjetas.problemas, ['Salida 2: no responden de la tarjeta 2 a la 3 (2) · revisar el cable entre la tarjeta 1 y la 2']); assert.equal(r.tarjetas.ok, 4);
  r = arma(monitor.filter((c, i) => i < 3));
  assert.deepEqual(r.tarjetas.problemas, ['Salida 2: ninguna de sus 3 tarjetas responde · revisar el cable de la salida 2 del procesador']);
  r = arma(monitor.map(c => c.temperature === '52' ? { ...c, temperature: '74' } : c)); assert.equal(r.temperatura.alta, true, '70 °C o más = aviso');
  // El portal recibe la temperatura y las tarjetas con problema sin leerlas del texto.
  r = arma(monitor.map((c, i) => i === 1 ? { ...c, status: false } : c));
  const cam = require('../lib/hikconnect.js').cameraList().filter(c => c.id === 'ruiz-cortines-oriente');
  const p = analizar({ camaras: cam, telemetria: { 'ruiz-cortines-oriente': r }, pauta: null, predios: [], ahora: 0 }).unidades[0].pantallas[0];
  assert.equal(p.estado, 'rojo'); assert.equal(p.temperatura, 52); assert.match(p.detalle, /Salida 1 · tarjeta 2 \(fila 2, columna 2\): reporta falla/);
});

test('potencia: Vanta Eléctrico, último intervalo de 15 min, la misma medición para las dos vistas de cada sitio', async () => {
  const el = require('../lib/electrico.js'), hik = require('../lib/hikconnect.js'), { analizar } = require('../lib/estatus-portal.js'), d0 = { ...el._deps };
  // 14:30 Monterrey = 20:30 UTC. Forma real de /api/datos (23 dic 2026).
  const T = Date.parse('2026-12-23T20:30:00Z') / 1000;
  const datos = { sitios: [
    { serial: 'B14106D7', sn: 'B14-106D7', nombre: 'Ruiz Cortines', pantallas: ['RC_ORI', 'RC_PON'], resumen: { ultWh: 5652, ultT: T } },
    { serial: 'B1410B53', sn: 'B14-10B53', nombre: 'Lincoln', pantallas: ['LIN_ORI', 'LIN_PON'], resumen: { ultWh: 5812, ultT: T } },
    { serial: 'X', nombre: 'Sin datos', pantallas: ['OTRA'], resumen: { n: 0 } }] };
  let t = (T + 1320) * 1000, n = 0, falla = false, urls = [];
  Object.assign(el._deps, { now: () => t, fetch: async url => { n++; urls.push(url); return falla ? { ok: false, status: 500, json: async () => ({ error: 'x' }) } : { ok: true, status: 200, json: async () => datos }; } });
  el._reset();
  try {
    const p = await el.potencia();
    assert.match(urls[0], /^https:\/\/vanta-electrico\.vercel\.app\/api\/datos\?desde=\d+&hasta=\d+$/);
    assert.deepEqual(p.RC_ORI, { kw: 22.61, inicio: '2026-12-23T20:30:00.000Z', fin: '2026-12-23T20:45:00.000Z', medidor: 'B14-106D7', sitio: 'Ruiz Cortines', pantallas: ['RC_ORI', 'RC_PON'], fuente: 'Vanta Eléctrico' });
    assert.equal(p.RC_PON, p.RC_ORI, 'Ruiz Cortines: un solo medidor para las dos vistas');
    assert.equal(p.LIN_ORI.kw, 23.25); assert.equal(p.LIN_PON, p.LIN_ORI, 'Lincoln: un solo medidor para las dos vistas'); assert.equal(p.OTRA, undefined);
    const cams = await el.conPotencia(hik.cameraList().map(c => ({ ...c, info: { ...(c.info || {}), consumo: { kw: 19 } } })));
    assert.deepEqual(cams.map(c => c.info.potencia.kw), [22.61, 22.61, 23.25, 23.25]);
    assert.ok(cams.every(c => !('consumo' in c.info)), 'el consumo de prueba desaparece');
    t += 30000; await el.potencia(); assert.equal(n, 1, 'dentro del minuto, la misma lectura');
    t += 30000; falla = true; assert.equal((await el.potencia()).RC_ORI.kw, 22.61, 'si falla, la última lectura'); assert.equal(n, 2);
    t += 60000; await el.potencia(); assert.equal(n, 2, 'tras un fallo espera 2 min');
    t = (T + 900) * 1000 + 2 * 3600000 + 1; assert.equal((await el.potencia()).RC_ORI, undefined, 'una medición de más de 2 h ya no se muestra');
    assert.deepEqual((await el.conPotencia(hik.cameraList(), null)).map(c => c.info.potencia), [null, null, null, null], 'sin lectura: null');
    // Portal: consumoKw real y una línea por sitio, no por cara.
    const tel = Object.fromEntries(hik.cameraList().map(c => [c.id, { brillo: 90, player: { estado: 'En Operación' }, procesador: { estado: 'Sin Alarma' } }]));
    const u = analizar({ camaras: hik.cameraList(), telemetria: tel, pauta: null, predios: null, potencia: p, ahora: 0 }).unidades[0];
    assert.deepEqual(u.pantallas.map(x => x.consumoKw), [22.61, 22.61, 23.25, 23.25]);
    assert.deepEqual(u.pantallas[0].potencia.compartidaCon, ['RC_PON']);
    assert.match(u.resumen, /Potencia promedio: Ruiz Cortines 22\.61 kW y Abraham Lincoln 23\.25 kW \(de 2:30 p\.?\s?m\.? a 2:45 p\.?\s?m\.?; un medidor por sitio\)\./);
  } finally { Object.assign(el._deps, d0); el._reset(); }
});

test('vnnox: pantalla sin tarjetas receptoras reportadas = «Sin datos de hardware», no «Sin Alarma»', () => {
  const vn = require('../lib/vnnox.js'), { analizar } = require('../lib/estatus-portal.js');
  // Forma real de Abraham Lincoln Poniente (21 dic 2026): en línea, status 1, sin tarjetas ni topología.
  const datos = {
    players: { rows: [{ sn: '26519A000006413', onlineStatus: 1 }, { sn: '26519A000006294', onlineStatus: 1 }] },
    pantallas: { items: [{ sn: '26519A000006413-00', status: 1, brightness: 100 }, { sn: '26519A000006294-00', status: 1, brightness: 100 }] },
    hardware: { value: [
      { sn: '26519A000006413', receivingCard: { monitor: [], alarm: [], topology: { topologys: [] } }, masterControl: { alarm: [], basics: { reportTime: '2026-10-12 23:34:14' } } },
      { sn: '26519A000006294', receivingCard: { monitor: [{ status: true, temperature: '57.0' }], alarm: [] } },
    ] },
  };
  const r = vn.armar(datos, '2026-12-21T21:33:00Z');
  assert.deepEqual(r['abraham-lincoln-poniente'].procesador, { estado: vn.SIN_HW, detalle: 'VNNOX no reporta tarjetas receptoras · último reporte de hardware: 12 oct 2026' });
  assert.equal(r['abraham-lincoln-oriente'].procesador.estado, 'Sin Alarma');
  // Una falla general sigue mandando sobre la falta de tarjetas.
  datos.pantallas.items[0].status = 4;
  assert.equal(vn.armar(datos, 'x')['abraham-lincoln-poniente'].procesador.estado, 'Falla');
  // En el estatus del portal cuenta como «revisar» (amarillo), no como verde.
  const camaras = require('../lib/hikconnect.js').cameraList().filter(c => c.id.startsWith('abraham'));
  const p = analizar({ camaras, telemetria: r, pauta: null, predios: [], ahora: new Date('2026-12-21T21:33:00Z') }).unidades[0].pantallas.find(x => x.id === 'abraham-lincoln-poniente');
  assert.equal(p.estado, 'amarillo'); assert.match(p.motivo, /sin datos de hardware/);
});

// ── Recorrido de mercado: PDF compartido MANUALMENTE con el equipo comercial ──
// Texto tal como lo entrega pdf.js (renglones partidos, pie de página, lista del mapa sin conteos).
const TEXTO_PDF = `Publicidad exterior | Ubicación de panorámicos
3 ubicaciones • 13 anuncios observados • 2 corredores viales
LEVANTAMIENTO DE PUBLICIDAD EXTERIOR • MONTERREY, N.L. DICIEMBRE 2026 / 01
01 Garza Sada y 2 de Abril
02 Gonzalitos frente al Hospital
Universitario
1
2
LEVANTAMIENTO DE PUBLICIDAD EXTERIOR • MONTERREY, N.L. DICIEMBRE 2026 / 02
01 Garza Sada y 2 de Abril (4)
Innvictus • 11:11 Fitness • DIF Nuevo
León • Benavides
02 Gonzalitos frente al Hospital
Universitario (4)
Oriental Wok • DIF Nuevo León •
Oriental Wok • 180 Stores
10 Leones Hospital EMME (5)
MC Héctor García • DIF Nuevo León • Sam’s
Club • Cumplimos NL • Morena`;
test('agente · recorrido de mercado: ordena el texto del PDF por ubicación y cuenta a los que más se repiten', () => {
  const ag = require('../lib/agente.js');
  const inv = ag.inventarioRecorrido(TEXTO_PDF);
  assert.equal(inv.titulo, 'Publicidad exterior | Ubicación de panorámicos'); assert.equal(inv.periodo, 'Diciembre 2026');
  assert.deepEqual(inv.ubicaciones.map(u => [u.num, u.nombre, u.total, u.anunciantes.length]), [['01', 'Garza Sada y 2 de Abril', 4, 4], ['02', 'Gonzalitos frente al Hospital Universitario', 4, 4], ['10', 'Leones Hospital EMME', 5, 5]]);
  assert.deepEqual(inv.ubicaciones[0].anunciantes, ['Innvictus', '11:11 Fitness', 'DIF Nuevo León', 'Benavides']);
  assert.ok(inv.ubicaciones[1].anunciantes.includes('180 Stores')); assert.ok(inv.ubicaciones[2].anunciantes.includes('Sam’s Club'));
  assert.deepEqual(inv.top.map(t => [t.nombre, t.n]), [['DIF Nuevo León', 3], ['Oriental Wok', 2]]);
  assert.equal(inv.anuncios, 13); assert.equal(inv.distintos, 10);
  const txt = ag.textoInventario(inv, TEXTO_PDF);
  assert.match(txt, /^Publicidad exterior.*\n3 ubicaciones • 13 anuncios observados • 2 corredores viales · Diciembre 2026\n\n01 Garza Sada y 2 de Abril \(4\)\nInnvictus • 11:11 Fitness/);
  assert.deepEqual(ag.inventarioRecorrido(txt).ubicaciones, inv.ubicaciones, 'el texto ordenado (editable) se vuelve a leer igual');
  assert.equal(ag.inventarioRecorrido('Notas sueltas del recorrido sin formato').ubicaciones.length, 0, 'sin formato: va como texto');
});
test('agente · recorrido de mercado: lee también el formato numerado («12 anuncios» y «1. Marca»)', () => {
  const ag = require('../lib/agente.js');
  const inv = ag.inventarioRecorrido(`01 Garza Sada y 2 de Abril
3 anuncios
1. Innvictus
2. Morena
3. Geely
La duración de los clips es de 10
segundos
02 Constitución y Padre
Mier
2 anuncios
1. Capital One
2. Innvictus`);
  assert.deepEqual(inv.ubicaciones.map(u => [u.num, u.nombre, u.total, u.anunciantes]), [['01', 'Garza Sada y 2 de Abril', 3, ['Innvictus', 'Morena', 'Geely']], ['02', 'Constitución y Padre Mier', 2, ['Capital One', 'Innvictus']]]);
  assert.deepEqual(inv.top.map(t => [t.nombre, t.n]), [['Innvictus', 2]]);
  assert.equal(inv.ranking.find(r => r.nombre === 'Morena').institucional, true);
  assert.equal(inv.ranking.find(r => r.nombre === 'Geely').institucional, false);
});
test('agente · recorrido de mercado: el PDF va tal cual (páginas en línea), prueba sólo al administrador, destinatarios elegidos', async () => {
  resetDb();
  const appDest = [DEST('admin@veo.mx', { aviso_admin: true, nombre: 'Oscar' }), DEST('ventas1@veo.mx', { nombre: 'Laura', activo: false }), DEST('ventas2@veo.mx'), DEST('otro@veo.mx')];
  const { enviados, restaurar } = agenteFalso({ appDest });
  db.veo_agente_destinatarios = appDest.map((d, i) => ({ id: i + 1, recorridos: false, ...d }));
  db.veo_agente_destinatarios[3].recorridos = true; // selección anterior: se ajusta a la nueva
  const prevEnv = { ...process.env };
  Object.assign(process.env, { RESEND_API_KEY: 're_prueba', VEO_AGENTE_PARA: 'x@veo.mx' });
  try {
    await addUser('beto', 'broker');
    assert.equal((await call('GET', 'agente/recorridos', { cookie: (await loginAs('beto')).cookie })).status, 403, 'sólo Admin/DG');
    await addUser('ana', 'admin');
    const a = await loginAs('ana'), o = { cookie: a.cookie, csrf: a.csrf };
    assert.equal((await call('GET', 'agente/recorridos', o)).status, 200);
    assert.equal((await call('POST', 'agente/recorridos/firma', { ...o, body: { original_filename: 'fotos.zip', size_bytes: 10, paginas: 1 } })).status, 400, 'sólo PDF');
    assert.equal((await call('POST', 'agente/recorridos/firma', { ...o, body: { original_filename: 'r.pdf', size_bytes: 30 * 1024 * 1024, paginas: 1 } })).status, 400, 'máx. 25 MB');
    assert.equal((await call('POST', 'agente/recorridos/firma', { ...o, body: { original_filename: 'r.pdf', size_bytes: 10, paginas: 13 } })).status, 400, 'máx. 12 páginas');
    const f = await call('POST', 'agente/recorridos/firma', { ...o, body: { original_filename: 'Recorrido.pdf', size_bytes: 1234, paginas: 2 } });
    assert.equal(f.status, 200); assert.match(f.data.pdf.storage_path, /^agente-recorridos\/[0-9a-f-]{36}\.pdf$/);
    const pags = f.data.paginas.map(x => x.storage_path); assert.deepEqual(pags.map(x => x.slice(-7)), ['-p1.jpg', '-p2.jpg']);
    assert.equal((await call('POST', 'agente/recorridos', { ...o, body: { storage_path: f.data.pdf.storage_path, paginas: ['agente-recorridos/otro-p1.jpg'] } })).status, 400, 'páginas de otro archivo');
    const c = await call('POST', 'agente/recorridos', { ...o, body: { storage_path: f.data.pdf.storage_path, original_filename: 'Recorrido.pdf', paginas: pags, texto: TEXTO_PDF, fecha: '2026-12-10' } });
    assert.equal(c.status, 200, JSON.stringify(c.data));
    assert.equal(db.veo_agente_recorridos[0].fecha, '2026-12-10', 'fecha del recorrido para el calendario');
    const lista = await call('GET', 'agente/recorridos', o);
    assert.equal(lista.data.recorridos.length, 1, 'el registro incluye los guardados sin enviar');
    const f2 = await call('POST', 'agente/recorridos/firma', { ...o, body: { original_filename: 'Otro.pdf', size_bytes: 10, paginas: 1 } });
    const c2 = await call('POST', 'agente/recorridos', { ...o, body: { storage_path: f2.data.pdf.storage_path, original_filename: 'Otro.pdf', paginas: [f2.data.paginas[0].storage_path], fecha: '2099-01-01' } });
    assert.equal(c2.status, 200);
    assert.equal(db.veo_agente_recorridos[1].fecha, new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Monterrey' }).format(new Date()), 'fecha futura → hoy');
    assert.equal((await call('DELETE', `agente/recorridos/${c2.data.id}`, o)).status, 200);
    assert.match(db.veo_agente_recorridos[0].contenido, /^Publicidad exterior/);
    assert.equal(enviados.length, 0, 'cargar el PDF no manda nada');
    const p = await call('POST', `agente/recorridos/${c.data.id}/enviar`, { ...o, body: { modo: 'prueba' } });
    assert.equal(p.status, 200, JSON.stringify(p.data));
    assert.deepEqual(enviados.map(e => e.body.to[0]), ['admin@veo.mx'], 'la prueba sólo le llega al administrador');
    const m = enviados[0].body;
    assert.equal(m.subject, 'Recorrido de Mercado');
    assert.deepEqual(m.attachments.map(x => [x.filename, x.content_id, x.disposition]), [['recorrido-p1.jpg', 'recorrido-p1', 'inline'], ['recorrido-p2.jpg', 'recorrido-p2', 'inline']], 'sólo las páginas, en línea: sin PDF adjunto');
    assert.ok(m.html.indexOf('cid:recorrido-p2') < m.html.indexOf('Recomendación y análisis del agente'), 'primero el PDF tal cual; al final el agente');
    assert.match(m.html, /Correo de prueba/); assert.match(m.html, /Por dónde empezar/); assert.match(m.html, /Oriental Wok/);
    assert.doesNotMatch(m.html, /Abrir VEO Territorios/, 'sin botón a la app al final'); assert.doesNotMatch(m.text, /veocrm\.vercel\.app/);
    assert.match(m.html, /Gobierno, partidos e instituciones \(\d+\):<\/b> DIF Nuevo León/);
    assert.equal(db.veo_agente_recorridos[0].enviado_at, undefined, 'la prueba no cuenta como envío');
    enviados.length = 0;
    assert.equal((await call('POST', `agente/recorridos/${c.data.id}/enviar`, { ...o, body: { modo: 'equipo', para: [] } })).status, 400, 'sin destinatarios');
    assert.equal((await call('POST', `agente/recorridos/${c.data.id}/enviar`, { ...o, body: { modo: 'equipo', para: ['nadie@veo.mx'] } })).status, 400, 'sólo de la lista');
    assert.equal((await call('POST', `agente/recorridos/${c.data.id}/enviar`, { ...o, body: { modo: 'equipo', para: [], otros: 'malo@' } })).status, 400, 'otros correos válidos');
    const e = await call('POST', `agente/recorridos/${c.data.id}/enviar`, { ...o, body: { modo: 'equipo', para: ['ventas1@veo.mx', 'ventas2@veo.mx'], otros: 'gerente@externo.mx' } });
    assert.equal(e.status, 200, JSON.stringify(e.data));
    assert.deepEqual(enviados.map(x => x.body.to[0]), ['ventas1@veo.mx', 'ventas2@veo.mx', 'gerente@externo.mx'], 'los que eligió el administrador (aunque tengan pausado el diario)');
    assert.ok(enviados.every(x => x.body.subject === 'Recorrido de Mercado' && !/Correo de prueba/.test(x.body.html) && x.init.headers['Idempotency-Key'].startsWith(`veo-recorrido/${c.data.id}/1/`)));
    assert.deepEqual(db.veo_agente_destinatarios.map(d => d.recorridos), [false, true, true, false], 'se recuerda la selección');
    assert.ok(db.veo_agente_recorridos[0].enviado_at); assert.equal(db.veo_agente_recorridos[0].envios, 1);
    assert.equal((await call('POST', `agente/recorridos/${c.data.id}/enviar`, { ...o, body: { modo: 'equipo', para: ['ventas2@veo.mx'] } })).status, 409, 'no se reenvía por accidente');
    enviados.length = 0;
    assert.equal((await call('POST', `agente/recorridos/${c.data.id}/enviar`, { ...o, body: { modo: 'equipo', para: ['ventas2@veo.mx'], reenviar: true } })).status, 200);
    assert.equal(enviados.length, 1); assert.ok(enviados[0].init.headers['Idempotency-Key'].includes('/2/'));
    assert.equal((await call('DELETE', `agente/recorridos/${c.data.id}`, o)).status, 200);
    assert.equal(db.veo_agente_recorridos.length, 0);
  } finally { restaurar(); for (const k of ['RESEND_API_KEY', 'VEO_AGENTE_PARA']) if (prevEnv[k] === undefined) delete process.env[k]; else process.env[k] = prevEnv[k]; }
});
test('agente · prueba del correo diario: si el destinatario no tiene ninguna sección, avisa en vez de mandarlo en blanco', async () => {
  const { ag, enviados, restaurar } = agenteFalso({ appDest: [DEST('vacio@veo.mx', { ver_alertas: false, ver_cierre: false, ver_hoy: false, ver_estatus: false, ver_crm: false, ver_predios: false })] });
  const prev = process.env.RESEND_API_KEY; process.env.RESEND_API_KEY = 're_prueba';
  try {
    await assert.rejects(ag.diario({ solo: 'vacio@veo.mx' }), /no tiene ninguna sección marcada/);
    assert.equal(enviados.length, 0);
  } finally { restaurar(); if (prev === undefined) delete process.env.RESEND_API_KEY; else process.env.RESEND_API_KEY = prev; }
});

test('spaces: el CORS del bucket suma el segundo dominio de la app copiando la regla existente, sin tocar nada si ya está', async () => {
  const spaces = require('../lib/spaces.js');
  Object.assign(process.env, { SPACES_ACCESS_KEY_ID: 'DO00PRUEBA', SPACES_SECRET_ACCESS_KEY: 'secreto-prueba', SPACES_BUCKET: 'dooh-media', SPACES_REGION: 'nyc3', SPACES_PREFIX: 'veo/' });
  const prev = global.fetch;
  let xml = '<?xml version="1.0" encoding="UTF-8"?><CORSConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><CORSRule><ID>r1</ID><AllowedOrigin>https://veocrm.vercel.app</AllowedOrigin><AllowedMethod>GET</AllowedMethod><AllowedMethod>PUT</AllowedMethod><AllowedMethod>HEAD</AllowedMethod><AllowedHeader>*</AllowedHeader><MaxAgeSeconds>3000</MaxAgeSeconds></CORSRule></CORSConfiguration>';
  const puts = [];
  global.fetch = async (url, o = {}) => {
    const u = new URL(url);
    assert.equal(u.hostname, 'dooh-media.nyc3.digitaloceanspaces.com'); assert.equal(u.pathname, '/'); assert.equal(u.search, '?cors=');
    if (o.method === 'PUT') { puts.push(o); xml = o.body; return new Response('', { status: 200 }); }
    return new Response(xml, { status: 200 });
  };
  try {
    const o = ['https://veocrm.vercel.app', 'https://veo-territorios.vercel.app'];
    const r = await spaces.ensureCorsOrigins(o);
    assert.deepEqual(r, { cambiado: true, agregados: ['https://veo-territorios.vercel.app'] });
    assert.equal(puts.length, 1);
    const md5 = require('node:crypto').createHash('md5').update(puts[0].body).digest('base64');
    assert.equal(puts[0].headers['content-md5'], md5); assert.match(puts[0].headers.Authorization, /SignedHeaders=[^,]*content-md5/);
    const reglas = puts[0].body.match(/<CORSRule>[\s\S]*?<\/CORSRule>/g);
    assert.equal(reglas.length, 2);
    assert.match(reglas[0], /veocrm\.vercel\.app/);
    assert.match(reglas[1], /<AllowedOrigin>https:\/\/veo-territorios\.vercel\.app<\/AllowedOrigin><AllowedMethod>GET<\/AllowedMethod><AllowedMethod>PUT<\/AllowedMethod><AllowedMethod>HEAD<\/AllowedMethod><AllowedHeader>\*<\/AllowedHeader><MaxAgeSeconds>3000/);
    assert.doesNotMatch(reglas[1], /<ID>|veocrm/);
    assert.deepEqual(await spaces.ensureCorsOrigins(o), { cambiado: false, agregados: [] });
    assert.equal(puts.length, 1);
  } finally { global.fetch = prev; for (const k of ['SPACES_ACCESS_KEY_ID', 'SPACES_SECRET_ACCESS_KEY', 'SPACES_BUCKET', 'SPACES_REGION', 'SPACES_PREFIX']) delete process.env[k]; }
});

// ── Estatus para el portal IA VantaMedia ──
test('portal: semáforo de VEO por pantalla, sin datos de prueba y sin inventar estados', async () => {
  const { analizar } = require('../lib/estatus-portal.js'), camaras = require('../lib/hikconnect.js').cameraList();
  const bien = (o = {}) => ({ brillo: 95, player: { estado: 'En Operación', detalle: 'En línea en VNNOX' }, procesador: { estado: 'Sin Alarma' }, tarjetas: { total: 91, ok: 91, conProblema: 0, problemas: [] }, temperatura: { max: 57 }, telemetria: { actualizado: '2026-12-20T19:47:00Z' }, ...o });
  const tel = o => ({ ...Object.fromEntries(camaras.map(c => [c.id, bien()])), ...o }), A = 'abraham-lincoln-oriente';
  const x = (telemetria, mas = {}) => analizar({ camaras, telemetria, pauta: null, predios: null, ahora: 0, ...mas })?.unidades[0];
  let r = x(tel(), { predios: [{ alias: 'AV. RUIZ CORTINES 100' }, { alias: 'Otro sitio' }], pauta: { capacidad: 6480, pantallas: Object.fromEntries(camaras.map(c => [c.navori, { venta: [{ cliente: 'SECRETO', slots: 3240 }], filler: [] }])) } });
  assert.equal(r.estado, 'verde'); assert.equal(r.pantallas.length, 4); assert.deepEqual(r.sitiosEnOperacion, { total: 2, sinMonitoreo: ['Otro sitio'] });
  assert.deepEqual([r.pantallas[0].sitio, r.pantallas[0].cara, r.pantallas[0].brillo, r.pantallas[0].temperatura, r.pantallas[0].ocupacionHoy], ['Ruiz Cortines', 'Oriente', 95, 57, 50]);
  assert.ok(r.pantallas.every(p => p.consumoKw === null), 'los 19 kW de prueba no salen'); assert.doesNotMatch(JSON.stringify(r), /SECRETO|19 kW/);
  r = x(tel({ [A]: bien({ player: { estado: 'Fuera de línea', detalle: 'Última conexión: ayer' } }) })); assert.equal(r.estado, 'rojo'); assert.equal(r.motivo, 'Abraham Lincoln Oriente, fuera de línea.');
  for (const [p, e] of [['Falla', 'rojo'], ['Alarma', 'rojo'], ['En riesgo', 'amarillo'], ['Sin conexión', 'amarillo']]) assert.equal(x(tel({ [A]: bien({ procesador: { estado: p } }) })).estado, e, p);
  assert.equal(x(tel({ [A]: bien({ brillo: 0 }) })).estado, 'amarillo'); assert.equal(x(tel({ [A]: bien({ brillo: null }) })).estado, 'verde');
  assert.equal(x(tel({ [A]: undefined })).estado, 'amarillo'); assert.equal(x(tel(), { pauta: { pantallas: { RC_ORI: { venta: [], filler: [{ slots: 9 }] } } } }).estado, 'amarillo');
  assert.equal(x(tel(), { pauta: { pantallas: {} } }).estado, 'verde', 'de madrugada, sin pauta de nadie, no es falla');
  assert.equal(x(null), undefined); assert.equal(x({}), undefined);
});
test('portal: expansión (CRM) — rojo con 5 días sin cambios, fases y noticias sin personas ni motivos', () => {
  const { analizar, noticia } = require('../lib/crm-portal.js'), D = 864e5, ahora = Date.parse('2026-12-20T18:00:00Z'), hace = d => new Date(ahora - d * D).toISOString();
  const predios = [{ code: 'P-1', alias: 'Lincoln', phase: 'SEGUIMIENTO', ultimo: hace(1) }, { code: 'P-2', alias: 'Gonzalitos', phase: 'SEGUIMIENTO', on_hold: true, ultimo: hace(30) },
    { code: 'P-3', alias: 'Sendero', phase: 'CIERRE', ultimo: hace(20) }, { code: 'P-4', alias: 'Ruiz Cortines', phase: 'EN_OPERACION', ultimo: hace(2) }, { code: 'P-5', phase: 'PRIMER_CONTACTO', cancelled: true, ultimo: hace(1) }];
  const noticias = [{ kind: 'fase', detail: 'Aprobó el avance a CIERRE. Comentario: Juan Pérez cerró trato por $2M', created_at: hace(1), code: 'P-3', alias: 'Sendero' },
    { kind: 'on_hold', detail: 'Puso el predio en On Hold · Motivo: el dueño Pedro no contesta', created_at: hace(2), code: 'P-2', alias: 'Gonzalitos' },
    { kind: 'documento', detail: 'Adjuntó memoria_calculo', created_at: hace(3), code: 'P-1', alias: 'Lincoln' }, { kind: 'credenciales', detail: 'x', created_at: hace(3) }];
  const x = (dias, mas = {}) => analizar({ predios, ultimo: dias == null ? null : hace(dias), noticias, solicitudes: [{ to_phase: 'CIERRE', created_at: hace(3) }], ahora, ...mas });
  let r = x(1);
  assert.equal(r.id, 'expansion'); assert.equal(r.estado, 'verde'); assert.equal(r.motivo, 'Último cambio en el CRM ayer.'); assert.equal(r.pipeline, 3); assert.equal(r.operacion, 1);
  assert.deepEqual(r.fases.map(f => [f.etiqueta, f.predios, f.enPausa, f.estancados, f.solicitudes]), [['Búsqueda / Factibilidad', 0, 0, 0, 0], ['Primer contacto', 0, 0, 0, 0], ['Seguimiento', 2, 1, 0, 0], ['Cierre', 1, 0, 1, 1], ['En operación', 1, 0, 0, 0]]);
  assert.deepEqual(r.noticias.map(n => n.texto), ['P-3 · Sendero avanzó a Cierre.', 'P-2 · Gonzalitos quedó en pausa.', 'Se adjuntó la memoria de cálculo de P-1 · Lincoln.']);
  assert.doesNotMatch(JSON.stringify(r), /Juan|Pedro|\$2M|dueño/); assert.match(r.resumen, /Últimas noticias/); assert.match(r.resumen, /1 solicitud de avance espera aprobación; 1 con más de 48 horas/);
  assert.equal(x(4).estado, 'verde'); assert.equal(x(5).estado, 'rojo'); assert.equal(x(5).motivo, 'Sin cambios en el CRM desde hace 5 días.'); assert.equal(x(null).estado, 'rojo');
  assert.equal(analizar({ predios: null, ahora }), null, 'sin lectura del CRM no se inventa estado');
  assert.equal(noticia({ kind: 'solicitud', detail: 'Solicitó avance a SEGUIMIENTO', code: 'P-9', created_at: hace(0) }).texto, 'Se pidió pasar P-9 a Seguimiento.');
});
test('portal: sólo entra la identidad que Vercel firma para ia-vantamedia en producción', async () => {
  resetDb(); const { generateKeyPairSync, sign } = require('node:crypto'), hik = require('../lib/hikconnect.js'), vn = require('../lib/vnnox.js');
  const k = generateKeyPairSync('rsa', { modulusLength: 2048 }), otra = generateKeyPairSync('rsa', { modulusLength: 2048 }), b = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  const datos = { iss: 'https://oidc.vercel.com/oeguia', aud: 'https://vercel.com/oeguia', owner_id: 'team_Npu3ko6uPTQo0xCrFL59LVWf', project_id: 'prj_lI9vMROwOejURRJ20Hoxs2mydzIZ', environment: 'production', nbf: 1, exp: Date.now() / 1000 + 600 };
  const tk = (d = {}, llave = k) => { const t = b({ alg: 'RS256', kid: 'uno' }) + '.' + b({ ...datos, ...d }); return 'Bearer ' + t + '.' + sign('RSA-SHA256', Buffer.from(t), llave.privateKey).toString('base64url'); };
  const real = global.fetch, tele = vn.telemetria;
  global.fetch = async (u, o) => String(u).startsWith(datos.iss) ? { ok: true, json: async () => ({ keys: [{ ...k.publicKey.export({ format: 'jwk' }), kid: 'uno' }] }) } : real(u, o);
  try {
    const pide = a => call('GET', 'agente/portal', { extra: a ? { authorization: a } : {} });
    for (const a of ['', 'Bearer x', tk({ environment: 'development' }), tk({ project_id: 'prj_otro' }), tk({ exp: 5 }), tk({}, otra)]) assert.equal((await pide(a)).status, 401);
    assert.equal((await pide(tk())).status, 503, 'sin lectura de VNNOX no se reporta nada');
    vn.telemetria = async () => Object.fromEntries(hik.cameraList().map(c => [c.id, { brillo: 90, player: { estado: 'En Operación' }, procesador: { estado: 'Sin Alarma' } }]));
    const r = await pide(tk()); assert.equal(r.status, 200); assert.equal((r.data || r.body).unidades[0].estado, 'verde');
    assert.equal((await call('POST', 'agente/portal', { extra: { authorization: tk() }, body: {} })).status !== 200, true);
  } finally { global.fetch = real; vn.telemetria = tele; }
});
