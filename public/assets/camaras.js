/* VEO Territorios · Cámaras Hikvision en vivo (EZUIKit + ezopen).
 * El servidor (/api/camera/:id) entrega una URL ezopen y un stream token de corta vida; las llaves nunca llegan aquí.
 * Ahorro de datos (las cámaras transmiten por Starlink): cada reproductor se destruye al salir de la vista,
 * se pausa cuando la pestaña queda oculta y sólo se conecta cuando la tarjeta está en pantalla.
 * window.VEOCamaras.mount(raiz) / .destroyAll()
 */
(function(){
 'use strict';
 const LIB='/assets/vendor/ezuikit.js?v=9.0.26';
 const CONNECT_TIMEOUT_MS=25000;          // EZUIKit puede quedarse colgado si la red bloquea el video
 const MAX_TIMEOUT_MS=2147483647;
 // El reproductor envía sus consultas a EZVIZ como multipart/form-data, y Vercel entrega ese cuerpo vacío
 // al servidor (EZVIZ respondía 10001 «parámetros vacíos»). Sólo para nuestro intermediario /api/ezviz/
 // se convierte a application/x-www-form-urlencoded, que Vercel sí interpreta. Nada más se modifica.
 const EZ_PREFIX=location.origin+'/api/ezviz/';
 const toForm=b=>{if(typeof FormData==='undefined'||!(b instanceof FormData))return b;const p=new URLSearchParams();for(const [k,v] of b.entries())if(typeof v==='string')p.append(k,v);return p};
 if(!window.__veoEzvizBody){window.__veoEzvizBody=true;
  const f0=window.fetch;
  window.fetch=function(input,init){try{const url=typeof input==='string'?input:(input&&input.url)||String(input);if(String(url).indexOf(EZ_PREFIX)===0&&init&&init.body)init=Object.assign({},init,{body:toForm(init.body)})}catch(_){}return f0.call(this,input,init)};
  const open0=XMLHttpRequest.prototype.open,send0=XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open=function(m,url){this.__veoEz=String(url||'').indexOf(EZ_PREFIX)===0||String(url||'').indexOf('/api/ezviz/')===0;return open0.apply(this,arguments)};
  XMLHttpRequest.prototype.send=function(body){return send0.call(this,this.__veoEz?toForm(body):body)};
 }
 let libPromise=null;
 function loadLib(){
  if(window.EZUIKit&&window.EZUIKit.EZUIKitPlayer)return Promise.resolve(window.EZUIKit);
  if(!libPromise)libPromise=new Promise((ok,ko)=>{const s=document.createElement('script');s.src=LIB;s.async=true;
   s.onload=()=>window.EZUIKit&&window.EZUIKit.EZUIKitPlayer?ok(window.EZUIKit):ko(new Error('reproductor no disponible'));
   s.onerror=()=>{libPromise=null;s.remove();ko(new Error('no se pudo descargar el reproductor'))};document.head.appendChild(s)});
  return libPromise;
 }
 const ctrls=new Set();let observer=null,clockTimer=null,scope=document;
 // Indicadores de la vista: estado por cámara, estado del sitio, cámaras en vivo y reloj (hora de Monterrey).
 const LABEL={idle:'Esperando',loading:'Conectando',connecting:'Conectando',playing:'En vivo',paused:'En pausa',error:'Sin señal'};
 const TONE={idle:'wait',loading:'wait',connecting:'wait',playing:'ok',paused:'pause',error:'bad'};
 const fmt=new Intl.DateTimeFormat('es-MX',{timeZone:'America/Monterrey',day:'2-digit',month:'2-digit',year:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
 const parts=d=>Object.fromEntries(fmt.formatToParts(d).map(p=>[p.type,p.value]));
 const stamp=d=>{const p=parts(d);return `${p.day}-${p.month}-${p.year} ${p.hour}:${p.minute}:${p.second}`};
 const hm=d=>{const p=parts(d);return `${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute}`};
 function summary(){
  let live=0,total=0;const sites=new Map();
  scope.querySelectorAll('.cam-tile[data-cam]').forEach(t=>{const st=t.dataset.state||'idle';total++;if(st==='playing')live++;
   const pill=scope.querySelector(`[data-cam-status="${t.dataset.cam}"]`);if(pill){pill.dataset.tone=TONE[st]||'wait';pill.lastElementChild.textContent=LABEL[st]||st}
   const site=t.closest('[data-cam-site]');if(site){if(!sites.has(site))sites.set(site,[]);sites.get(site).push(st)}});
  for(const [site,sts] of sites){const b=site.querySelector('[data-cam-site-status]');if(!b)continue;
   const ok=sts.filter(x=>x==='playing').length,bad=sts.filter(x=>x==='error').length;
   const [tone,txt]=ok===sts.length?['ok','OPERACIÓN NORMAL']:bad===sts.length?['bad','SIN SEÑAL']:bad?['warn','SEÑAL PARCIAL']:sts.every(x=>x==='paused')?['pause','EN PAUSA']:['wait','CONECTANDO'];
   if(b.dataset.tone!==tone){b.dataset.tone=tone;b.lastElementChild.textContent=txt;const u=site.querySelector('[data-cam-updated]');if(u)u.textContent=hm(new Date())}}
  const n=scope.querySelector('[data-cam-live]');if(n)n.textContent=live;
  const k=scope.querySelector('[data-cam-kpi]');if(k)k.dataset.tone=live===total&&total?'ok':live?'warn':'wait';
 }
 function tick(){const d=new Date(),s=stamp(d);scope.querySelectorAll('[data-cam-clock]').forEach(e=>e.textContent=s);
  const now=scope.querySelector('[data-cam-now]');if(now)now.textContent=s.slice(11);const td=scope.querySelector('[data-cam-today]');if(td)td.textContent=s.slice(0,10).replace(/-/g,'/')+' · Monterrey'}
 function Tile(tile){
  const id=tile.dataset.cam,box=tile.querySelector('.cam-video'),ov=tile.querySelector('.cam-overlay');
  let run=0,player=null,timers=[],ro=null,state='idle',visible=false;
  const show=(html,cls)=>{ov.innerHTML=html;ov.className='cam-overlay'+(cls?' '+cls:'');ov.hidden=!html};
  const setState=s=>{state=s;tile.dataset.state=s;summary()};
  function stop(next='idle'){
   run++;timers.forEach(clearTimeout);timers=[];if(ro){ro.disconnect();ro=null}
   const p=player;player=null;if(p){try{const r=p.destroy();if(r&&r.catch)r.catch(()=>{})}catch(_){}} // corta WebSocket y decodificador
   box.innerHTML='';setState(next);
  }
  function fail(msg){stop('error');show(`<span class="cam-err">${msg}</span><button type="button" class="btn btn-ghost small" data-cam-retry>RECONECTAR</button>`,'is-error')}
  async function start(){
   stop('loading');const my=run;show('<span class="cam-spin"></span>Conectando cámara…');
   const alive=()=>my===run;
   try{
    const quality=tile.dataset.quality==='main'?'main':'sub';
    const r=await fetch(`/api/camera/${encodeURIComponent(id)}?quality=${quality}`,{credentials:'same-origin',cache:'no-store',signal:AbortSignal.timeout(20000)});
    if(!alive())return;
    if(r.status===401){fail('Tu sesión expiró. Vuelve a entrar.');return}
    const data=await r.json().catch(()=>({}));if(!alive())return;
    if(!r.ok)throw new Error(data.detail||data.error||('HTTP '+r.status));
    if(data.source!=='live')throw new Error(data.error||'sin señal');
    const EZ=await loadLib();if(!alive())return;
    setState('connecting');
    // Contenedor con id propio (EZUIKit lo busca por id y es dueño de su contenido).
    const cid='ezplayer-'+id+'-'+my;box.innerHTML=`<div id="${cid}" class="cam-player"></div>`;
    let playing=false;
    player=new EZ.EZUIKitPlayer({
     // env.domain apunta a nuestro intermediario: el certificado de la API de EZVIZ no lo acepta Chrome (ver lib/hikconnect.js).
     id:cid,url:data.url,accessToken:data.streamToken,env:{domain:location.origin+'/api/ezviz'},
     staticPath:location.origin+'/ezuikit_static', // decodificador servido desde nuestro dominio
     // Decodificador V1 (software, WASM): el V3 con aceleración de hardware (WebCodecs) falla con el video cifrado de las NVR en Chrome.
     decoderType:'v1',
     template:'simple',audio:false,scaleMode:2,width:box.clientWidth||640,height:box.clientHeight||360,language:'en',
     loggerOptions:{level:'ERROR'},
     handleSuccess:()=>{if(!alive())return;playing=true;setState('playing');show('')},
     handleError:info=>{if(!alive())return;const bad=info&&info.type==='handleRunTimeInfoError'&&Number(info.retcode)===5;
      const det=info?[info.retcode!=null?'código '+info.retcode:'',info.msg||info.message||info.type||''].filter(Boolean).join(' · ').replace(/[<>&"]/g,'').slice(0,140):'';
      try{console.warn('VEO cámara',id,det)}catch(_){}
      fail((bad?'Código de verificación de la NVR incorrecto.':'Se perdió la señal de la cámara.')+(det?`<small class="cam-det">${det}</small>`:''))}
    });
    if(window.ResizeObserver){ro=new ResizeObserver(()=>{try{player&&player.resize&&player.resize(box.clientWidth,box.clientHeight)}catch(_){}});ro.observe(box)}
    timers.push(setTimeout(()=>{if(alive()&&!playing)fail(`Sin video después de ${CONNECT_TIMEOUT_MS/1000} s.`)},CONNECT_TIMEOUT_MS));
    const left=Math.min(Math.max(Date.parse(data.expiresAt)-Date.now(),0),MAX_TIMEOUT_MS);
    timers.push(setTimeout(()=>{if(alive())fail('La sesión de la cámara expiró.')},left));
   }catch(e){if(alive())fail('No se pudo obtener la cámara: '+String(e&&e.message||e).replace(/[<>&"]/g,''))}
  }
  tile.addEventListener('click',ev=>{
   if(ev.target.closest('[data-cam-retry]')){start();return}
   const fs=ev.target.closest('[data-cam-full]');if(fs){const el=tile;(document.fullscreenElement===el?document.exitFullscreen():(el.requestFullscreen||el.webkitRequestFullscreen||(()=>{})).call(el));return}
   const hd=ev.target.closest('[data-cam-hd]');if(hd){tile.dataset.quality=tile.dataset.quality==='main'?'sub':'main';hd.classList.toggle('active',tile.dataset.quality==='main');hd.setAttribute('aria-pressed',tile.dataset.quality==='main');start()}
  });
  const c={tile,
   setVisible(v){visible=v;if(v&&document.visibilityState==='visible'&&(state==='idle'||state==='paused'))start();else if(!v&&state!=='idle'&&state!=='error'){stop('paused');show('Pausada fuera de pantalla')}},
   pause(){if(state!=='idle'&&state!=='error'){stop('paused');show('Pausada')}},
   resume(){if(visible&&state==='paused')start()},
   destroy(){stop('idle')}};
  return c;
 }
 function onVisibility(){for(const c of ctrls){if(document.visibilityState==='hidden')c.pause();else c.resume()}}
 function destroyAll(){if(clockTimer){clearInterval(clockTimer);clockTimer=null}for(const c of ctrls)c.destroy();ctrls.clear();if(observer){observer.disconnect();observer=null}document.removeEventListener('visibilitychange',onVisibility)}
 function mount(root){
  destroyAll();
  scope=root||document;const tiles=[...scope.querySelectorAll('.cam-tile[data-cam]')];if(!tiles.length)return;
  tick();clockTimer=setInterval(tick,1000);
  const byEl=new Map();
  for(const t of tiles){const c=Tile(t);ctrls.add(c);byEl.set(t,c)}
  if('IntersectionObserver' in window){observer=new IntersectionObserver(es=>{for(const e of es)byEl.get(e.target)?.setVisible(e.isIntersecting)},{threshold:0.15});tiles.forEach(t=>observer.observe(t))}
  else for(const c of ctrls)c.setVisible(true);
  document.addEventListener('visibilitychange',onVisibility);
  summary();
 }
 window.VEOCamaras={mount,destroyAll};
})();
