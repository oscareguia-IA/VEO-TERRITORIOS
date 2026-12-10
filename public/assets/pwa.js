// VEO · App instalable (PWA): acceso directo en la pantalla de inicio, sin tiendas.
(function(){'use strict';
 if('serviceWorker' in navigator&&location.protocol==='https:')
  window.addEventListener('load',()=>navigator.serviceWorker.register('/sw.js').catch(e=>console.warn('PWA opcional:',e.message)));
 let deferred=null;
 const ua=navigator.userAgent||'';
 const isIOS=/iphone|ipad|ipod/i.test(ua)||(navigator.platform==='MacIntel'&&navigator.maxTouchPoints>1);
 const standalone=()=>window.matchMedia?.('(display-mode: standalone)').matches||navigator.standalone===true;
 window.addEventListener('beforeinstallprompt',e=>{e.preventDefault();deferred=e;document.dispatchEvent(new Event('veo-install-ready'))});
 window.addEventListener('appinstalled',()=>{deferred=null;try{localStorage.setItem('veo_install_hidden','1')}catch(_){}document.dispatchEvent(new Event('veo-install-ready'))});
 window.VEOInstall={
  isIOS,standalone,
  canPrompt:()=>!!deferred,
  // Mostrar la invitación sólo si aún no está instalada y no se ocultó
  shouldOffer:()=>{if(standalone())return false;try{if(localStorage.getItem('veo_install_hidden'))return false}catch(_){}return isIOS||!!deferred||/android/i.test(ua)},
  hide:()=>{try{localStorage.setItem('veo_install_hidden','1')}catch(_){}},
  async prompt(){if(!deferred)return false;deferred.prompt();const r=await deferred.userChoice.catch(()=>null);deferred=null;return r?.outcome==='accepted'}
 };
 // El inicio pudo dibujarse antes de que cargara este archivo: avisar para que se actualice.
 document.dispatchEvent(new Event('veo-install-ready'));

 // ── Auto-actualización ──────────────────────────────────────────
 // Detecta un despliegue nuevo (cambia el ?v= de crm.js en index.html) y actualiza sin que el usuario
 // tenga que limpiar el caché: recarga sola si la pestaña está en segundo plano, o muestra un aviso para
 // recargar con un clic si la está usando. El service worker ya pide el HTML y los scripts frescos de la red.
 const verDe=s=>{try{return new URL(s,location.href).searchParams.get('v')||''}catch(_){return ''}};
 const script=document.querySelector('script[src*="/assets/crm.js"]');
 const versionActual=script?verDe(script.src):'';
 let avisado=false;
 async function hayVersionNueva(){
  if(avisado||!versionActual)return;
  try{
   const r=await fetch('/index.html?_='+Date.now(),{cache:'no-store'});if(!r.ok)return;
   const m=(await r.text()).match(/\/assets\/crm\.js\?v=([0-9a-zA-Z-]+)/);
   if(!m||!m[1]||m[1]===versionActual)return;
   avisado=true;
   try{const reg=await navigator.serviceWorker?.getRegistration();if(reg)await reg.update()}catch(_){}
   if(document.hidden){location.reload();return}
   mostrarAviso();
  }catch(_){}
 }
 function mostrarAviso(){
  if(document.getElementById('veo-update-banner'))return;
  const b=document.createElement('div');b.id='veo-update-banner';
  b.setAttribute('style','position:fixed;z-index:999;left:50%;bottom:22px;transform:translateX(-50%);display:flex;gap:14px;align-items:center;max-width:92vw;background:#0d213b;border:1px solid #3b9fae;box-shadow:0 20px 60px #000a;color:#e8fcff;padding:13px 16px;border-radius:13px;font:600 12px/1.4 "DM Sans",system-ui,sans-serif');
  b.innerHTML='<span>Hay una versión nueva de VEO.</span>';
  const boton=document.createElement('button');boton.type='button';boton.textContent='Actualizar';
  boton.setAttribute('style','border:0;border-radius:9px;background:linear-gradient(110deg,#ff3c61,#ff6079);color:#fff;font:800 11px/1 "DM Sans",system-ui,sans-serif;letter-spacing:.6px;padding:10px 14px;cursor:pointer;white-space:nowrap');
  boton.addEventListener('click',()=>location.reload());
  b.appendChild(boton);document.body.appendChild(b);
 }
 document.addEventListener('visibilitychange',()=>{if(!document.hidden)hayVersionNueva()});
 setInterval(hayVersionNueva,120000); // cada 2 minutos
 setTimeout(hayVersionNueva,8000);
})();
