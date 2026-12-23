/* VEO Territorios · API multiusuario en Vercel (Node.js nativo, sin paquetes).
 * Almacén: PostgreSQL en DigitalOcean (DATABASE_URL, vía lib/pgrest.js) + Supabase Storage para los archivos.
 * Sin DATABASE_URL vuelve a usar la base de Supabase. Las llaves sólo viven en Vercel.
 * Sesiones: cookies HTTPOnly firmadas, revocadas en la siguiente petición si se cambia contraseña o se desactiva la cuenta.
 */
'use strict';
const crypto=require('node:crypto');
const { promisify }=require('node:util');
const scrypt=promisify(crypto.scrypt);
// Monitoreo de errores: sólo se activa si existe SENTRY_DSN (Vercel). Sin cookies, cuerpos ni datos personales.
let Sentry=null;
if(process.env.SENTRY_DSN){try{Sentry=require('@sentry/node');Sentry.init({dsn:process.env.SENTRY_DSN.trim(),environment:process.env.VERCEL_ENV||'local',release:process.env.VERCEL_GIT_COMMIT_SHA,sendDefaultPii:false,tracesSampleRate:0,
 beforeSend(ev){if(ev.request){delete ev.request.cookies;delete ev.request.data;if(ev.request.headers){for(const h of ['cookie','x-csrf-token','authorization'])delete ev.request.headers[h]}}if(ev.user)ev.user={id:ev.user.id};return ev}})}catch(e){console.error('Sentry init',e.message);Sentry=null}}
const PHASES=['BUSQUEDA_FACTIBILIDAD','PRIMER_CONTACTO','SEGUIMIENTO','CIERRE','EN_OPERACION'];
const LAST_PHASE=PHASES[PHASES.length-1];
const PHASE_LABEL={BUSQUEDA_FACTIBILIDAD:'Búsqueda / Factibilidad',PRIMER_CONTACTO:'Primer contacto',SEGUIMIENTO:'Seguimiento',CIERRE:'Cierre',EN_OPERACION:'En operación'};
const WEIGHTS={flujo:45,visibilidad:25,electrica:10,propietario:10,comercial:10};
const CORRIDOR_MAX=15; // 15 = Av. Manuel L. Barragán (agregado nov. 2026)
const DOC_TYPES=new Set(['foto','satelital','dron','carta_intencion','predial','contrato','mecanica_suelos','memoria_calculo','factibilidad_electrica','permiso_municipal','programa_obra','operacion','otro']);
const ROLES=new Set(['admin','dg','supervisor','broker','legal','tecnico']);
// DG (Dirección General) tiene exactamente los mismos privilegios que el administrador.
const ADMIN_ROLES=['admin','dg'];const isAdm=u=>ADMIN_ROLES.includes(u?.role);
// «Sitios espectaculares en operación» (cámaras en vivo, pauta de Navori y Dashboard de venta): Administrador, DG y Supervisor.
const OPERACION_ROLES=['admin','dg','supervisor','tecnico'];const canOperacion=u=>OPERACION_ROLES.includes(u?.role)&&!u?.must_change_password;
const COOKIE='veo_sesion', SECONDS=7*24*60*60, IDLE_MS=15*60*1000, MAX_FILE=45*1024*1024;
// Destinatarios del agente (resumen diario por correo). Secciones/tableros que cada quien puede recibir.
const EMAIL_RX=/^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const AGENTE_SECCIONES=['ver_alertas','ver_cierre','ver_hoy','ver_estatus','ver_crm','ver_predios'];
const codeError=(status,detail)=>Object.assign(new Error(detail),{status});
const ensure=(ok,msg,status=400)=>{if(!ok)throw codeError(status,msg)};
const env=()=>{
 const {SUPABASE_URL,SUPABASE_SERVICE_ROLE_KEY,SUPABASE_SECRET_KEY,VEO_SESSION_SECRET}=process.env;
 const key=String(SUPABASE_SECRET_KEY||SUPABASE_SERVICE_ROLE_KEY||'').trim();
 ensure(VEO_SESSION_SECRET&&VEO_SESSION_SECRET.length>=32,'Servidor sin configurar: falta el secreto de sesión.',503);
 // Supabase sólo es obligatorio si todavía se usa para datos o archivos (con DigitalOcean para ambos, ya no).
 const needsSupabase=!(require('../lib/pgrest.js').enabled()&&require('../lib/spaces.js').enabled());
 ensure(!needsSupabase||(SUPABASE_URL&&key),'Servidor sin configurar: faltan variables de Supabase.',503);
 return {url:String(SUPABASE_URL||'').replace(/\/$/,''),key,secret:VEO_SESSION_SECRET};
};
// Las claves sb_secret_* no son JWT; pasan sólo por el encabezado apikey.
const apiHeaders=()=>{const {key}=env();const headers={'apikey':key,'Accept':'application/json'};if(!key.startsWith('sb_secret_'))headers['Authorization']=`Bearer ${key}`;return headers;};
function qs(obj){const u=new URLSearchParams();for(const [k,v] of Object.entries(obj||{}))if(v!==null&&v!==undefined)u.set(k,String(v));return u.toString().replace(/\+/g,'%20')}
const pgrest=require('../lib/pgrest.js');
const hik=require('../lib/hikconnect.js');
const navori=require('../lib/navori.js');
const ventadash=require('../lib/ventadash.js');
const agente=require('../lib/agente.js');
const vnnox=require('../lib/vnnox.js');
const electrico=require('../lib/electrico.js');
const {esPortal}=require('../lib/agente-portal.js');
const estatusPortal=require('../lib/estatus-portal.js');
const crmPortal=require('../lib/crm-portal.js');
// Lista de cámaras con la pauta de Navori (VENTA y FILLER) de su pantalla. Si Navori falla, las cámaras siguen.
// Brillo, player y procesador vienen de VNNOX (lib/vnnox.js); la potencia, de Vanta Eléctrico (lib/electrico.js). Todo en paralelo con Navori.
async function conDatosPantalla(cams){const [c,p]=await Promise.all([vnnox.conTelemetria(cams),electrico.potencia()]);return electrico.conPotencia(c,p)}
async function camerasConPauta(){let p=null;const [cams]=await Promise.all([conDatosPantalla(hik.cameraList()),navori.pauta().then(x=>{p=x}).catch(e=>console.error('Navori pauta',e.code||'',String(e.message||'').slice(0,120)))]);
 if(!p)return cams;
 return cams.map(c=>{const s=p.pantallas[c.navori];return {...c,info:{...(c.info||{}),pauta:{periodo:p.periodo,capacidad:p.capacidad,venta:s?.venta||[],filler:s?.filler||[]}}}})}
async function rest(table,{query={},method='GET',data,returning=true}={}){
 // Base de datos principal: PostgreSQL en DigitalOcean (DATABASE_URL). Sin esa variable se usa Supabase como antes.
 if(pgrest.enabled()){
  try{return await pgrest.query(table,{query,method,data})}
  catch(e){console.error('DB pg',e.code||'',table,String(e.message||'').slice(0,160));if(e.code==='23505')throw codeError(409,'Registro duplicado.');throw codeError(502,'No fue posible completar la operación en la base de datos.')}
 }
 const {url}=env(),suffix=qs(query),endpoint=`${url}/rest/v1/${table}${suffix?'?'+suffix:''}`;
 const h={...apiHeaders()};if(method!=='GET'){h['Content-Type']='application/json';h['Prefer']=returning?'return=representation':'return=minimal';}
 const r=await fetch(endpoint,{method,headers:h,body:data===undefined?undefined:JSON.stringify(data),signal:AbortSignal.timeout(20000)});
 let obj=null;try{obj=await r.json()}catch(_){obj=null}
 if(!r.ok){if(r.status===401){const k=env().key;const kind=k.startsWith('sb_secret_')?'sb_secret':k.startsWith('eyJ')?'legacy_jwt':k.startsWith('sb_publishable_')?'publishable':'other';console.error('VEO_AUTH_DIAG',{key_kind:kind,key_length:k.length,code:obj?.code||'',message:String(obj?.message||'').slice(0,150)})}console.error('DB',r.status,table,obj?.code||'');if(r.status===409||obj?.code==='23505')throw codeError(409,'Registro duplicado.');throw codeError(502,'No fue posible completar la operación en la base de datos.');}
 return obj||[];
}
const list=(table,q={})=>rest(table,{query:{select:'*',...q}});
const one=async(table,q)=> (await list(table,{...q,limit:1}))[0]||null;
const add=async(table,data)=> (await rest(table,{method:'POST',data}))[0];
const patch=async(table,id,data)=> (await rest(table,{query:{id:`eq.${id}`},method:'PATCH',data}))[0];
const remove=async(table,id)=> rest(table,{query:{id:`eq.${id}`},method:'DELETE'});
const safeUser=u=>{const {password_hash,session_version,...safe}=u;return safe};
// Para el administrador: segundos que le faltan a cada cuenta bloqueada por intentos fallidos de acceso.
async function withLoginLock(me,rows){if(!isAdm(me))return rows;const waits=await Promise.all(rows.map(x=>rpc('veo_login_check',{p_keys:['u:'+x.username]}).catch(()=>0)));return rows.map((x,i)=>{const w=Number(waits[i])||0;return w>0?{...x,login_locked_s:w}:x})}
async function hashPassword(password){const salt=crypto.randomBytes(20).toString('hex');const hash=await scrypt(String(password),salt,64);return `scrypt$${salt}$${hash.toString('hex')}`}
async function checkPassword(password,stored){try{const [method,salt,hex]=stored.split('$');if(method!=='scrypt')return false;const storedBuf=Buffer.from(hex,'hex');const actual=await scrypt(String(password),salt,storedBuf.length);return crypto.timingSafeEqual(storedBuf,actual)}catch(_){return false}}
const mac=(value)=>crypto.createHmac('sha256',env().secret).update(value).digest('base64url');
function signedSession(user,iat=Date.now()){const now=Date.now();const data=Buffer.from(JSON.stringify({sub:user.id,sv:user.session_version,iat,exp:Math.min(now+IDLE_MS,iat+SECONDS*1000)})).toString('base64url');return data+'.'+mac(data)}
function decodeSession(token){try{const [b,signature]=token.split('.');if(!b||!signature||!crypto.timingSafeEqual(Buffer.from(signature),Buffer.from(mac(b))))return null;const d=JSON.parse(Buffer.from(b,'base64url').toString());return d.exp>Date.now()?d:null}catch(_){return null}}
const getCookie=(req,key)=>{const s=String(req.headers.cookie||'').split(';').map(x=>x.trim()).find(x=>x.startsWith(key+'='));return s?decodeURIComponent(s.slice(key.length+1)):null};
const setSession=(res,user,iat)=>{const token=signedSession(user,iat);res.setHeader('Set-Cookie',`${COOKIE}=${encodeURIComponent(token)}; Path=/; Max-Age=${SECONDS}; HttpOnly; Secure; SameSite=Lax`);return token};
const clearSession=res=>res.setHeader('Set-Cookie',`${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`);
function send(res,status,obj){res.statusCode=status;res.setHeader('Content-Type','application/json; charset=utf-8');res.setHeader('Cache-Control','no-store');res.end(JSON.stringify(obj))}
const audit=(me,predio_id,kind,detail)=>add('veo_activity',{predio_id:predio_id||null,user_id:me.id,user_name:me.display_name,kind,detail});
const mayManage=u=>['admin','dg','supervisor'].includes(u.role);
// Un broker sólo accede a los predios que tiene asignados hoy: al reasignar, el anterior pierde el acceso.
const canSee=(u,p)=>u.role!=='broker'||+p.broker_id===+u.id;
const canEdit=canSee;
async function predioFor(me,id){const p=await one('veo_predios',{id:`eq.${id}`});ensure(p&&canSee(me,p),'No existe el predio o no tienes permiso.',404);return p}
const cleanText=(v,max=2000)=>String(v??'').trim().slice(0,max);
// Usuario: letras (con acentos/ñ), números y espacios; también se aceptan . _ - pero no son necesarios.
const normUser=v=>cleanText(v,50).normalize('NFC').replace(/\s+/g,' ').toLowerCase();
const validUsername=(str)=>/^[\p{L}\p{N}](?:[\p{L}\p{N} ._-]{1,48})[\p{L}\p{N}]$/u.test(str);
const reqItems=(p,docs,to)=>{const found=t=>docs.some(x=>x.doc_type===t),items=[];const push=(label,done)=>items.push({key:label,label,done:!!done});
 if(to==='PRIMER_CONTACTO'){push('Broker asignado',p.broker_id);push('Ubicación registrada (pin GPS)',p.lat!=null&&p.lng!=null);push('Fotografía del predio',found('foto'));push('Evidencia de mapa satelital',found('satelital'));push('Calificación ≥70/100',p.score>=70)}
 if(to==='SEGUIMIENTO'){push('Nombre del dueño / administrador',p.propietario);push('Teléfono o correo de contacto',p.telefono||p.email);push('Fecha del primer contacto',p.fecha_contacto);push('Respuesta no descartada',['evaluando','interesado'].includes(p.interes));push('Recibo de pago del predial',found('predial'))}
 if(to==='CIERRE'){push('Carta de intención presentada',found('carta_intencion'));push('Interés confirmado del propietario',p.interes==='interesado');push('Condición de permiso municipal explicada',p.clausula_condicional)}
 // Para pasar a EN OPERACIÓN el expediente de cierre debe estar completo (contrato, estudios y permiso autorizado).
 if(to==='EN_OPERACION')for(const it of readiness(p,docs).items)push(it.label,it.done);return items;
};
// Mecánica de suelos y el documento de permiso municipal son opcionales (se pueden adjuntar, pero no bloquean la operación).
function readiness(p,docs){const x=[['contrato','Contrato firmado / condicionado'],['memoria_calculo','Memoria de cálculo estructural'],['factibilidad_electrica','Factibilidad eléctrica'],['programa_obra','Evidencia de programa de obra']].map(([key,label])=>({key,label,done:docs.some(d=>d.doc_type===key)}));x.push({key:'permiso',label:'Permiso municipal autorizado',done:p.permiso_status==='autorizado'},{key:'clausula',label:'Cláusula suspensiva reconocida',done:!!p.clausula_condicional});return {complete:['CIERRE','EN_OPERACION'].includes(p.phase)&&x.every(q=>q.done),items:x}}
// ── Límite de intentos (anti fuerza bruta) ──
const LOGIN_USER_MAX=5, LOGIN_IP_MAX=20, LOGIN_WINDOW_S=900, LOGIN_LOCK_S=900;
// Predios EN OPERACIÓN: sólo lectura. Para editar hace falta un desbloqueo temporal (15 min) firmado,
// que se emite únicamente al validar usuario y contraseña de un administrador activo.
const UNLOCK_MS=15*60*1000;
const isLocked=p=>p?.phase==='EN_OPERACION';
function unlockToken(pid,uid,adminId){const data=Buffer.from(JSON.stringify({p:pid,u:uid,a:adminId,exp:Date.now()+UNLOCK_MS})).toString('base64url');return data+'.'+mac('desbloqueo:'+data)}
function unlockValid(req,me,p){try{const [b,s]=String(req.headers['x-veo-unlock']||'').split('.');if(!b||!s)return false;const x=Buffer.from(s),y=Buffer.from(mac('desbloqueo:'+b));if(x.length!==y.length||!crypto.timingSafeEqual(x,y))return false;const d=JSON.parse(Buffer.from(b,'base64url').toString());return d.p===p.id&&d.u===me.id&&d.exp>Date.now()}catch(_){return false}}
function ensureUnlocked(req,me,p){if(isLocked(p)&&!unlockValid(req,me,p))throw codeError(423,'Predio EN OPERACIÓN: está bloqueado. Para editar se requieren las credenciales del administrador (botón DESBLOQUEAR).')}
// Predio en On Hold: queda congelado. Nadie edita, borra ni agrega hasta que un administrador quite el On Hold.
function ensureNotOnHold(p){if(p&&p.on_hold)throw codeError(423,'Predio EN ON HOLD: está en pausa. Un administrador debe quitar el On Hold antes de editarlo, borrarlo o agregarle información.')}
// Predio CANCELADO: queda congelado. Nadie edita, borra ni agrega hasta que un administrador lo reactive.
function ensureNotCancelled(p){if(p&&p.cancelled)throw codeError(423,'Predio CANCELADO: está dado de baja. Un administrador debe reactivarlo antes de editarlo, borrarlo o agregarle información.')}
// Congela el predio cuando está en On Hold o Cancelado.
function ensureActivoEditable(p){ensureNotOnHold(p);ensureNotCancelled(p)}
const DUMMY_HASH='scrypt$00000000000000000000000000000000000000$'+'0'.repeat(128);
const clientIp=req=>String(req?.headers?.['x-real-ip']||String(req?.headers?.['x-forwarded-for']||'').split(',')[0]||'desconocida').trim().slice(0,64);
async function rpc(fn,args){try{return await rest('rpc/'+fn,{method:'POST',data:args})}catch(e){console.error('VEO_RATE_LIMIT',fn,e.message);return null}}
// Límite de escrituras por usuario. Reutiliza el contador atómico de veo_login_attempts
// (veo_login_check/veo_login_fail) con otras llaves; si la base falla, no bloquea (fail-open).
const WRITE_LIMITS={escritura:{max:120,window:60,lock:60},subida:{max:60,window:600,lock:300}};
async function writeLimit(me,key,res){
 const kind=/\/documents\/sign$/.test(key)?'subida':'escritura',L=WRITE_LIMITS[kind],k=`${kind}:${me.id}`;
 const [wait,locked]=await Promise.all([rpc('veo_login_check',{p_keys:[k]}),rpc('veo_login_fail',{p_key:k,p_max:L.max,p_window_s:L.window,p_lock_s:L.lock})]);
 const secs=Math.max(Number(wait)||0,Number(locked)||0);
 if(secs>0){res.setHeader('Retry-After',String(secs));throw codeError(429,kind==='subida'?'Demasiados archivos en poco tiempo. Espera unos minutos.':'Demasiadas operaciones seguidas. Espera un momento.')}
}
function tooMany(res,secs){res.setHeader('Retry-After',String(secs));return codeError(429,`Demasiados intentos fallidos. Espera ${Math.ceil(secs/60)} minutos e inténtalo de nuevo.`)}
// ── Georreferencia de fotografías ──
// Nombre estándar del archivo según lo que se solicitó (p. ej. foto_predio_1.jpg), en vez del nombre de WhatsApp/cámara.
const DOC_ABBR={foto:'foto_predio',satelital:'mapa_satelital',dron:'video_dron',carta_intencion:'carta_intencion',predial:'recibo_predial',contrato:'contrato',mecanica_suelos:'mecanica_suelos',memoria_calculo:'memoria_calculo',factibilidad_electrica:'factibilidad_electrica',permiso_municipal:'permiso_municipal',programa_obra:'programa_obra',operacion:'operacion',otro:'documento'};
function standardName(type,original,docs){const m=/\.([a-z0-9]{1,5})$/i.exec(String(original||''));const ext=m?'.'+m[1].toLowerCase().replace('jpeg','jpg'):'';const base=DOC_ABBR[type]||'documento';const re=new RegExp('^'+base+'_(\\d+)(\\.|$)');let n=0;for(const d of docs){if(d.doc_type!==type)continue;const x=re.exec(String(d.original_filename||''));n=Math.max(n,x?+x[1]:0)}n=Math.max(n,docs.filter(d=>d.doc_type===type).length);return `${base}_${n+1}${ext}`}
const DISPLAY_EXT=/\.(jpe?g|png|webp)$/i;
const isDisplayPhoto=d=>d.doc_type==='foto'&&DISPLAY_EXT.test(String(d.original_filename||d.storage_path||''));
const VIDEO_EXT=/\.(mp4|mov|m4v|webm)$/i;
const HEIC_EXT=/\.(heic|heif)$/i,MAP_MEDIA_MAX=10;
const mediaKind=d=>{const n=String(d.original_filename||d.storage_path||'');if(VIDEO_EXT.test(n))return 'video';if(['foto','satelital','dron','operacion'].includes(d.doc_type)&&(DISPLAY_EXT.test(n)||HEIC_EXT.test(n)))return 'img';return null};
const mediaItem=d=>({id:d.id,kind:mediaKind(d),by:d.uploaded_by_name||'',at:d.taken_at||d.created_at,name:d.original_filename||'',thumb:!!d.thumb_path});
const THUMB_MAX=900*1024;const thumbPathFor=d=>`thumbs/${d.predio_id}/${d.id}.jpg`;
function mediaByPredio(documents){const m={};for(const d of documents){if(!mediaKind(d))continue;(m[d.predio_id]=m[d.predio_id]||[]).push(d)}const heic=d=>HEIC_EXT.test(String(d.original_filename||d.storage_path||''))?1:0;for(const k in m)m[k]=m[k].sort((a,b)=>heic(a)-heic(b)||b.id-a.id).slice(0,MAP_MEDIA_MAX).map(mediaItem);return m}
function docGeo(b){
 // La ubicación de la foto es opcional: si la foto trae GPS (EXIF) se valida y se guarda.
 if(b.geo_lat===undefined||b.geo_lat===null||b.geo_lat==='')return{};
 const lat=Number(b.geo_lat),lng=Number(b.geo_lng);
 ensure(Number.isFinite(lat)&&Number.isFinite(lng)&&Math.abs(lat)<=90&&Math.abs(lng)<=180,'Coordenadas de la foto inválidas.');
 ensure(['exif','dispositivo'].includes(b.geo_source),'Origen de ubicación inválido.');
 const acc=b.geo_accuracy_m==null||b.geo_accuracy_m===''?null:Math.round(Number(b.geo_accuracy_m));
 ensure(acc===null||(Number.isFinite(acc)&&acc>=0&&acc<=100000),'Precisión de ubicación inválida.');
 let taken=null;if(b.taken_at){const t=new Date(b.taken_at);ensure(!isNaN(t)&&t.getTime()<Date.now()+864e5,'Fecha de la foto inválida.');taken=t.toISOString()}
 return{geo_lat:+lat.toFixed(7),geo_lng:+lng.toFixed(7),geo_source:b.geo_source,geo_accuracy_m:acc,taken_at:taken};
}
async function login(body,res,req){
 const username=normUser(body.username);ensure(username&&body.password,'Introduce usuario y contraseña.');
 const ip=clientIp(req),userKey='u:'+username,ipKey='ip:'+ip;
 const wait=Number(await rpc('veo_login_check',{p_keys:[userKey,ipKey]}))||0;
 if(wait>0)throw tooMany(res,wait);
 let u=await one('veo_users',{username:`eq.${username}`});
 // Sólo al iniciar la instalación, ADMIN se registra con la contraseña secreta del entorno.
 if(!u&&username==='admin'&&process.env.VEO_ADMIN_BOOTSTRAP_PASSWORD){const others=await list('veo_users',{limit:1});if(others.length===0){
  ensure(String(body.password)===process.env.VEO_ADMIN_BOOTSTRAP_PASSWORD,'Credenciales incorrectas.',401);
  ensure(String(body.password).length>=12,'La contraseña de arranque requiere 12 caracteres.',400);
  try{u=await add('veo_users',{username:'admin',display_name:'Administrador VEO',role:'admin',active:true,must_change_password:true,password_hash:await hashPassword(body.password)});}catch(e){u=await one('veo_users',{username:'eq.admin'})}
 }}
 const match=u&&u.active?await checkPassword(body.password,u.password_hash):(await checkPassword(body.password,DUMMY_HASH),false);
 if(!match){
  const [lu,li]=await Promise.all([rpc('veo_login_fail',{p_key:userKey,p_max:LOGIN_USER_MAX,p_window_s:LOGIN_WINDOW_S,p_lock_s:LOGIN_LOCK_S}),rpc('veo_login_fail',{p_key:ipKey,p_max:LOGIN_IP_MAX,p_window_s:LOGIN_WINDOW_S,p_lock_s:LOGIN_LOCK_S})]);
  const locked=Math.max(Number(lu)||0,Number(li)||0);
  if(locked>0)throw tooMany(res,locked);
  throw codeError(401,'Credenciales incorrectas.');
 }
 await rpc('veo_login_reset',{p_key:userKey});
 setSession(res,u);return {ok:true};
}
async function session(req,res){const token=getCookie(req,COOKIE),sess=token&&decodeSession(token);ensure(sess,'Inicia sesión.',401);
 const u=await one('veo_users',{id:`eq.${Number(sess.sub)}`});ensure(u&&u.active&&u.session_version===sess.sv,'Sesión inválida o cuenta desactivada.',401);
 // Cada petición autenticada renueva los 15 minutos de inactividad. El CSRF depende del inicio de
 // sesión (no del token), así que no cambia al renovarse la cookie.
 setSession(res,u,sess.iat||Date.now());
 return {u,csrf:mac(`csrf:${u.id}:${u.session_version}:${sess.iat||token}`)};
}
function validateOrigin(req){const origin=req.headers.origin;if(origin){const forwarded=req.headers['x-forwarded-host']||req.headers.host;const expected=`https://${forwarded}`;ensure(origin===expected,'Origen de solicitud no permitido.',403)} }
async function storage(method,path,body=null){const {url}=env();const h=apiHeaders();if(body!==null)h['Content-Type']='application/json';const r=await fetch(url+'/storage/v1/'+path,{method,headers:h,body:body===null?undefined:JSON.stringify(body),signal:AbortSignal.timeout(20000)});const data=await r.json().catch(()=>({}));if(!r.ok){console.error('Storage',r.status,data?.statusCode);throw codeError(502,'No se pudo acceder al almacenamiento privado de archivos.')}return data}
const encodedPath=p=>p.split('/').map(encodeURIComponent).join('/');
// Archivos: DigitalOcean Spaces (lib/spaces.js) si está configurado; si no, Supabase Storage como antes.
// Las rutas (storage_path / thumb_path) son las mismas en ambos: en el Space viven bajo el prefijo SPACES_PREFIX (veo/).
const spaces=require('../lib/spaces.js');
const files={
 async uploadUrl(path){if(spaces.enabled())return spaces.presign('PUT',spaces.objectKey(path),900);const result=await storage('POST',`object/upload/sign/veo-documentos/${encodedPath(path)}`,{});return signedLink(result,path,'upload/sign')},
 async size(path){if(spaces.enabled()){const r=await spaces.request('HEAD',spaces.objectKey(path));if(r.status===404)return 0;if(!r.ok){console.error('Spaces HEAD',r.status);throw codeError(502,'No se pudo acceder al almacenamiento privado de archivos.')}return Number(r.headers.get('content-length')||0)}
  const info=await storage('GET',`object/info/veo-documentos/${encodedPath(path)}`);return Number(info?.metadata?.size||info?.size||0)},
 async downloadUrl(path,seconds=900){if(spaces.enabled())return spaces.presign('GET',spaces.objectKey(path),seconds);const result=await storage('POST',`object/sign/veo-documentos/${encodedPath(path)}`,{expiresIn:seconds});return signedLink(result,path,'sign')},
 async remove(path){if(spaces.enabled()){const r=await spaces.request('DELETE',spaces.objectKey(path));if(!r.ok&&r.status!==404)throw codeError(502,'No se pudo borrar el archivo.');return}await storage('DELETE',`object/veo-documentos/${encodedPath(path)}`)}
};
const signedLink=(data,path,kind)=>{const token=new URL(data.url||data.signedURL||'','https://supabase.invalid').searchParams.get('token');ensure(token,'No fue posible firmar el archivo.',502);return `${env().url}/storage/v1/object/${kind}/veo-documentos/${encodedPath(path)}?token=${encodeURIComponent(token)}`};
async function validateGeo(id,point){
 const lat=+point.lat,lng=+point.lng;ensure(id>=1&&id<=CORRIDOR_MAX&&Number.isFinite(lat)&&Number.isFinite(lng),'Coordenadas inválidas.');
 return {ok:true,status:'ok',message:'Ubicación registrada.'}; // verificación de corredor (Overpass) desactivada a petición del cliente 2026-11-15; versión anterior en el historial git
}
// CORS del almacenamiento (Spaces): el navegador sube directo con URL firmadas y el bucket sólo lo permite desde los
// orígenes de su configuración. La app se usa desde sus dos dominios, así que al abrir el Agente (sólo Admin/DG) se
// asegura una vez por instancia que ambos estén. Idempotente; si falla (p. ej. la llave no tiene permiso, 403) se registra una sola vez por instancia y no se reintenta.
const ORIGENES_APP=['https://veocrm.vercel.app','https://veo-territorios.vercel.app'];
let corsSpacesListo=false;
async function asegurarCorsSpaces(){
 if(corsSpacesListo||!spaces.enabled())return;
 try{const r=await spaces.ensureCorsOrigins(ORIGENES_APP);corsSpacesListo=true;if(r.cambiado)console.log('VEO_SPACES cors: se agregaron',r.agregados.join(', '))}
 catch(e){corsSpacesListo=true;console.error('VEO_SPACES cors (agrégalo en DigitalOcean → Spaces → Settings → CORS)',String(e.message||e).slice(0,200))}
}
// La tabla de destinatarios del agente se crea sola, idempotente, la primera vez que un administrador abre
// el panel (en producción corre contra DigitalOcean). Registro: db/migraciones/20261209_agente_destinatarios.sql
let agenteTablaLista=false;
async function ensureAgenteTabla(){
 if(agenteTablaLista||!pgrest.enabled())return;
 const existia=(await pgrest.raw(`select to_regclass('public.veo_agente_destinatarios') as t`))[0]?.t;
 await pgrest.raw(`create table if not exists veo_agente_destinatarios(
   id bigint generated by default as identity primary key,
   email text not null unique check (char_length(email) between 3 and 200),
   nombre text not null default '',
   activo boolean not null default true,
   ver_alertas boolean not null default true,
   ver_cierre boolean not null default true,
   ver_hoy boolean not null default true,
   ver_estatus boolean not null default true,
   ver_crm boolean not null default true,
   ver_predios boolean not null default true,
   adj_reporte boolean not null default false,
   aviso_admin boolean not null default false,
   revision_previa boolean not null default false,
   recorridos boolean not null default false,
   created_at timestamptz not null default now(),
   updated_at timestamptz not null default now())`);
 // Columna añadida después (tablas creadas antes no la tienen): adjuntar el reporte ejecutivo en PDF.
 await pgrest.raw(`alter table veo_agente_destinatarios add column if not exists adj_reporte boolean not null default false`);
 // Administradores del agente: reciben el aviso cuando el correo diario se retiene por datos incompletos.
 // Registro: db/migraciones/20261213_agente_aviso_admin.sql. Semilla única: el administrador de VEO (Oscar), si está dado de alta.
 await pgrest.raw(`alter table veo_agente_destinatarios add column if not exists aviso_admin boolean not null default false`);
 await pgrest.raw(`update veo_agente_destinatarios set aviso_admin = true where lower(email) = 'oscar_eguia@vantamedia.mx' and not exists (select 1 from veo_agente_destinatarios where aviso_admin)`);
 // Revisión previa (6:00–6:15): quién recibe el aviso temprano si la lectura viene mal. Registro: db/migraciones/20261215_agente_revision_previa.sql
 // Semilla única: el administrador de VEO (Oscar), si está dado de alta y nadie tiene la casilla todavía.
 await pgrest.raw(`alter table veo_agente_destinatarios add column if not exists revision_previa boolean not null default false`);
 await pgrest.raw(`update veo_agente_destinatarios set revision_previa = true where lower(email) = 'oscar_eguia@vantamedia.mx' and not exists (select 1 from veo_agente_destinatarios where revision_previa)`);
 if(!existia){
  // Semilla única (al crear la tabla): migra los correos de VEO_AGENTE_PARA (lista anterior) con todas las secciones activas.
  const seed=String(process.env.VEO_AGENTE_PARA||'').split(/[,;\s]+/).map(s=>s.trim().toLowerCase()).filter(s=>EMAIL_RX.test(s));
  for(const email of seed){try{await pgrest.raw('insert into veo_agente_destinatarios(email) values ($1) on conflict (email) do nothing',[email])}catch(e){console.error('seed agente',String(e.message||'').slice(0,120))}}
 }
 // Candado idempotente del envío diario: una fila por día; evita correos duplicados con dos disparadores (Vercel + GitHub).
 await pgrest.raw(`create table if not exists veo_agente_envios(
   fecha date primary key,
   para int,
   resend_id text,
   enviado_at timestamptz not null default now())`);
 // Registro de la revisión previa: una fila por día (estado observando / ok / avisado).
 await pgrest.raw(`create table if not exists veo_agente_revisiones(
   fecha date primary key,
   estado text not null,
   resend_id text,
   primera_falla timestamptz,
   actualizado_at timestamptz not null default now())`);
 // Recorridos de mercado (envío manual de un PDF al equipo comercial). Registro: db/migraciones/20261217_agente_recorridos.sql
 await pgrest.raw(`alter table veo_agente_destinatarios add column if not exists recorridos boolean not null default false`);
 await pgrest.raw(`create table if not exists veo_agente_recorridos(
   id bigint generated by default as identity primary key,
   corredor text not null default '',
   mensaje text not null default '',
   contenido text not null default '',
   paginas text not null default '[]',
   fecha text,
   storage_path text not null unique,
   original_filename text not null,
   size_bytes bigint,
   subido_por text,
   created_at timestamptz not null default now(),
   envios int not null default 0,
   enviado_at timestamptz,
   enviado_a text)`);
 await pgrest.raw(`alter table veo_agente_recorridos add column if not exists contenido text not null default ''`);
 await pgrest.raw(`alter table veo_agente_recorridos add column if not exists paginas text not null default '[]'`);
 // Fecha del recorrido (AAAA-MM-DD, texto para no depender de zonas horarias): ordena el calendario de la app.
 await pgrest.raw(`alter table veo_agente_recorridos add column if not exists fecha text`);
 agenteTablaLista=true;
}
// Columnas de "On Hold" y "Cancelado" en veo_predios (se agregan solas, idempotente).
// Registro: db/migraciones/20261210_predios_on_hold.sql y 20261210_predios_cancelado.sql
let prediosExtraLista=false;
async function ensurePrediosExtra(){
 if(prediosExtraLista||!pgrest.enabled())return;
 await pgrest.raw(`alter table veo_predios
   add column if not exists on_hold boolean not null default false,
   add column if not exists on_hold_reason text,
   add column if not exists on_hold_by bigint,
   add column if not exists on_hold_at timestamptz,
   add column if not exists cancelled boolean not null default false,
   add column if not exists cancelled_reason text,
   add column if not exists cancelled_by bigint,
   add column if not exists cancelled_at timestamptz`);
 prediosExtraLista=true;
}
// Arma los datos del reporte ejecutivo (predios + fotos con liga firmada). Lo usan /api/report y /api/reporte-impresion.
async function buildReport(){
 await ensurePrediosExtra();
 const docCols='id,predio_id,doc_type,storage_path,original_filename,created_at,taken_at,thumb_path';
 const [ps,users,documents,comments]=await Promise.all([list('veo_predios',{active:'eq.true',order:'updated_at.desc',limit:3000}),list('veo_users'),list('veo_documents',{select:docCols,limit:10000}),list('veo_comments',{order:'created_at.desc',limit:3000})]);
 const names=Object.fromEntries(users.map(x=>[x.id,x.display_name]));const byP={};for(const d of documents)(byP[d.predio_id]=byP[d.predio_id]||[]).push(d);
 const lastC={};for(const c of comments)if(!lastC[c.predio_id])lastC[c.predio_id]={body:cleanText(c.body,280),author:c.author,at:c.created_at};
 const order={foto:0,satelital:1,operacion:2,dron:3};
 const rep={generated_at:new Date().toISOString(),weights:WEIGHTS,predios:ps.map(p=>{const docs=byP[p.id]||[];const imgs=docs.filter(d=>mediaKind(d)==='img').sort((a,b)=>(order[a.doc_type]??9)-(order[b.doc_type]??9)||b.id-a.id).slice(0,4).map(d=>({id:d.id,type:d.doc_type,name:d.original_filename,path:d.thumb_path||d.storage_path}));
  return {id:p.id,code:p.code,alias:p.alias,corridor_id:p.corridor_id,municipio:p.municipio,direccion:p.direccion,referencia:p.referencia,lat:p.lat,lng:p.lng,phase:p.phase,score:p.score,ratings_json:p.ratings_json,permiso_status:p.permiso_status,clausula_condicional:p.clausula_condicional,broker_name:names[p.broker_id]||'Sin asignar',created_at:p.created_at,updated_at:p.updated_at,docs_count:docs.length,images:imgs,
   next_requirements:p.phase===LAST_PHASE?[]:reqItems(p,docs,PHASES[PHASES.indexOf(p.phase)+1]),readiness:readiness(p,docs),last_comment:lastC[p.id]||null}})};
 await Promise.all(rep.predios.flatMap(p=>p.images.map(async m=>{try{m.url=await files.downloadUrl(m.path,3600)}catch(_){m.url=null}delete m.path})));
 return rep;
}
async function handle(req,res){
 res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');
 const method=req.method||'GET';const parts=String(req.query.route||'').split('/').filter(Boolean);const key=parts.join('/');
 ensure(['GET','POST','PATCH','DELETE'].includes(method)||(method==='PUT'&&parts[0]==='venta'),'Método no permitido.',405);env();
 if(method!=='GET')validateOrigin(req);
 if(key==='health'&&method==='GET'){await list('veo_users',{select:'id',limit:1});return {ok:true,service:'veo-territorios',mode:'multiusuario',database:'connected'};}
 // Agente de monitoreo (resumen diario por correo): lo llaman GitHub Actions (principal; insiste desde las 8:00) y el cron de Vercel (respaldo)
 // con «Authorization: Bearer AGENTE_TRIGGER_TOKEN / CRON_SECRET». Sin sesión de usuario. Responde `estado` (ver lib/agente.js).
 // agente/revision: revisión previa de 6:00 a 7:55; si a las 6:15 la lectura sigue incompleta avisa a quienes tienen «Revisión previa».
 if((key==='agente/diario'||key==='agente/revision')&&method==='GET'){const auth=Buffer.from(String(req.headers.authorization||''));
  // Autoriza el cron de Vercel (CRON_SECRET) o el disparador externo de GitHub Actions (AGENTE_TRIGGER_TOKEN).
  const ok=[process.env.CRON_SECRET,process.env.AGENTE_TRIGGER_TOKEN].some(sec=>{const s=String(sec||'').trim();if(s.length<16)return false;const y=Buffer.from('Bearer '+s);return auth.length===y.length&&crypto.timingSafeEqual(auth,y)});
  ensure(ok,'No autorizado.',401);
  if(key==='agente/revision'){await ensureAgenteTabla();return agente.revisionPrevia();}const solo=String(req.query.solo||'').trim();await ensureAgenteTabla();return agente.diario(solo?{solo,adjunto:String(req.query.adjunto||'')==='1'}:{});}
 // Estatus de las pantallas para el agente del portal IA VantaMedia (lib/estatus-portal.js). Se identifica con su credencial de Vercel; sin sesión de usuario.
 if(key==='agente/portal'&&method==='GET'){ensure(await esPortal(req),'No autorizado.',401);
  const opcional=(p,que)=>p.catch(e=>{console.error('VEO portal',que,String(e.message||'').slice(0,120));return null});
  // Dos unidades: las pantallas en operación («veo») y la expansión, el CRM de predios («expansion»). Si una no se puede leer, va la otra.
  const ahora=Date.now(),[telemetria,pauta,predios,crm,potencia]=await Promise.all([opcional(vnnox.telemetria(),'telemetría'),opcional(navori.pauta(),'pauta'),
   opcional(ensurePrediosExtra().then(()=>list('veo_predios',{active:'eq.true',phase:'eq.EN_OPERACION'})).then(ps=>ps.filter(p=>!p.cancelled&&!p.on_hold)),'predios'),
   pgrest.enabled()?opcional(crmPortal.leer(pgrest,ahora),'CRM'):null,opcional(electrico.potencia(),'potencia')]);
  const r=telemetria?estatusPortal.analizar({camaras:hik.cameraList(),telemetria,pauta,predios,potencia,ahora}):null;
  ensure(r||crm,'Sin lectura vigente de las pantallas ni del CRM.',503);
  return {generado:new Date(ahora).toISOString(),...(r&&{reglas:r.reglas,consumo:r.consumo}),unidades:[...(r?r.unidades:[]),...(crm?[crm]:[])]};}
 // Página de impresión del reporte ejecutivo: datos ya incrustados + reporte.js; la abre el navegador headless (lib/reporte-pdf.js)
 // y ejecuta window.__generar() → VEOReport.pdfBase64(). Autorizada por token (igual que agente/diario), sin sesión de usuario.
 if(key==='reporte-impresion'&&method==='GET'){
  const auth=Buffer.from(String(req.headers.authorization||''));const qtok=String(req.query.token||'').trim();
  const ok=[process.env.CRON_SECRET,process.env.AGENTE_TRIGGER_TOKEN].some(sec=>{const s=String(sec||'').trim();if(s.length<16)return false;if(qtok&&qtok.length===s.length&&crypto.timingSafeEqual(Buffer.from(qtok),Buffer.from(s)))return true;const y=Buffer.from('Bearer '+s);return auth.length===y.length&&crypto.timingSafeEqual(auth,y)});
  ensure(ok,'No autorizado.',401);
  const rep=await buildReport();
  const data=JSON.stringify(rep).replace(/</g,'\\u003c');
  const opts=JSON.stringify({phases:PHASES,corridor:0,user:'VEO Territorios'}).replace(/</g,'\\u003c');
  const v=Date.now();
  const page='<!doctype html><html lang="es"><head><meta charset="utf-8"><link rel="stylesheet" href="/assets/app.css?v='+v+'">'
   +'<style>@page{size:1280px 720px;margin:0}html,body{margin:0;padding:0;background:#fff}'
   +'.rep-print .rep-slide{margin:0;page-break-after:always;break-after:page}'
   +'.rep-print .rep-slide:last-child{page-break-after:auto;break-after:auto}</style></head><body>'
   +'<script>window.__REPORT_DATA__='+data+';window.__REPORT_OPTS__='+opts+';</script>'
   +'<script src="/assets/reporte.js?v='+v+'"></script>'
   +'<script>(async function(){try{window.__count=await window.VEOReport.renderForPrint(window.__REPORT_DATA__,window.__REPORT_OPTS__,{maxImgMs:18000})}catch(e){window.__error=String((e&&e.message)||e)}window.__ready=true})();</script>'
   +'</body></html>';
  res.statusCode=200;res.setHeader('Content-Type','text/html; charset=utf-8');res.setHeader('Cache-Control','no-store');res.end(page);return null;
 }
 if(key==='login'&&method==='POST')return login(req.body||{},res,req);
 const {u:me,csrf}=await session(req,res);
 // Dashboard de venta (app externa con acceso privado): VEO inicia sesión por el usuario y lo sirve en la misma ventana.
 // Va antes del CSRF porque lo llaman las páginas del dashboard; exige sesión de Admin/DG y el origen ya se validó.
 if(parts[0]==='venta'){
  ensure(canOperacion(me),'El Dashboard de venta sólo está disponible para Administración, Supervisión y Técnico.',403);
  ensure(ventadash.configured(),'El Dashboard de venta no está configurado en el servidor.',503);
  if(parts.length===1&&method==='GET'){const html=await ventadash.page();res.statusCode=200;res.setHeader('Content-Type','text/html; charset=utf-8');res.setHeader('Cache-Control','no-store');res.setHeader('Referrer-Policy','no-referrer');res.end(html);return}
  ensure(parts[1]==='api'&&['GET','PUT'].includes(method),'Ruta no permitida.',404);
  const r=await ventadash.api('/'+parts.slice(1).join('/'),method,req.query,req.body);
  res.statusCode=r.status;res.setHeader('Content-Type',r.type);res.setHeader('Cache-Control','no-store');res.end(r.body);return;
 }
 // Intermediario REST de EZVIZ para el reproductor de cámaras (va antes del CSRF: lo llama la biblioteca del fabricante,
 // que no envía nuestro encabezado). Exige sesión de Admin/DG y el origen ya se validó arriba. Nunca se registran las URL (llevan tokens).
 if(parts[0]==='ezviz'){
  ensure(canOperacion(me)&&hik.configured(),'Las cámaras en vivo sólo están disponibles para Administración, Supervisión y Técnico.',403);
  ensure(['GET','POST'].includes(method),'Método no permitido.',405);
  const r=await hik.proxyEzviz({path:'/'+parts.slice(1).join('/'),method,query:req.query,headers:req.headers,body:req.body});
  res.statusCode=r.status;res.setHeader('Content-Type',r.type);res.setHeader('Cache-Control','no-store');res.end(r.body);return;
 }
 if(method!=='GET')ensure(req.headers['x-csrf-token']===csrf,'Token de seguridad inválido. Recarga la aplicación.',403);
 // Vista previa del resumen diario del agente (no manda correo): /api/agente/vista-previa, sólo Administración y DG.
 if(key==='agente/vista-previa'&&method==='GET'){ensure(isAdm(me)&&!me.must_change_password,'La vista previa del agente sólo está disponible para Administración y DG.',403);const r=await agente.reporte(req.query?.fecha);r.verPuntos=true;res.statusCode=200;res.setHeader('Content-Type','text/html; charset=utf-8');res.setHeader('Content-Security-Policy',"default-src 'none'; style-src 'unsafe-inline'; img-src data:");res.end(agente.html(r));return}
 if(method!=='GET')await writeLimit(me,key,res);
 const b=req.body||{};
 if(key==='logout'&&method==='POST'){clearSession(res);return {ok:true}}
 if(key==='ping'&&method==='GET')return {ok:true,idle_minutes:IDLE_MS/60000};
 if(key==='me/password'&&method==='POST'){
  ensure(await checkPassword(b.current_password,me.password_hash),'La contraseña actual no coincide.');ensure(typeof b.new_password==='string'&&b.new_password.length>=7&&b.new_password.length<=128,'Contraseña nueva: entre 7 y 128 caracteres.');ensure(b.new_password!==b.current_password,'La nueva contraseña debe ser diferente.');
  await patch('veo_users',me.id,{password_hash:await hashPassword(b.new_password),must_change_password:false,password_changed_at:new Date().toISOString(),credential_updated_at:new Date().toISOString(),session_version:me.session_version+1});
  const updated=await one('veo_users',{id:`eq.${me.id}`});setSession(res,updated);await audit(me,null,'credenciales',`Cambió contraseña de ${me.username}`);return {ok:true};
 }
 if(key==='bootstrap'&&method==='GET'){
  const result={user:safeUser(me),csrf,must_change_password:me.must_change_password};
  if(me.must_change_password)return result;
  // Brokers: la base filtra sus predios; canSee() se mantiene como segunda barrera.
  await ensurePrediosExtra();
  const predioQuery={active:'eq.true',order:'updated_at.desc',limit:3000};if(me.role==='broker')predioQuery.broker_id=`eq.${+me.id}`;
  const docCols='id,predio_id,doc_type,storage_path,original_filename,uploaded_by_name,created_at,geo_lat,geo_lng,geo_source,taken_at,thumb_path';
  const [users,ps,documents,requests,activity]=await Promise.all([list('veo_users',{order:'id.asc'}),list('veo_predios',predioQuery),list('veo_documents',{select:docCols,limit:10000}),list('veo_requests',{order:'created_at.desc',limit:1000}),list('veo_activity',{order:'created_at.desc',limit:50})]);
  const visible=ps.filter(p=>p.active&&canSee(me,p));const ids=new Set(visible.map(p=>p.id));const names=Object.fromEntries(users.map(x=>[x.id,x.display_name]));
  // Mapa de oportunidades: en EN OPERACIÓN sólo se muestran 'Fotografía del predio' y 'Fotos / videos en operación'.
  const phaseOf=new Map(visible.map(p=>[p.id,p.phase]));
  const onMap=d=>phaseOf.get(d.predio_id)!=='EN_OPERACION'||['foto','operacion'].includes(d.doc_type);
  const media=mediaByPredio(documents.filter(onMap));
  const docsCount=new Map(),pendingCount=new Map();for(const d of documents)docsCount.set(d.predio_id,(docsCount.get(d.predio_id)||0)+1);for(const r of requests)if(r.status==='pendiente')pendingCount.set(r.predio_id,(pendingCount.get(r.predio_id)||0)+1);
  return {...result,maps_js_key:String(process.env.VEO_GOOGLE_MAPS_KEY||'').trim(),...(canOperacion(me)&&hik.configured()?{cameras:await camerasConPauta()}:{}),users:await withLoginLock(me,(mayManage(me)?users:me.role==='broker'?users.filter(x=>x.id===me.id):users.filter(x=>x.active&&x.role==='broker')).map(safeUser)),predios:visible.map(p=>({...p,broker_name:names[p.broker_id]||'Sin asignar',on_hold_by_name:p.on_hold_by?(names[p.on_hold_by]||'—'):null,cancelled_by_name:p.cancelled_by?(names[p.cancelled_by]||'—'):null,docs_count:docsCount.get(p.id)||0,media:media[p.id]||[],pending_count:pendingCount.get(p.id)||0})),requests:requests.filter(r=>ids.has(r.predio_id)),photos:documents.filter(d=>ids.has(d.predio_id)&&onMap(d)&&d.geo_lat!=null&&d.geo_lng!=null).map(d=>({id:d.id,predio_id:d.predio_id,lat:d.geo_lat,lng:d.geo_lng,source:d.geo_source,filename:d.original_filename,media:mediaKind(d)?[mediaItem(d)]:[],taken_at:d.taken_at||d.created_at})),activity:activity.filter(a=>a.predio_id==null||ids.has(a.predio_id)),corridors:null,weights:WEIGHTS};
 }
 ensure(!me.must_change_password,'Debes cambiar la contraseña temporal antes de continuar.',403);
 if(key==='users'&&method==='POST'){
  ensure(isAdm(me),'Sólo el administrador gestiona credenciales.',403);
  const username=normUser(b.username),password=String(b.password||''),role=b.role||'broker';ensure(validUsername(username),'El usuario debe tener 3-50 caracteres: letras, números y espacios (ej. Juan Pérez).');ensure(password.length>=4&&password.length<=128,'La contraseña temporal debe tener entre 4 y 128 caracteres (pueden ser sólo números).');ensure(ROLES.has(role),'Rol no válido.');
  const user=await add('veo_users',{username,display_name:cleanText(b.display_name,120)||username,role,active:true,must_change_password:true,password_hash:await hashPassword(password)});await audit(me,null,'credenciales',`Creó cuenta ${user.username}`);return {ok:true,id:user.id};
 }
 if(parts[0]==='users'&&parts[1]&&parts[2]==='unlock-login'&&method==='POST'){
  ensure(isAdm(me),'Sólo el administrador gestiona credenciales.',403);const target=await one('veo_users',{id:`eq.${+parts[1]}`});ensure(target,'Usuario inexistente.',404);
  await rpc('veo_login_reset',{p_key:'u:'+target.username});await audit(me,null,'credenciales',`Desbloqueó el acceso de ${target.username} (intentos fallidos)`);return {ok:true};
 }
 if(parts[0]==='users'&&parts[1]&&['PATCH','DELETE'].includes(method)){
  ensure(isAdm(me),'Sólo el administrador gestiona credenciales.',403);const target=await one('veo_users',{id:`eq.${+parts[1]}`});ensure(target,'Usuario inexistente.',404);
  if(method==='DELETE'){ensure(target.role==='broker','La baja sólo se aplica a brokers.');ensure(target.id!==me.id,'No puedes darte de baja.');await patch('veo_users',target.id,{active:false,session_version:target.session_version+1});await audit(me,null,'credenciales',`Baja de broker ${target.username}`);const assoc=await list('veo_predios',{select:'id',broker_id:`eq.${target.id}`});return{ok:true,predios_preservados:assoc.length}}
  ensure(ROLES.has(b.role??target.role),'Rol no válido.');const update={display_name:cleanText(b.display_name??target.display_name,120),role:b.role??target.role,active:b.active!==undefined?!!b.active:target.active};
  if(target.id===me.id)ensure(update.active&&ADMIN_ROLES.includes(update.role)&&!b.password,'Utiliza Mi contraseña; no puedes retirar tu propio acceso.');
  if(b.password){ensure(String(b.password).length>=4&&String(b.password).length<=128,'Contraseña temporal entre 4 y 128 caracteres (pueden ser sólo números).');update.password_hash=await hashPassword(b.password);await rpc('veo_login_reset',{p_key:'u:'+target.username});update.must_change_password=true;update.credential_updated_at=new Date().toISOString()}
  update.session_version=target.session_version+1;await patch('veo_users',target.id,update);await audit(me,null,'credenciales',`Actualizó cuenta ${target.username}`);
  if(target.id===me.id){const refreshed=await one('veo_users',{id:`eq.${me.id}`});setSession(res,refreshed)}return{ok:true};
 }
 // Destinatarios del agente de monitoreo (lista administrable que reemplaza a VEO_AGENTE_PARA). Sólo Admin/DG.
 // Cada destinatario elige qué secciones del correo recibe (AGENTE_SECCIONES). Si la lista queda vacía,
 // el agente cae a VEO_AGENTE_PARA con todas las secciones (ver lib/agente.js).
 if(parts[0]==='agente'&&parts[1]==='destinatarios'){
  ensure(isAdm(me),'Sólo Administración y DG gestionan los destinatarios del agente.',403);
  await ensureAgenteTabla();
  if(parts.length===2&&method==='GET')return {destinatarios:await list('veo_agente_destinatarios',{order:'id.asc'})};
  // «Enviar ahora»: lee los destinatarios activos y manda a cada uno su correo con sólo sus secciones.
  if(parts[2]==='enviar-ahora'&&method==='POST'){const envio=await agente.diario({forzar:true});await audit(me,null,'agente',`Envío manual del resumen del agente (${envio.enviado?.para??0} destinatario(s))`);return envio;}
  if(parts.length===2&&method==='POST'){
   const email=String(b.email||'').trim().toLowerCase();ensure(EMAIL_RX.test(email)&&email.length<=200,'Correo electrónico no válido.');
   const row={email,nombre:cleanText(b.nombre,120)||'',activo:b.activo!==false};for(const c of AGENTE_SECCIONES)row[c]=b[c]!==false;row.adj_reporte=b.adj_reporte===true;row.aviso_admin=b.aviso_admin===true;row.revision_previa=b.revision_previa===true;row.recorridos=b.recorridos===true;
   const created=await add('veo_agente_destinatarios',row);await audit(me,null,'agente',`Alta de destinatario del agente: ${email}`);return {ok:true,id:created.id};
  }
  if(parts[2]&&/^\d+$/.test(parts[2])&&method==='PATCH'){
   const target=await one('veo_agente_destinatarios',{id:`eq.${+parts[2]}`});ensure(target,'Destinatario inexistente.',404);
   const upd={updated_at:new Date().toISOString()};
   if(b.email!==undefined){const email=String(b.email||'').trim().toLowerCase();ensure(EMAIL_RX.test(email)&&email.length<=200,'Correo electrónico no válido.');upd.email=email}
   if(b.nombre!==undefined)upd.nombre=cleanText(b.nombre,120)||'';
   if(b.activo!==undefined)upd.activo=!!b.activo;
   for(const c of AGENTE_SECCIONES)if(b[c]!==undefined)upd[c]=!!b[c];
   if(b.adj_reporte!==undefined)upd.adj_reporte=!!b.adj_reporte;
   if(b.aviso_admin!==undefined)upd.aviso_admin=!!b.aviso_admin;
   if(b.revision_previa!==undefined)upd.revision_previa=!!b.revision_previa;
   if(b.recorridos!==undefined)upd.recorridos=!!b.recorridos;
   await patch('veo_agente_destinatarios',target.id,upd);await audit(me,null,'agente',`Actualizó destinatario del agente: ${upd.email||target.email}`);return {ok:true};
  }
  // «Prueba»: manda el correo de hoy SÓLO a ese destinatario (con sus secciones). No toca el candado del día ni a los demás.
  if(parts[2]&&/^\d+$/.test(parts[2])&&parts[3]==='prueba'&&method==='POST'){
   const target=await one('veo_agente_destinatarios',{id:`eq.${+parts[2]}`});ensure(target,'Destinatario inexistente.',404);
   const envio=await agente.diario({solo:target.email});await audit(me,null,'agente',`Correo de prueba del agente a ${target.email}`);return envio;
  }
  if(parts[2]&&/^\d+$/.test(parts[2])&&method==='DELETE'){
   const target=await one('veo_agente_destinatarios',{id:`eq.${+parts[2]}`});ensure(target,'Destinatario inexistente.',404);
   await rest('veo_agente_destinatarios',{query:{id:`eq.${target.id}`},method:'DELETE'});await audit(me,null,'agente',`Baja de destinatario del agente: ${target.email}`);return {ok:true};
  }
  ensure(false,'Ruta no permitida.',404);
 }
 // Recorridos de mercado (envío MANUAL, aparte del correo diario de las 8:00). El navegador convierte cada página
 // del PDF en imagen JPEG y extrae su texto; aquí se suben (URL firmadas), se guardan y se mandan: las páginas van
 // en línea en el cuerpo del correo (se ve igual que el PDF) y al final la recomendación y el análisis del agente.
 // prueba → administradores del agente; envío → los destinatarios que elige el administrador. Sólo Admin/DG.
 if(parts[0]==='agente'&&parts[1]==='recorridos'){
  ensure(isAdm(me),'Sólo Administración y DG comparten recorridos.',403);
  await ensureAgenteTabla();
  const MAX_PDF=25*1024*1024,MAX_PAG=12,MAX_IMG=4*1024*1024;
  const RX_REC=/^agente-recorridos\/([0-9a-f-]{36})(?:\.pdf|-p(\d{1,2})\.jpg)$/;
  await asegurarCorsSpaces();
  // Calendario/registro: todos los recorridos cargados (enviados o sólo guardados), del más reciente al más antiguo.
  if(parts.length===2&&method==='GET')return {recorridos:await list('veo_agente_recorridos',{order:'id.desc',limit:1000})};
  if(parts[2]==='texto'&&method==='POST'){
   const crudo=String(b.texto||'').slice(0,200000);const inv=agente.inventarioRecorrido(crudo);
   return {ubicaciones:inv.ubicaciones.length,anuncios:inv.anuncios||0,distintos:inv.distintos||0};
  }
  // Firma: una URL para el PDF (respaldo) y una por página (imagen JPEG).
  if(parts[2]==='firma'&&method==='POST'){
   const name=cleanText(b.original_filename,160)||'recorrido.pdf';ensure(/\.pdf$/i.test(name),'Sólo se aceptan archivos PDF.');
   ensure(Number.isSafeInteger(b.size_bytes)&&b.size_bytes>0&&b.size_bytes<=MAX_PDF,'El PDF debe pesar máximo 25 MB.');
   const n=+b.paginas;ensure(Number.isInteger(n)&&n>=1&&n<=MAX_PAG,`El PDF debe tener de 1 a ${MAX_PAG} páginas.`);
   const id=crypto.randomUUID(),base=`agente-recorridos/${id}`;
   return {pdf:{url:await files.uploadUrl(base+'.pdf'),storage_path:base+'.pdf'},paginas:await Promise.all(Array.from({length:n},async(_,i)=>({url:await files.uploadUrl(`${base}-p${i+1}.jpg`),storage_path:`${base}-p${i+1}.jpg`})))};
  }
  if(parts.length===2&&method==='POST'){
   const m=RX_REC.exec(String(b.storage_path||''));ensure(m&&!m[2],'Archivo inválido.');
   const pags=Array.isArray(b.paginas)?b.paginas.map(String):[];
   ensure(pags.length>=1&&pags.length<=MAX_PAG&&pags.every((x,i)=>x===`agente-recorridos/${m[1]}-p${i+1}.jpg`),'Faltan las páginas del PDF.');
   const size=await files.size(b.storage_path);ensure(size>0&&size<=MAX_PDF,'No se localizó el PDF cargado o supera 25 MB.');
   for(const x of pags){const t=await files.size(x);ensure(t>0&&t<=MAX_IMG,'No se localizó una de las páginas del PDF.')}
   const crudo=String(b.texto||'').slice(0,200000);const contenido=agente.textoInventario(agente.inventarioRecorrido(crudo),crudo).slice(0,60000);
   const hoyMty=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Monterrey'}).format(new Date());
   const fecha=/^\d{4}-\d{2}-\d{2}$/.test(String(b.fecha||''))&&!isNaN(Date.parse(b.fecha+'T12:00:00Z'))&&b.fecha>='2020-01-01'&&b.fecha<=hoyMty?b.fecha:hoyMty;
   const created=await add('veo_agente_recorridos',{fecha,storage_path:b.storage_path,original_filename:cleanText(b.original_filename,160)||'recorrido.pdf',size_bytes:size,subido_por:me.display_name||'',contenido,paginas:JSON.stringify(pags)});
   await audit(me,null,'agente',`Cargó el recorrido de mercado ${cleanText(b.original_filename,160)}`);return {ok:true,id:created.id};
  }
  if(parts[2]&&/^\d+$/.test(parts[2])){
   const rec=await one('veo_agente_recorridos',{id:`eq.${+parts[2]}`});ensure(rec,'Recorrido inexistente.',404);
   if(parts[3]==='pdf'&&method==='GET')return {url:await files.downloadUrl(rec.storage_path,600)};
   if(parts[3]==='enviar'&&method==='POST'){
    const prueba=b.modo!=='equipo';let para=[];
    if(!prueba){
     // Destinatarios elegidos en el momento: de la lista del agente y/o correos escritos a mano. La selección se
     // recuerda (columna recorridos) para proponerla la próxima vez. No toca nada del correo diario.
     const dest=await list('veo_agente_destinatarios',{order:'id.asc'});const porEmail=new Map(dest.map(d=>[String(d.email).toLowerCase(),d]));
     const elegidos=[...new Set((Array.isArray(b.para)?b.para:[]).map(x=>String(x).trim().toLowerCase()))];
     ensure(elegidos.every(e=>porEmail.has(e)),'Uno de los destinatarios elegidos ya no está en la lista.');
     const otros=[...new Set(String(b.otros||'').split(/[,;\s]+/).map(x=>x.trim().toLowerCase()).filter(Boolean))];
     ensure(otros.every(e=>EMAIL_RX.test(e)&&e.length<=200),'Revisa los correos escritos a mano: alguno no es válido.');
     para=[...new Set([...elegidos,...otros])].map(e=>({email:e,nombre:porEmail.get(e)?.nombre||''}));
     ensure(para.length>=1&&para.length<=40,'Elige de 1 a 40 destinatarios.');
     ensure(!rec.enviado_at||b.reenviar===true,'Este recorrido ya se envió.',409);
     for(const d of dest){const v=elegidos.includes(String(d.email).toLowerCase());if(!!d.recorridos!==v)await patch('veo_agente_destinatarios',d.id,{recorridos:v})}
    }
    let pags=[];try{pags=JSON.parse(rec.paginas||'[]')}catch(_){}
    ensure(pags.length,'Este recorrido no tiene páginas: vuelve a cargar el PDF.');
    const imgs=[];for(const x of pags){const r=await fetch(await files.downloadUrl(x,300),{signal:AbortSignal.timeout(20000)});ensure(r.ok,'No se pudo leer una página del recorrido.',502);imgs.push(Buffer.from(await r.arrayBuffer()))}
    const r=await agente.enviarRecorrido({para,contenido:rec.contenido,archivo:rec.original_filename,paginas:imgs,prueba,idemBase:`veo-recorrido/${rec.id}/${(rec.envios||0)+1}`});
    if(!prueba&&r.enviados.length)await patch('veo_agente_recorridos',rec.id,{envios:(rec.envios||0)+1,enviado_at:new Date().toISOString(),enviado_a:r.enviados.join(', ')});
    await audit(me,null,'agente',`${prueba?'Prueba del':'Envió el'} recorrido de mercado «${rec.original_filename}» a ${r.enviados.length} destinatario(s)${r.fallidos.length?` · ${r.fallidos.length} fallido(s)`:''}`);
    ensure(r.enviados.length,'No se pudo enviar: '+(r.fallidos[0]?.error||'error de Resend'),502);
    return {ok:true,prueba,...r};
   }
   if(parts.length===3&&method==='DELETE'){
    let pags=[];try{pags=JSON.parse(rec.paginas||'[]')}catch(_){}
    for(const x of [rec.storage_path,...pags])await files.remove(x);await rest('veo_agente_recorridos',{query:{id:`eq.${rec.id}`},method:'DELETE'});
    await audit(me,null,'agente',`Eliminó el recorrido de mercado ${rec.original_filename}`);return {ok:true};
   }
  }
  ensure(false,'Ruta no permitida.',404);
 }
 if(key==='export.csv'&&method==='GET'){
  ensure(mayManage(me),'Sólo supervisión puede exportar predios.',403);
  const [ps,users]=await Promise.all([list('veo_predios',{limit:5000}),list('veo_users')]);const names=Object.fromEntries(users.map(u=>[u.id,u.display_name]));
  const cols=['id','code','alias','corridor_id','municipio','direccion','lat','lng','phase','score','broker_id','broker_name','propietario','telefono','email','active','created_at'];
  const csv=[cols.join(','),...ps.map(p=>cols.map(k=>{const value=k==='broker_name'?names[p.broker_id]||'':p[k]??'';let t=String(value);if(/^[=+\-@\t\r]/.test(t))t="'"+t;return '"'+t.replaceAll('"','""')+'"'}).join(','))].join('\r\n');
  res.statusCode=200;res.setHeader('Content-Type','text/csv; charset=utf-8');res.setHeader('Content-Disposition','attachment; filename="veo-territorios-predios.csv"');res.end('\uFEFF'+csv);return null;
 }
 // Reporte ejecutivo (presentación para dirección): sólo administración, supervisión y legal.
 // Sin datos de contacto del propietario; incluye fotos, calificación, avance y último comentario.
 // Pauta de Navori del día en curso por pantalla (la vista de cámaras la consulta cada minuto).
 // Brillo, player, procesador, tarjetas, temperatura y potencia de cada pantalla, para que la vista de Operación se actualice cada minuto sin recargar.
 if(key==='telemetria'&&method==='GET'){ensure(canOperacion(me),'Disponible sólo para Administración, Supervisión y Técnico.',403);
  const cams=await conDatosPantalla(hik.cameraList());
  return {pantallas:Object.fromEntries(cams.map(c=>{const {brillo=null,player=null,procesador=null,tarjetas=null,temperatura=null,telemetria=null,potencia=null}=c.info||{};return [c.id,{brillo,player,procesador,tarjetas,temperatura,telemetria,potencia}]}))};
 }
 if(key==='pauta'&&method==='GET'){ensure(canOperacion(me),'Disponible sólo para Administración, Supervisión y Técnico.',403);
  const p=await navori.pauta();if(!p)return {periodo:null,pantallas:{}};
  return {periodo:p.periodo,capacidad:p.capacidad,pantallas:Object.fromEntries(hik.cameraList().map(c=>[c.id,{venta:p.pantallas[c.navori]?.venta||[],filler:p.pantallas[c.navori]?.filler||[]}]))};
 }
 // Cámaras Hikvision en vivo: Administrador, DG y Supervisor. Entrega la URL ezopen + stream token (nunca las llaves de la API).
 if(parts[0]==='camera'&&parts.length===2&&method==='GET'){
  ensure(canOperacion(me),'Las cámaras en vivo sólo están disponibles para Administración, Supervisión y Técnico.',403);
  ensure(hik.configured(),'Las cámaras no están configuradas en el servidor.',503);
  const stream=await hik.getCameraStream(parts[1],req.query?.quality==='main'?'main':'sub');ensure(stream,'Cámara desconocida.',404);
  return stream; // nunca registrar: la URL ezopen lleva el código de la NVR
 }
 if(key==='report'&&method==='GET'){
  ensure(['admin','dg','supervisor','legal'].includes(me.role),'Sólo administración, supervisión y legal generan el reporte ejecutivo.',403);
  return buildReport();
 }
 if(key==='archives'&&method==='GET'){ensure(mayManage(me),'Sólo supervisión puede consultar archivos.',403);const [ps,users]=await Promise.all([list('veo_predios',{active:'eq.false',limit:2000}),list('veo_users')]);const names=Object.fromEntries(users.map(x=>[x.id,x.display_name]));return {predios:ps.map(p=>({...p,broker_name:names[p.broker_id]||'—'}))}}
 if(key==='geo/validate'&&method==='POST')return validateGeo(+b.corridor_id,{lat:b.lat,lng:b.lng});
 if(key==='predios'&&method==='POST'){
  ensure(b.alias&&+b.corridor_id>=1&&+b.corridor_id<=CORRIDOR_MAX&&b.lat!=null&&b.lng!=null,'Completa alias, corredor y pin GPS.');
  const geo=await validateGeo(+b.corridor_id,{lat:b.lat,lng:b.lng});ensure(geo.status!=='outside',geo.message);
  const broker=me.role==='broker'?me.id:(b.broker_id?+b.broker_id:null);
  if(broker){const assigned=await one('veo_users',{id:`eq.${broker}`});ensure(assigned?.active&&assigned.role==='broker','Selecciona un broker activo.')}
  let p=await add('veo_predios',{corridor_id:+b.corridor_id,alias:cleanText(b.alias,240),broker_id:broker,lat:+b.lat,lng:+b.lng,created_by:me.id});
  p=await patch('veo_predios',p.id,{code:`VEO-${String(p.corridor_id).padStart(2,'0')}-${String(p.id).padStart(5,'0')}`});await audit(me,p.id,'alta',`Nuevo predio ${p.code}`);return{id:p.id,code:p.code};
 }
 if(parts[0]==='predios'&&parts[1]){
  const pid=Number(parts[1]);ensure(Number.isSafeInteger(pid)&&pid>0,'ID inválido.');const p=await predioFor(me,pid);
  if(parts.length===2&&method==='GET'){
   const [docs,comments,activity,requests]=await Promise.all([list('veo_documents',{predio_id:`eq.${pid}`,order:'created_at.asc'}),list('veo_comments',{predio_id:`eq.${pid}`,order:'created_at.asc'}),list('veo_activity',{predio_id:`eq.${pid}`,order:'created_at.asc'}),list('veo_requests',{predio_id:`eq.${pid}`,order:'created_at.desc'})]);
   const holdName=p.on_hold_by?((await one('veo_users',{id:`eq.${p.on_hold_by}`}))?.display_name||null):null;
   const cancelName=p.cancelled_by?((await one('veo_users',{id:`eq.${p.cancelled_by}`}))?.display_name||null):null;
   return {predio:{...p,on_hold_by_name:holdName,cancelled_by_name:cancelName},documents:docs,comments,history:activity.map(x=>({...x,author:x.user_name})),requests,next_requirements:p.phase===LAST_PHASE?[]:reqItems(p,docs,PHASES[PHASES.indexOf(p.phase)+1]),readiness:readiness(p,docs),can_edit:canEdit(me,p),can_unhold:isAdm(me),can_uncancel:isAdm(me),locked:isLocked(p),unlocked:isLocked(p)&&unlockValid(req,me,p)};
  }
  if(parts[2]==='unlock'&&method==='POST'){
   ensure(isLocked(p),'Este predio no está bloqueado.');ensure(canEdit(me,p)||mayManage(me),'No tienes acceso a este predio.',403);
   const k=`desbloqueo:${me.id}`;const wait=Number(await rpc('veo_login_check',{p_keys:[k]}))||0;if(wait>0)throw tooMany(res,wait);
   const username=normUser(b.username);const admin=username?await one('veo_users',{username:`eq.${username}`}):null;
   const ok=admin&&admin.active&&isAdm(admin)?await checkPassword(String(b.password||''),admin.password_hash):(await checkPassword(String(b.password||''),DUMMY_HASH),false);
   if(!ok){const lock=Number(await rpc('veo_login_fail',{p_key:k,p_max:LOGIN_USER_MAX,p_window_s:LOGIN_WINDOW_S,p_lock_s:LOGIN_LOCK_S}))||0;await audit(me,pid,'desbloqueo','Intento fallido de desbloquear el predio en operación');if(lock>0)throw tooMany(res,lock);throw codeError(401,'Credenciales de administrador incorrectas.')}
   await rpc('veo_login_reset',{p_key:k});
   await audit(me,pid,'desbloqueo',`Desbloqueó la edición del predio en operación (autorizó ${admin.display_name||admin.username}, 15 min)`);
   return {ok:true,token:unlockToken(pid,me.id,admin.id),expires_at:new Date(Date.now()+UNLOCK_MS).toISOString()};
  }
  if(parts.length===2&&method==='PATCH'){
   ensure(canEdit(me,p),'No puedes editar este predio.',403);ensureUnlocked(req,me,p);ensureActivoEditable(p);const allowed=['alias','municipio','direccion','referencia','dron_url','propietario','telefono','email','fecha_contacto','interes','fecha_carta','clausula_condicional','notas','ratings_json'];
   if(mayManage(me))allowed.push('broker_id','lat','lng','corridor_id');
   if(['admin','dg','supervisor','legal'].includes(me.role))allowed.push('permiso_status');
   const up={};for(const f of allowed)if(Object.hasOwn(b,f))up[f]=b[f];
   for(const f of ['alias','municipio','direccion','referencia','dron_url','propietario','telefono','email','interes','notas'])if(f in up)up[f]=cleanText(up[f],f==='notas'?5000:500);
   for(const f of ['fecha_contacto','fecha_carta'])if(up[f]==='')up[f]=null;
   if('broker_id' in up){up.broker_id=up.broker_id?Number(up.broker_id):null;if(up.broker_id){const broker=await one('veo_users',{id:`eq.${up.broker_id}`});ensure(broker?.role==='broker'&&broker.active,'Broker no disponible.')}}
   if('ratings_json' in up){let r;try{r=JSON.parse(up.ratings_json)}catch{throw codeError(400,'Calificación inválida.')}up.score=Math.round(Object.keys(WEIGHTS).reduce((n,k)=>n+(+r[k]||0)*WEIGHTS[k]/5,0));ensure(up.score>=0&&up.score<=100,'Calificación fuera de rango.');}
   if(['lat','lng','corridor_id'].some(f=>f in up)){const id=Number(up.corridor_id??p.corridor_id),pt={lat:up.lat??p.lat,lng:up.lng??p.lng};if(id!==p.corridor_id||+pt.lat!==p.lat||+pt.lng!==p.lng){const geo=await validateGeo(id,pt);ensure(geo.status!=='outside',geo.message);}}
   up.updated_at=new Date().toISOString();await patch('veo_predios',pid,up);await audit(me,pid,'edicion','Actualizó expediente');return{ok:true};
  }
  if(parts.length===2&&method==='DELETE'){
   ensure(isAdm(me),'Sólo ADMIN puede eliminar predios definitivamente.',403);ensureUnlocked(req,me,p);ensureActivoEditable(p);ensure(b.confirmation_code===p.code,'Escribe el ID exacto del predio.');
   const docs=await list('veo_documents',{predio_id:`eq.${pid}`});await remove('veo_predios',pid);
   let pending=0;for(const d of docs)try{await files.remove(d.storage_path)}catch(_){pending++}
   await audit(me,null,'eliminacion_permanente',`Eliminó definitivamente el expediente ${p.code}`);return{ok:true,deleted_code:p.code,files_cleanup_pending:pending};
  }
  if(parts[2]==='comments'&&method==='POST'){ensure(canEdit(me,p),'No puedes comentar.',403);ensureUnlocked(req,me,p);ensureActivoEditable(p);ensure(cleanText(b.body,5000),'Comentario vacío.');await add('veo_comments',{predio_id:pid,user_id:me.id,author:me.display_name,body:cleanText(b.body,5000)});await audit(me,pid,'comentario','Agregó comentario');return{ok:true}}
  if(parts[2]==='archive'&&method==='POST'){ensure(mayManage(me),'Sólo supervisión puede archivar.',403);ensureUnlocked(req,me,p);ensureActivoEditable(p);await patch('veo_predios',pid,{active:!!b.restore,updated_at:new Date().toISOString()});await audit(me,pid,'archivo',b.restore?'Restauró predio':'Archivó predio');return{ok:true}}
  if(parts[2]==='on-hold'&&method==='POST'){
   await ensurePrediosExtra();
   if(b.on_hold===false){
    // Desbloquear (quitar On Hold): sólo el administrador (admin / dg).
    ensure(isAdm(me),'Sólo un administrador puede quitar el estado On Hold.',403);
    await patch('veo_predios',pid,{on_hold:false,on_hold_reason:null,on_hold_by:null,on_hold_at:null,updated_at:new Date().toISOString()});
    await audit(me,pid,'on_hold','Quitó el estado On Hold del predio');return{ok:true};
   }
   // Poner On Hold: el broker puede sobre sus propios predios; supervisión sobre todos. Motivo obligatorio.
   ensure(canEdit(me,p),'No puedes poner este predio en On Hold.',403);
   const motivo=cleanText(b.reason,1000);ensure(motivo.length>=5,'Debes explicar el motivo del On Hold (campo obligatorio).');
   await patch('veo_predios',pid,{on_hold:true,on_hold_reason:motivo,on_hold_by:me.id,on_hold_at:new Date().toISOString(),updated_at:new Date().toISOString()});
   await audit(me,pid,'on_hold','Puso el predio en On Hold · Motivo: '+motivo);return{ok:true};
  }
  if(parts[2]==='cancelar'&&method==='POST'){
   await ensurePrediosExtra();
   if(b.cancelled===false){
    // Reactivar (quitar Cancelado): sólo el administrador (admin / dg).
    ensure(isAdm(me),'Sólo un administrador puede reactivar un predio cancelado.',403);
    await patch('veo_predios',pid,{cancelled:false,cancelled_reason:null,cancelled_by:null,cancelled_at:null,updated_at:new Date().toISOString()});
    await audit(me,pid,'cancelacion','Reactivó el predio (quitó la cancelación)');return{ok:true};
   }
   // Cancelar: el broker puede sobre sus propios predios; supervisión sobre todos. Motivo obligatorio.
   ensure(canEdit(me,p),'No puedes cancelar este predio.',403);
   const motivo=cleanText(b.reason,1000);ensure(motivo.length>=5,'Debes explicar el motivo de la cancelación (campo obligatorio).');
   await patch('veo_predios',pid,{cancelled:true,cancelled_reason:motivo,cancelled_by:me.id,cancelled_at:new Date().toISOString(),updated_at:new Date().toISOString()});
   await audit(me,pid,'cancelacion','Canceló el predio · Motivo: '+motivo);return{ok:true};
  }
  if(parts[2]==='request'&&method==='POST'){ensure(canEdit(me,p),'No puedes solicitar avance.',403);ensureActivoEditable(p);const to=PHASES[PHASES.indexOf(p.phase)+1];ensure(to,'El predio ya está en operación.');const docs=await list('veo_documents',{predio_id:`eq.${pid}`});const missing=reqItems(p,docs,to).filter(x=>!x.done).map(x=>x.label);ensure(!missing.length,'Faltan requisitos: '+missing.join('; '));const pending=await list('veo_requests',{predio_id:`eq.${pid}`,status:'eq.pendiente'});ensure(!pending.length,'Ya hay una solicitud pendiente.');await add('veo_requests',{predio_id:pid,from_phase:p.phase,to_phase:to,code:p.code,alias:p.alias,requester_name:me.display_name,reason:cleanText(b.reason,500)});await audit(me,pid,'solicitud',`Solicitó avance a ${to}`);return {ok:true}}
  if(parts[2]==='documents'&&parts[3]==='sign'&&method==='POST'){
   ensure(canEdit(me,p),'Sin permiso para adjuntar.',403);ensureUnlocked(req,me,p);ensureActivoEditable(p);ensure(DOC_TYPES.has(b.doc_type),'Tipo documental no válido.');ensure(Number.isSafeInteger(b.size_bytes)&&b.size_bytes>0&&b.size_bytes<=MAX_FILE,'El archivo debe ser de máximo 45 MB.');
   const filename=standardName(b.doc_type,b.original_filename,[]).replace(/_1(\.|$)/,'$1');const path=`${pid}/${crypto.randomUUID()}-${filename}`;
   return {url:await files.uploadUrl(path),storage_path:path,filename};
  }
  if(parts[2]==='documents'&&parts[3]==='complete'&&method==='POST'){
   ensure(canEdit(me,p),'Sin permiso para adjuntar.',403);ensureUnlocked(req,me,p);ensureActivoEditable(p);ensure(DOC_TYPES.has(b.doc_type)&&typeof b.storage_path==='string'&&b.storage_path.startsWith(`${pid}/`)&&b.storage_path.length<400,'Archivo inválido.');const geo=docGeo(b);
   const exists=await list('veo_documents',{storage_path:`eq.${b.storage_path}`,limit:1});ensure(!exists.length,'Archivo previamente registrado.');
   const size=await files.size(b.storage_path);ensure(size>0&&size<=MAX_FILE,'No se localizó el archivo cargado o supera el límite.');
   const prior=await list('veo_documents',{predio_id:`eq.${pid}`,select:'doc_type,original_filename'});
   await add('veo_documents',{predio_id:pid,doc_type:b.doc_type,storage_path:b.storage_path,original_filename:standardName(b.doc_type,b.original_filename,prior),source_filename:cleanText(b.original_filename,180),size_bytes:size,uploaded_by_name:me.display_name,...geo});await audit(me,pid,'documento',`Adjuntó ${b.doc_type}`);const saved=await one('veo_documents',{storage_path:`eq.${b.storage_path}`});return{ok:true,id:saved?.id||null};
  }
 }
 if(parts[0]==='requests'&&parts[2]==='resolve'&&method==='POST'){
  ensure(mayManage(me),'Sólo supervisión puede aprobar.',403);const r=await one('veo_requests',{id:`eq.${+parts[1]}`});ensure(r&&r.status==='pendiente','Solicitud ya resuelta o inexistente.',404);const p=await predioFor(me,r.predio_id);ensureActivoEditable(p);ensure(['aprobada','rechazada'].includes(b.decision),'Decisión inválida.');
  // Rechazar exige motivo; el motivo queda en la bitácora del predio.
  const note=cleanText(b.review_note,500);if(b.decision==='rechazada')ensure(note.length>=5,'Escribe el motivo del rechazo (mínimo 5 caracteres); quedará en la bitácora.');
  if(b.decision==='aprobada'){const docs=await list('veo_documents',{predio_id:`eq.${p.id}`});const missing=reqItems(p,docs,r.to_phase).filter(x=>!x.done);ensure(!missing.length,'Faltan requisitos: '+missing.map(x=>x.label).join('; '));await patch('veo_predios',p.id,{phase:r.to_phase,updated_at:new Date().toISOString()})}
  await patch('veo_requests',r.id,{status:b.decision,review_note:note});
  const etapa=PHASE_LABEL[r.to_phase]||r.to_phase;
  await audit(me,p.id,'fase',b.decision==='rechazada'?`Rechazó el avance a ${etapa}. Motivo: ${note}`:`Aprobó el avance a ${etapa}${note?'. Comentario: '+note:''}`);return{ok:true};
 }
 if(parts[0]==='documents'&&parts[1]){
  const d=await one('veo_documents',{id:`eq.${+parts[1]}`});ensure(d,'Documento no encontrado.',404);const p=await predioFor(me,d.predio_id);
  if(parts[2]==='content'&&method==='GET'){
   // ?size=thumb → miniatura ligera si existe (mapa). La redirección se guarda 10 min para que el navegador reutilice la imagen.
   const path=req.query?.size==='thumb'&&d.thumb_path?d.thumb_path:d.storage_path;
   const link=await files.downloadUrl(path,900);res.statusCode=302;res.setHeader('Cache-Control','private, max-age=600');res.setHeader('Location',link);res.end();return null;
  }
  // Miniatura: la genera el navegador (≤900 KB JPG) al subir la foto o la primera vez que alguien la ve en el mapa.
  if(parts[2]==='thumb'&&method==='POST'&&['sign','complete'].includes(parts[3])){
   ensure(mediaKind(d)==='img','Sólo las fotos llevan miniatura.');if(d.thumb_path)return {ok:true,exists:true};const path=thumbPathFor(d);
   if(parts[3]==='sign'){return {url:await files.uploadUrl(path),thumb_path:path}}
   const size=await files.size(path);ensure(size>0&&size<=THUMB_MAX,'Miniatura no válida.');
   await patch('veo_documents',d.id,{thumb_path:path});return {ok:true};
  }
  if(parts.length===2&&method==='DELETE'){ensure(canEdit(me,p),'Sin permiso para eliminar documentos.',403);ensureUnlocked(req,me,p);ensureActivoEditable(p);await remove('veo_documents',d.id);try{await files.remove(d.storage_path)}catch(_){console.warn('Pendiente de limpieza',d.id)}await audit(me,p.id,'documento','Eliminó documento');return{ok:true}}
 }
 throw codeError(404,'Ruta de API no encontrada.');
}
module.exports=async function(req,res){try{const data=await handle(req,res);if(!res.writableEnded)send(res,200,data===undefined?{ok:true}:data)}catch(e){const status=e.status||500;
 // La página del Dashboard de venta se abre navegando: sin sesión o sin permiso se regresa a VEO (no a un JSON).
 if(req.method==='GET'&&String(req.query?.route||'')==='venta'&&(status===401||status===403)&&!res.writableEnded){res.statusCode=302;res.setHeader('Location','/?vista=operacion');res.setHeader('Cache-Control','no-store');res.end();return}if(status>=500){console.error('VEO API',status,e.message);if(Sentry){Sentry.withScope(s=>{s.setTag('route',String(req.query?.route||''));s.setTag('method',req.method||'');s.setTag('status',String(status));Sentry.captureException(e)});await Sentry.flush(2000).catch(()=>{})}}if(!res.writableEnded)send(res,status,{detail:e.status?e.message:'Error interno del servidor.'})}};
// Sólo para tests locales, no expone ninguna ruta adicional de servicio.
module.exports._internal={handle,hashPassword,checkPassword,signedSession,decodeSession};