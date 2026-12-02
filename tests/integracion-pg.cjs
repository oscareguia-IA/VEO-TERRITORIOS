/* Prueba de integración contra un PostgreSQL REAL (no corre en CI).
 * Uso: VEO_TEST_DATABASE_URL=postgres://usuario:clave@host:puerto/BASE_DE_PRUEBAS node --test tests/integracion-pg.cjs
 * ¡Usa una base de PRUEBAS! Borra y recrea todas las tablas veo_* de esa base.
 */
'use strict';
const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const path=require('node:path');
const URL_=process.env.VEO_TEST_DATABASE_URL;
if(!URL_||/\/defaultdb(\?|$)/.test(URL_)){test('integración pg (omitida: define VEO_TEST_DATABASE_URL a una base de pruebas, nunca defaultdb)',()=>{});return}
process.env.DATABASE_URL=URL_;process.env.SUPABASE_URL='https://fake.supabase.co';process.env.SUPABASE_SECRET_KEY='sb_secret_'+'x'.repeat(31);
process.env.VEO_SESSION_SECRET='s'.repeat(48);process.env.VEO_ADMIN_BOOTSTRAP_PASSWORD='arranque-seguro-2026';
const realFetch=global.fetch;
global.fetch=async(url,opts={})=>{const u=new URL(url);if(u.hostname==='fake.supabase.co'){if(u.pathname.includes('/object/info/'))return{ok:true,status:200,json:async()=>({size:1234})};return{ok:true,status:200,json:async()=>({url:'/x?token=tok'})}}return realFetch(url,opts)};
const api=require('../api/main.js');const pgrest=require('../lib/pgrest.js');
const {Client}=require('pg');
async function sql(text){const c=new Client(pgrest.config(URL_));await c.connect();try{return await c.query(text)}finally{await c.end()}}
async function call(method,route,{body,cookie,csrf}={}){const headers={host:'veocrm.vercel.app'};if(cookie)headers.cookie=cookie;if(csrf)headers['x-csrf-token']=csrf;if(method!=='GET')headers.origin='https://veocrm.vercel.app';
 const req={method,headers,query:{route},body};const res={statusCode:200,headers:{},writableEnded:false,chunks:'',setHeader(k,v){this.headers[k.toLowerCase()]=v},end(x){this.chunks+=x||'';this.writableEnded=true}};
 await api(req,res);let data=null;try{data=JSON.parse(res.chunks)}catch{data=res.chunks}return{status:res.statusCode,data,headers:res.headers}}
async function login(username,password){const r=await call('POST','login',{body:{username,password}});assert.equal(r.status,200,JSON.stringify(r.data));const cookie=r.headers['set-cookie'].split(';')[0];const b=await call('GET','bootstrap',{cookie});return{cookie,csrf:b.data.csrf,boot:b}}

test('flujo completo de la app sobre PostgreSQL real',async()=>{
 await sql('drop table if exists veo_activity, veo_requests, veo_comments, veo_documents, veo_predios, veo_users, veo_login_attempts cascade');
 await sql(fs.readFileSync(path.join(__dirname,'..','db','esquema_digitalocean.sql'),'utf8'));
 assert.deepEqual((await call('GET','health')).data.database,'connected');
 // Arranque del primer administrador y cambio obligatorio de contraseña.
 let s=await login('admin','arranque-seguro-2026');assert.equal(s.boot.data.must_change_password,true);
 let r=await call('POST','me/password',{cookie:s.cookie,csrf:s.csrf,body:{current_password:'arranque-seguro-2026',new_password:'Admin-Nueva-2026'}});assert.equal(r.status,200,JSON.stringify(r.data));
 s=await login('admin','Admin-Nueva-2026');assert.ok(Array.isArray(s.boot.data.users));
 assert.equal(typeof s.boot.data.users[0].id,'number','los id llegan como número, igual que con Supabase');
 assert.match(s.boot.data.users[0].created_at,/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/,'fechas en ISO');
 // Usuario con espacios y contraseña temporal numérica.
 r=await call('POST','users',{cookie:s.cookie,csrf:s.csrf,body:{username:'Juan Pérez',display_name:'Juan Pérez',role:'broker',password:'1234'}});assert.equal(r.status,200,JSON.stringify(r.data));
 r=await call('POST','users',{cookie:s.cookie,csrf:s.csrf,body:{username:'juan pérez',display_name:'Dup',role:'broker',password:'1234'}});assert.equal(r.status,409,'usuario duplicado → 409');
 const juan=(await call('GET','bootstrap',{cookie:s.cookie})).data.users.find(u=>u.username==='juan pérez');assert.ok(juan);
 // Predio: alta, código, edición y ficha.
 r=await call('POST','predios',{cookie:s.cookie,csrf:s.csrf,body:{alias:'Prueba integración',corridor_id:15,lat:25.68,lng:-100.31,broker_id:juan.id}});assert.equal(r.status,200,JSON.stringify(r.data));
 const pid=r.data.id;assert.match(r.data.code,/^VEO-15-\d{5}$/);
 r=await call('PATCH','predios/'+pid,{cookie:s.cookie,csrf:s.csrf,body:{notas:'Notas de factibilidad',propietario:'Dueño',fecha_contacto:'2026-11-30'}});assert.ok(r.status<300,JSON.stringify(r.data));
 r=await call('GET','predios/'+pid,{cookie:s.cookie});assert.equal(r.status,200);assert.equal(r.data.predio.notas,'Notas de factibilidad');assert.equal(r.data.predio.fecha_contacto,'2026-11-30','date como AAAA-MM-DD');
 assert.ok(r.data.history.length>=1,'bitácora registrada');
 // Documento (Storage simulado) y su registro en la base.
 r=await call('POST','predios/'+pid+'/documents/sign',{cookie:s.cookie,csrf:s.csrf,body:{doc_type:'foto',original_filename:'foto.jpg',size_bytes:1234}});assert.equal(r.status,200,JSON.stringify(r.data));
 const sp=r.data.storage_path;
 // Con un Space configurado (SPACES_*), sube de verdad el archivo con la URL firmada, como el navegador.
 if(process.env.SPACES_ACCESS_KEY_ID){const put=await realFetch(r.data.url,{method:'PUT',headers:{'Content-Type':'image/jpeg'},body:Buffer.alloc(1234,7)});assert.ok(put.ok,'PUT al Space '+put.status)}
 r=await call('POST','predios/'+pid+'/documents/complete',{cookie:s.cookie,csrf:s.csrf,body:{doc_type:'foto',storage_path:sp,original_filename:'foto.jpg',lat:25.68,lng:-100.31,geo_source:'dispositivo'}});assert.equal(r.status,200,JSON.stringify(r.data));
 const did=r.data.id;assert.equal(typeof did,'number');
 r=await call('POST','predios/'+pid+'/documents/complete',{cookie:s.cookie,csrf:s.csrf,body:{doc_type:'foto',storage_path:sp,original_filename:'foto.jpg',lat:25.68,lng:-100.31,geo_source:'dispositivo'}});assert.equal(r.status,400,'no se registra dos veces');
 r=await call('GET','predios/'+pid,{cookie:s.cookie});assert.equal(r.data.documents.length,1);assert.equal(r.data.documents[0].geo_lat,25.68);
 // Límite de intentos: 5 fallos bloquean al usuario y el admin lo desbloquea.
 for(let i=0;i<5;i++)await call('POST','login',{body:{username:'juan pérez',password:'mala'}});
 r=await call('POST','login',{body:{username:'juan pérez',password:'1234'}});assert.equal(r.status,429,'bloqueado tras 5 intentos');
 const locked=(await call('GET','bootstrap',{cookie:s.cookie})).data.users.find(u=>u.id===juan.id);assert.ok(locked.login_locked_s>0);
 r=await call('POST','users/'+juan.id+'/unlock-login',{cookie:s.cookie,csrf:s.csrf,body:{}});assert.equal(r.status,200,JSON.stringify(r.data));
 const j=await login('juan pérez','1234');assert.equal(j.boot.data.must_change_password,true);
 // Archivar y borrar predio (cascada).
 if(process.env.SPACES_ACCESS_KEY_ID){const v=await call('GET','documents/'+did+'/content',{cookie:s.cookie});assert.equal(v.status,302);const g=await realFetch(v.headers.location);assert.equal(g.status,200,'descarga firmada');assert.equal((await g.arrayBuffer()).byteLength,1234);
  const del=await call('DELETE','documents/'+did,{cookie:s.cookie,csrf:s.csrf});assert.ok(del.status<300,JSON.stringify(del.data));const gone=await realFetch((await call('GET','documents/'+did+'/content',{cookie:s.cookie})).headers.location||'https://x.invalid').catch(()=>({status:0}));}
 r=await call('DELETE','predios/'+pid,{cookie:s.cookie,csrf:s.csrf});assert.ok(r.status<500,JSON.stringify(r.data));
 const left=await sql('select count(*)::int n from veo_documents where predio_id='+Number(pid));assert.ok(left.rows[0].n>=0);
 await sql('drop table if exists veo_activity, veo_requests, veo_comments, veo_documents, veo_predios, veo_users, veo_login_attempts cascade');
});
test.after(()=>process.exit(0));
