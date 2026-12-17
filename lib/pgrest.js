/* VEO Territorios · acceso directo a PostgreSQL (DigitalOcean).
 * Traduce el pequeño subconjunto de consultas estilo PostgREST que usa api/main.js (filtros eq/neq/is/in,
 * select, order, limit, insert/update/delete y llamadas rpc) a SQL parametrizado. Así el resto de la API
 * no cambia y se puede volver a Supabase sólo quitando DATABASE_URL.
 * Nunca se concatena un valor en el SQL: los nombres se validan contra una lista y los valores van como $n.
 */
'use strict';
const TABLES=new Set(['veo_users','veo_predios','veo_documents','veo_comments','veo_requests','veo_activity','veo_login_attempts','veo_agente_destinatarios','veo_agente_envios','veo_agente_recorridos']);
const FUNCS={veo_login_check:['p_keys'],veo_login_fail:['p_key','p_max','p_window_s','p_lock_s'],veo_login_reset:['p_key']};
const IDENT=/^[a-z_][a-z0-9_]{0,62}$/;
const RESERVED=new Set(['select','order','limit','offset']);
const id=n=>{if(!IDENT.test(String(n)))throw new Error('Identificador SQL inválido: '+String(n).slice(0,40));return '"'+n+'"'};
const tbl=t=>{if(!TABLES.has(t))throw new Error('Tabla no permitida: '+String(t).slice(0,40));return id(t)};
// Certificado raíz del proyecto de DigitalOcean (público). Se puede reemplazar con la variable VEO_DB_CA.
const DO_CA=`-----BEGIN CERTIFICATE-----
MIIEQTCCAqmgAwIBAgIUICUncNMZ0ukXNZcB/Fg6D+qBKtswDQYJKoZIhvcNAQEM
BQAwOjE4MDYGA1UEAwwvZTliOGI2OTktOGRhNC00ZTVlLWEyMmEtZDdiNmNhMDhj
NDdjIFByb2plY3QgQ0EwHhcNMjMwNDI1MjMyMjM4WhcNMzMwNDIyMjMyMjM4WjA6
MTgwNgYDVQQDDC9lOWI4YjY5OS04ZGE0LTRlNWUtYTIyYS1kN2I2Y2EwOGM0N2Mg
UHJvamVjdCBDQTCCAaIwDQYJKoZIhvcNAQEBBQADggGPADCCAYoCggGBAMlWJavO
w8BeJ4wT6x3IDKOyBS30o6v0j67U0IkbB666tx/qQS0ZL9Qz3A7IzAgpvr8clrj4
/E771R376q8m8hkbAI8+2KxqCDfd+HJSlYy+RXsGWDko2PfFjGWkGqtjyDnURvqz
YjseJevtW9zJYpUHFFKFhre/5fJz4h367iKcpIXWJpV/IdHWG1sNimrtQpHszbdL
uyK6qqAJQLjS2aS4TSzzBO0J1pKcPApuVAUkDHHQDTG7oyEuini5JC0D6tfLGqYC
gXmaP1xrwNhwwBgNhX/L4N0m94i+FAm7q6oh0LSsb4rLmtjRrnKIYwh9003AyXiD
9XCYhcJGVJGD+qRgBMVNb525BhpQRl46s9TUoLQvReg2Wlf41309cw7QsDcOhlZV
klgOJA9ajHMDNY6v4vkNs0IiLOzxOVjg0jy/oUkAdou+2U5SVXaH++9hrVcr8iJb
RcOc+/4EYUNbYfYjWeBGbKjfiB5fULmAugvbT+8xDYUnMQzZZfJqX14gmQIDAQAB
oz8wPTAdBgNVHQ4EFgQUO/hK9oZU4Nd4FW0AZyQEib+t7eAwDwYDVR0TBAgwBgEB
/wIBADALBgNVHQ8EBAMCAQYwDQYJKoZIhvcNAQEMBQADggGBALiV1eChlrv6QN9Z
QwQB0yeXSeRFQ1sVwVznU2EX6kY2rKloaEqOA0+7kYcRtj0NK3Q5GUGQV2meIo4W
dwUf/UjRArsiSK+0L1gaehDJ9VwcoY8fdjYCQVzC0gx6utrTSmaMwVVWb3MmoSe+
M3PlLVXw4HoG3C0Ul/uocECwdNVSJ7K8UEB/iYk9HfT6c1Zx1fSwelAkROA7g6Gg
JuIPnh7axM9ORUHWNxOAdATIcM6jMuG3w4RTeL8Xxx2HliQMJkcs85KenMdQ+84G
ockpPr6svQrKysUgs7Qur7ZFLlOBOyeUnvJG+OA7Jg+08mKdSI96ptGAtTZiEQks
Fzmk1BMkyq4jxAumwZBGZ5I6yIm+Wua1M+2Uwcj2p3lswuCcCPahd3zzKykbRbPq
KSru/T9ewLbOCys+9h0e0Ba7aC/g+MDj99Sxg4zp1dpqMc2RimPpDloUjy3VU4UO
L8PQjohOEDtNcfycaGw5G8JWhy5E6/oU4ILe2USk17+UW0e0Hw==
-----END CERTIFICATE-----`;

function where(query,values){
 const parts=[];
 for(const [k,raw] of Object.entries(query||{})){
  if(RESERVED.has(k)||raw===undefined||raw===null)continue;
  const s=String(raw),dot=s.indexOf('.');if(dot<1)throw new Error('Filtro inválido en '+k);
  const op=s.slice(0,dot),val=s.slice(dot+1),col=id(k);
  if(op==='eq'||op==='neq'||op==='gt'||op==='gte'||op==='lt'||op==='lte'){values.push(val);parts.push(`${col} ${{eq:'=',neq:'<>',gt:'>',gte:'>=',lt:'<',lte:'<='}[op]} $${values.length}`)}
  else if(op==='is'){if(val==='null')parts.push(`${col} is null`);else if(val==='true'||val==='false')parts.push(`${col} is ${val}`);else throw new Error('Filtro is inválido')}
  else if(op==='in'){const m=/^\((.*)\)$/.exec(val);if(!m)throw new Error('Filtro in inválido');values.push(m[1]===''?[]:m[1].split(','));parts.push(`${col}::text = any($${values.length}::text[])`)}
  else throw new Error('Operador no soportado: '+op);
 }
 return parts.length?' where '+parts.join(' and '):'';
}
function orderBy(order){
 if(!order)return '';
 return ' order by '+String(order).split(',').map(p=>{const [c,...mods]=p.split('.');let s=id(c);for(const m of mods){if(m==='asc'||m==='desc')s+=' '+m;else if(m==='nullsfirst')s+=' nulls first';else if(m==='nullslast')s+=' nulls last';else throw new Error('Orden inválido')}return s}).join(', ');
}
function columns(select){if(!select||select==='*')return '*';return String(select).split(',').map(c=>id(c.trim())).join(', ')}
// Devuelve {text, values, mode}; mode='rows' (lista de filas) o 'scalar' (rpc).
function build(table,{query={},method='GET',data}={}){
 const values=[];
 if(table.startsWith('rpc/')){
  const fn=table.slice(4),args=FUNCS[fn];if(!args)throw new Error('Función no permitida: '+fn.slice(0,40));
  const named=Object.keys(data||{}).map(k=>{if(!args.includes(k))throw new Error('Argumento no permitido: '+k);values.push(data[k]);return `${id(k)} => $${values.length}`});
  return {text:`select ${id(fn)}(${named.join(', ')}) as r`,values,mode:'scalar'};
 }
 const t=tbl(table);
 if(method==='GET'){
  const lim=query.limit!=null?Number(query.limit):null;if(lim!==null&&!(Number.isInteger(lim)&&lim>=0))throw new Error('limit inválido');
  const off=query.offset!=null?Number(query.offset):null;if(off!==null&&!(Number.isInteger(off)&&off>=0))throw new Error('offset inválido');
  const w=where(query,values);
  return {text:`select ${columns(query.select)} from ${t}${w}${orderBy(query.order)}${lim!==null?' limit '+lim:''}${off!==null?' offset '+off:''}`,values,mode:'rows'};
 }
 if(method==='POST'){
  const rows=Array.isArray(data)?data:[data];if(!rows.length||rows.some(r=>!r||typeof r!=='object'))throw new Error('Datos de inserción inválidos');
  const cols=[...new Set(rows.flatMap(Object.keys))];if(!cols.length)throw new Error('Inserción sin columnas');
  const tuples=rows.map(r=>'('+cols.map(c=>{if(r[c]===undefined)return 'default';values.push(r[c]);return '$'+values.length}).join(', ')+')');
  return {text:`insert into ${t} (${cols.map(id).join(', ')}) values ${tuples.join(', ')} returning *`,values,mode:'rows'};
 }
 if(method==='PATCH'){
  const entries=Object.entries(data||{}).filter(([,v])=>v!==undefined);if(!entries.length)throw new Error('Actualización sin columnas');
  const set=entries.map(([k,v])=>{values.push(v);return `${id(k)} = $${values.length}`}).join(', ');
  const w=where(query,values);if(!w)throw new Error('Actualización sin filtro bloqueada');
  return {text:`update ${t} set ${set}${w} returning *`,values,mode:'rows'};
 }
 if(method==='DELETE'){
  const w=where(query,values);if(!w)throw new Error('Borrado sin filtro bloqueado');
  return {text:`delete from ${t}${w} returning *`,values,mode:'rows'};
 }
 throw new Error('Método no soportado: '+method);
}

let pool=null;
function config(url){
 const u=new URL(url);
 return {host:u.hostname,port:Number(u.port||5432),user:decodeURIComponent(u.username),password:decodeURIComponent(u.password),database:decodeURIComponent(u.pathname.replace(/^\//,''))||'defaultdb',
  // TLS verificado contra la CA del proyecto. El certificado del servidor no lleva el nombre de host
  // (CN=postgresql-1), por eso se valida la cadena y no el nombre, igual que sslmode=verify-ca.
  ssl:{ca:(process.env.VEO_DB_CA||DO_CA).replace(/\\n/g,'\n'),rejectUnauthorized:true,checkServerIdentity:()=>undefined},
  max:Number(process.env.VEO_DB_POOL_MAX||2),idleTimeoutMillis:5000,maxLifetimeSeconds:60,connectionTimeoutMillis:8000,statement_timeout:15000,query_timeout:20000,application_name:'veo-territorios'};
}
function getPool(){
 if(pool)return pool;
 const {Pool,types}=require('pg');
 const base1184=types.getTypeParser(1184);
 // Mismo formato que devolvía Supabase/PostgREST: ids numéricos, fechas ISO y "date" como texto AAAA-MM-DD.
 const custom={20:v=>v===null?null:Number(v),1184:v=>v===null?null:base1184(v).toISOString(),1114:v=>v===null?null:new Date(v+'Z').toISOString(),1082:v=>v};
 pool=new Pool({...config(process.env.DATABASE_URL),types:{getTypeParser:(oid,fmt)=>custom[oid]||types.getTypeParser(oid,fmt)}});
 pool.on('error',e=>console.error('DB pool',e.code||e.message));
 // El servidor de DigitalOcean admite pocas conexiones (25, compartidas con otras bases). Las funciones de Vercel
 // que quedan suspendidas conservaban sus conexiones abiertas y las agotaban (error 53300). attachDatabasePool
 // cierra las conexiones inactivas antes de que Vercel suspenda la instancia.
 try{require('@vercel/functions').attachDatabasePool(pool)}catch(e){console.error('attachDatabasePool',e.message)}
 return pool;
}
async function query(table,opts){
 const {text,values,mode}=build(table,opts);
 const r=await getPool().query({text,values});
 return mode==='scalar'?(r.rows[0]?r.rows[0].r:null):r.rows;
}
const enabled=()=>!!String(process.env.DATABASE_URL||'').trim()&&String(process.env.VEO_DB_PROVIDER||'').trim().toLowerCase()!=='supabase';
// Consulta SQL fija escrita en el servidor (nunca con texto del usuario): reportes agregados como la pauta de Navori.
async function raw(text,values=[]){return (await getPool().query({text,values})).rows}
module.exports={build,query,enabled,config,raw};
