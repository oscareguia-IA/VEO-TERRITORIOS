// VEO · Mapa de oportunidades sobre Google Maps (JavaScript API oficial, vista de calles).
// Expone la misma interfaz que VEOMapNative (mapa-fluido.js) para que crm.js no cambie:
//   new VEOGoogleMap(el,{center,zoom,markers,onMarker}) · fitBounds · flyTo · setRoute · setMarkers · setMode · remove · userNavigated
(function(){
  'use strict';

  const pinSvg=color=>'data:image/svg+xml;charset=UTF-8,'+encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="34" height="44" viewBox="0 0 34 44">
      <path d="M17 1.5C8.4 1.5 1.5 8.3 1.5 16.8 1.5 28.3 17 42.5 17 42.5S32.5 28.3 32.5 16.8C32.5 8.3 25.6 1.5 17 1.5Z" fill="${color}" stroke="#fff" stroke-width="3"/>
      <circle cx="17" cy="16.5" r="5" fill="#fff"/></svg>`);

  const clusterSvg=(n)=>{const r=n<10?20:n<50?24:28,d=r*2+12;return {d,url:'data:image/svg+xml;charset=UTF-8,'+encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${d}" height="${d}" viewBox="0 0 ${d} ${d}"><circle cx="${d/2}" cy="${d/2}" r="${r+5}" fill="#fa3b74" fill-opacity=".28"/><circle cx="${d/2}" cy="${d/2}" r="${r}" fill="#fa3b74" stroke="#fff" stroke-width="3"/></svg>`)}};
  const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const fecha=v=>{const d=new Date(v);return isNaN(d)?'':d.toLocaleDateString('es-MX',{day:'numeric',month:'short',year:'numeric'})};
  const mediaUrl=m=>'/api/documents/'+encodeURIComponent(m.id)+'/content';

  // Visor a pantalla completa dentro de la app: todas las fotos/videos del pin, flechas, deslizar, teclado y ✕ Cerrar.
  function openLightbox(items,start,opts={}){
    if(!items.length)return;let i=Math.max(0,Math.min(items.length-1,start||0));
    const root=document.createElement('div');root.className='veo-lb';root.setAttribute('role','dialog');root.setAttribute('aria-modal','true');root.setAttribute('aria-label',opts.label||'Fotos del predio');
    root.innerHTML=`<div class="veo-lb-top"><span class="veo-lb-count"></span><button type="button" class="veo-lb-close" aria-label="${esc(opts.closeLabel||'Cerrar y volver al mapa')}">✕ Cerrar</button></div>
      <div class="veo-lb-stage"></div><p class="veo-lb-cap"></p>
      ${items.length>1?'<button type="button" class="veo-lb-nav prev" aria-label="Anterior">‹</button><button type="button" class="veo-lb-nav next" aria-label="Siguiente">›</button><div class="veo-lb-dots"></div>':''}`;
    const stage=root.querySelector('.veo-lb-stage'),cap=root.querySelector('.veo-lb-cap'),count=root.querySelector('.veo-lb-count'),dots=root.querySelector('.veo-lb-dots');
    const show=n=>{i=(n+items.length)%items.length;const it=items[i];stage.querySelectorAll('video').forEach(v=>v.pause());
      stage.classList.remove('is-doc');
      if(it.kind==='video'){stage.innerHTML=`<video src="${esc(it.full)}" controls playsinline autoplay></video>`;
        // Mantener el aspecto real del video (incl. verticales 9:16): al leer sus dimensiones
        // fijamos la proporción del recuadro, para que nunca se estire ni se recorte.
        const vid=stage.querySelector('video');
        vid.addEventListener('loadedmetadata',()=>{if(vid.videoWidth&&vid.videoHeight)vid.style.aspectRatio=vid.videoWidth+' / '+vid.videoHeight},{once:true});}
      // Documentos del expediente: PDF dentro de la app; lo que el navegador no puede mostrar, con opción de descargar.
      else if(it.kind==='pdf'){stage.classList.add('is-doc');stage.innerHTML=`<iframe class="veo-lb-doc" src="${esc(it.full)}" title="${esc(it.name||'Documento')}"></iframe>`}
      else if(it.kind==='file'){stage.classList.add('is-doc');stage.innerHTML=`<div class="veo-lb-file"><div class="veo-lb-file-ico">▤</div><b>${esc(it.name||'Archivo')}</b><p>Este tipo de archivo no se puede mostrar dentro de VEO.</p><a class="btn btn-primary" href="${esc(it.full)}" target="_blank" rel="noopener">⤓ DESCARGAR ARCHIVO</a></div>`}
      else{stage.innerHTML=`<img alt="${esc(it.alt||'Foto del predio')}" src="${esc(it.thumb||it.full)}">`;const im=stage.querySelector('img');
        if(it.thumb&&it.thumb!==it.full){stage.classList.add('is-loading');const big=new Image();big.onload=()=>{if(im.isConnected){im.src=it.full;stage.classList.remove('is-loading')}};big.onerror=()=>stage.classList.remove('is-loading');big.src=it.full}}
      cap.textContent=it.cap||'';count.textContent=items.length>1?`${i+1} / ${items.length}`:'';
      if(dots)dots.innerHTML=items.map((_,k)=>`<i class="${k===i?'on':''}"></i>`).join('')};
    const close=()=>{document.removeEventListener('keydown',key,true);stage.querySelectorAll('video').forEach(v=>v.pause());root.remove();document.body.classList.remove('veo-lb-open')};
    const key=e=>{if(e.key==='Escape'){e.preventDefault();e.stopPropagation();close()}else if(e.key==='ArrowRight'){e.preventDefault();show(i+1)}else if(e.key==='ArrowLeft'){e.preventDefault();show(i-1)}};
    root.addEventListener('click',e=>{if(e.target.closest('.veo-lb-close'))return close();const nv=e.target.closest('.veo-lb-nav');if(nv)return show(i+(nv.classList.contains('next')?1:-1));if(e.target===root||e.target===stage)close()});
    let x0=null;stage.addEventListener('touchstart',e=>{x0=e.touches[0].clientX},{passive:true});
    stage.addEventListener('touchend',e=>{if(x0==null)return;const dx=e.changedTouches[0].clientX-x0;x0=null;if(Math.abs(dx)>45&&items.length>1)show(i+(dx<0?1:-1))},{passive:true});
    document.addEventListener('keydown',key,true);document.body.append(root);document.body.classList.add('veo-lb-open');show(i);root.querySelector('.veo-lb-close').focus();
  }
  window.VEOLightbox=openLightbox;

  class VEOGoogleMap{
    constructor(el,{center=[25.6866,-100.3161],zoom=12,markers=[],onMarker}={}){
      const gm=window.google.maps;this.gm=gm;this.el=el;this.onMarker=onMarker;this.userNavigated=false;
      this.map=new gm.Map(el,{
        center:{lat:center[0],lng:center[1]},zoom,mapTypeId:'roadmap',
        mapTypeControl:false,streetViewControl:false,fullscreenControl:true,rotateControl:false,
        clickableIcons:false,gestureHandling:'greedy',keyboardShortcuts:true,
        zoomControl:true,zoomControlOptions:{position:gm.ControlPosition.RIGHT_BOTTOM},
        styles:[{featureType:'poi.business',stylers:[{visibility:'off'}]},{featureType:'poi',elementType:'labels.icon',stylers:[{visibility:'off'}]}]
      });
      this.info=new gm.InfoWindow({maxWidth:270});
      this.openKey=null;
      this.info.addListener('closeclick',()=>{this.openKey=null});
      this.info.addListener('domready',()=>this.wireGallery());
      this.routeLines=[];this.markerObjs=[];
      this.map.addListener('dragstart',()=>{this.userNavigated=true});
      this.map.addListener('click',()=>this.closeInfo());
      el.addEventListener('wheel',()=>{this.userNavigated=true},{passive:true});
      // Botones dentro del globo (expediente, flechas del carrusel)
      this._clickHandler=e=>{
        const ph=e.target.closest?.('.veo-gmap-slide a');
        if(ph){e.preventDefault();const track=ph.closest('.veo-gmap-track');const figs=[...(track?.querySelectorAll('.veo-gmap-slide')||[])];
          const items=figs.map(f=>{const a=f.querySelector('a'),v=f.querySelector('video'),img=f.querySelector('img');return v?{kind:'video',full:v.getAttribute('src'),cap:f.querySelector('figcaption')?.textContent||''}:{kind:'img',full:a?.getAttribute('href'),thumb:img?.getAttribute('src'),alt:img?.getAttribute('alt'),cap:f.querySelector('figcaption')?.textContent||''}}).filter(x=>x.full);
          openLightbox(items,figs.indexOf(ph.closest('.veo-gmap-slide')));return}
        const nav=e.target.closest?.('[data-veo-nav]');
        if(nav){e.preventDefault();const track=nav.closest('.veo-gmap-media')?.querySelector('.veo-gmap-track');if(track){track.scrollBy({left:(nav.dataset.veoNav==='next'?1:-1)*track.clientWidth,behavior:'smooth'});setTimeout(()=>track._veoFit?.(),420)}return}
        const more=e.target.closest?.('[data-veo-more]');
        if(more){e.preventDefault();const box=more.closest('.veo-gmap-notes');const open=box?.classList.toggle('is-open');more.textContent=open?'Ver menos':'Ver más';return}
        const b=e.target.closest?.('[data-veo-open]');
        if(b){e.preventDefault();this.closeInfo();this.onMarker?.(Number(b.dataset.veoOpen))}
      };
      el.addEventListener('click',this._clickHandler);
      this.setMarkers(markers);
      this.watchTiles();
    }

    // Vigilancia de la cartografía: si los mosaicos no terminan de cargar (red móvil lenta,
    // pestaña en segundo plano, cambio de tamaño), se piden de nuevo; si aun así no llegan,
    // se muestra un botón para recargar sólo el mapa.
    watchTiles(){
      const gm=this.gm;this.tilesOk=false;this._tries=0;
      const ok=()=>{this.tilesOk=true;clearTimeout(this._tileTimer);this.el.querySelector('.veo-gmap-retry')?.remove()};
      const pending=()=>{if(this.destroyed)return;this.tilesOk=false;clearTimeout(this._tileTimer);this._tileTimer=setTimeout(check,6000)};
      const drawn=()=>[...this.el.querySelectorAll('.gm-style img')].some(i=>i.complete&&i.naturalWidth>=256);
      const check=()=>{if(this.destroyed||this.tilesOk)return;if(drawn()){ok();return}
        if(this._tries<2){this._tries++;this.nudge();this._tileTimer=setTimeout(check,6000);return}
        this.showRetry()};
      this.map.addListener('tilesloaded',ok);
      this.map.addListener('zoom_changed',pending);
      this._onWake=()=>{if(document.visibilityState!=='hidden'&&!this.tilesOk&&!this.destroyed){this._tries=0;this.nudge();pending()}};
      document.addEventListener('visibilitychange',this._onWake);window.addEventListener('online',this._onWake);
      this._resizeObs=window.ResizeObserver?new ResizeObserver(()=>{if(!this.destroyed){this.nudge();this.sizeMedia()}}):null;this._resizeObs?.observe(this.el);
      pending();
    }
    nudge(){ // vuelve a solicitar los mosaicos visibles sin mover el mapa de forma perceptible
      const c=this.map?.getCenter();if(!c)return;this.map.panBy(0,1);this.map.panBy(0,-1);this.map.setCenter(c)
    }
    showRetry(){
      if(this.el.querySelector('.veo-gmap-retry'))return;
      const b=document.createElement('button');b.type='button';b.className='veo-gmap-retry';b.textContent='↻ Recargar cartografía';
      b.addEventListener('click',e=>{e.stopPropagation();b.remove();(window.veoReloadMap||(()=>{this._tries=0;this.nudge()}))()});
      this.el.appendChild(b);
    }

    bounds({south,west,north,east}){return new this.gm.LatLngBounds({lat:south,lng:west},{lat:north,lng:east})}

    fitBounds(b,{padding={x:20,y:30},maxZoom=15}={}){
      if(!b||this.destroyed)return;
      this.map.fitBounds(this.bounds(b),{top:padding.y,bottom:padding.y,left:padding.x,right:padding.x});
      this.gm.event.addListenerOnce(this.map,'idle',()=>{if(this.map.getZoom()>maxZoom)this.map.setZoom(maxZoom)});
    }

    flyTo(center,zoom){
      if(this.destroyed)return;
      const target={lat:+center[0],lng:+center[1]};
      if(zoom!=null&&Math.abs(this.map.getZoom()-zoom)>2){this.map.setZoom(zoom);this.map.setCenter(target)}
      else{this.map.panTo(target);if(zoom!=null)this.map.setZoom(zoom)}
    }

    setRoute(lines,{color='#ff416d'}={}){
      for(const l of this.routeLines)l.setMap(null);
      this.routeLines=[];
      if(this.destroyed||!Array.isArray(lines))return;
      for(const pts of lines){
        if(!pts?.length)continue;
        const path=pts.map(p=>({lat:+p[0],lng:+p[1]}));
        this.routeLines.push(new this.gm.Polyline({map:this.map,path,strokeColor:'#ffffff',strokeOpacity:.9,strokeWeight:10,clickable:false,zIndex:10}));
        this.routeLines.push(new this.gm.Polyline({map:this.map,path,strokeColor:color,strokeOpacity:.95,strokeWeight:6,clickable:false,zIndex:11}));
      }
    }

    setMarkers(markers){
      try{this.clusterer?.clearMarkers();this.clusterer?.setMap?.(null)}catch(_){}this.clusterer=null;
      for(const m of this.markerObjs)m.setMap(null);
      this.markerObjs=[];this.byPredio=new Map();this.closeInfo();
      if(this.destroyed)return;
      // Agrupación de pines al alejar el mapa (librería oficial de Google); si no cargó, pines sueltos.
      const MC=window.markerClusterer,predioMarkers=[];
      const gm=this.gm,hover=!window.matchMedia?.('(hover: none)').matches;
      for(const item of markers||[]){
        if(!Number.isFinite(item.lat)||!Number.isFinite(item.lng))continue;
        const isPhoto=item.kind==='foto',key=String(item.key||item.id);
        const marker=new gm.Marker({
          map:(MC&&!isPhoto)?null:this.map,position:{lat:item.lat,lng:item.lng},title:item.label||item.name||'',
          zIndex:isPhoto?5:20,optimized:true,
          icon:isPhoto
            ?{path:gm.SymbolPath.CIRCLE,scale:6,fillColor:item.color||'#fa3b74',fillOpacity:1,strokeColor:'#ffffff',strokeWeight:2}
            :{url:pinSvg(item.color||'#fa3b74'),scaledSize:new gm.Size(30,39),anchor:new gm.Point(15,38),labelOrigin:new gm.Point(15,-10)},
          label:isPhoto?null:{text:(item.cancelled?'✕ ':item.onHold?'⏸ ':'')+String(item.name||'').slice(0,28),className:'veo-gmap-label'+(item.cancelled?' is-cancel':item.onHold?' is-onhold':''),color:'#ffffff',fontSize:'12px',fontWeight:'700'}
        });
        const show=()=>{if(this.openKey===key)return;this.openKey=key;this.info.setContent(this.balloonHtml(item));this.info.open({map:this.map,anchor:marker})};
        // Si el pin está dentro de un grupo, acercar hasta que se separe y luego abrir su globo
        const open=()=>{if(this.clusterer&&!marker.getMap()){this.map.panTo(marker.getPosition());this.map.setZoom(Math.max(this.map.getZoom()||0,17));gm.event.addListenerOnce(this.map,'idle',()=>setTimeout(show,120))}else show()};
        if(!isPhoto)this.byPredio.set(Number(item.id),open);
        if(hover)marker.addListener('mouseover',open);
        marker.addListener('click',open); // celular y laptop: el globo se abre; el expediente desde su botón
        this.markerObjs.push(marker);
        if(MC&&!isPhoto)predioMarkers.push(marker);
      }
      if(MC&&predioMarkers.length){
        this.clusterer=new MC.MarkerClusterer({map:this.map,markers:predioMarkers,
          algorithm:new MC.SuperClusterAlgorithm({radius:72,maxZoom:15}),
          renderer:{render:({count,position})=>{const ic=clusterSvg(count);return new gm.Marker({position,zIndex:1000+count,title:count+' predios · toca para acercar',
            icon:{url:ic.url,scaledSize:new gm.Size(ic.d,ic.d),anchor:new gm.Point(ic.d/2,ic.d/2)},
            label:{text:String(count),color:'#ffffff',fontSize:count<100?'14px':'12px',fontWeight:'800'}})}},
          onClusterClick:(e,cluster,map)=>{this.userNavigated=true;this.closeInfo();if(cluster.bounds)map.fitBounds(cluster.bounds,{top:60,bottom:60,left:40,right:40});else{map.panTo(cluster.position);map.setZoom((map.getZoom()||12)+2)}}});
      }
    }

    closeInfo(){this.info?.close();this.openKey=null}

    // Abre el globo de un predio (usado al tocarlo en la lista "Predios georreferenciados")
    openMarker(id){const open=this.byPredio?.get(Number(id));if(!open)return false;this.openKey=null;this.el.scrollIntoView({behavior:'smooth',block:'center'});setTimeout(()=>{if(!this.destroyed)open()},450);return true}

    balloonHtml(item){
      const media=Array.isArray(item.media)?item.media:[];
      let gallery='';
      if(media.length){
        const slides=media.map(m=>{
          const url=esc(mediaUrl(m));
          const body=m.kind==='video'
            ?`<video src="${url}" controls playsinline preload="metadata"></video>`
            :`<a href="${url}" title="Ver en grande"><img src="${url}?size=thumb" alt="${esc(m.name||'Foto del predio')}" loading="lazy" decoding="async"${m.thumb?'':` onload="window.veoThumbBackfill&&window.veoThumbBackfill(${Number(m.id)||0},this)"`} onerror="this.closest('.veo-gmap-slide').classList.add('is-broken')"></a>`;
          return `<figure class="veo-gmap-slide">${body}<figcaption>${m.kind==='video'?'🎬 ':'📷 '}${esc(m.by||'Sin autor')} · ${esc(fecha(m.at))}</figcaption></figure>`;
        }).join('');
        const nav=media.length>1?`<button type="button" class="veo-gmap-nav prev" data-veo-nav="prev" aria-label="Anterior">‹</button><button type="button" class="veo-gmap-nav next" data-veo-nav="next" aria-label="Siguiente">›</button><span class="veo-gmap-count">1 / ${media.length}</span>`:'';
        gallery=`<div class="veo-gmap-media"><div class="veo-gmap-track">${slides}</div>${nav}</div>`;
      }
      return `<div class="veo-gmap-info">${gallery}`+
        `<strong class="veo-gmap-title">${esc(item.name||'Predio VEO')}</strong>`+
        (item.cancelled?`<span class="veo-gmap-cancel">✕ CANCELADO</span>`:'')+
        (item.onHold&&!item.cancelled?`<span class="veo-gmap-onhold">⏸ ON HOLD</span>`:'')+
        `<small class="veo-gmap-sub">${esc(item.code||'')}</small>`+
        (item.corridorName?`<small class="veo-gmap-corr">${esc(item.corridorName)}</small>`:'')+
        (Number.isFinite(+item.score)&&item.score!==null&&item.score!==''?(()=>{const s=Math.max(0,Math.min(100,Math.round(+item.score))),c=s>=70?'ok':s>=50?'mid':'low';return `<div class="veo-gmap-score ${c}"><span>Calificación</span><b>${s}%</b><i><em style="width:${s}%"></em></i></div>`})():'')+
        (String(item.notes||'').trim()?`<div class="veo-gmap-notes"><small>Observaciones de factibilidad y negociación</small><p>${esc(String(item.notes).trim())}</p>${String(item.notes).trim().length>140?'<button type="button" class="veo-gmap-more" data-veo-more>Ver más</button>':''}</div>`:'')+
        `<div class="veo-gmap-actions">`+
        (item.googleUrl?`<a class="veo-gmap-maps" href="${esc(item.googleUrl)}" target="_blank" rel="noopener noreferrer">↗ Google Maps</a>`:'')+
        `<button type="button" class="veo-gmap-open" data-veo-open="${esc(item.id)}">Expediente</button></div></div>`;
    }

    // Contador "n / total" al deslizar y pausa de videos que salen de vista
    wireGallery(){
      const track=this.el.querySelector('.veo-gmap-info .veo-gmap-track');if(!track||track.dataset.wired)return;
      track.dataset.wired='1';
      const count=track.parentNode.querySelector('.veo-gmap-count'),total=track.children.length;
      // El visor toma la altura de la foto/video que se está viendo: horizontal (16:9) más bajo,
      // vertical (9:16) más alto, siempre mostrando la imagen completa.
      const current=()=>Math.min(total-1,Math.max(0,Math.round(track.scrollLeft/Math.max(1,track.clientWidth))));
      this.sizeMedia();
      const fit=()=>{const s=track.children[current()];if(s&&s.offsetHeight){track.style.height=s.offsetHeight+'px'}};
      track.querySelectorAll('img').forEach(img=>{if(!img.complete)img.addEventListener('load',fit,{once:true});img.addEventListener('error',fit,{once:true})});
      track.querySelectorAll('video').forEach(v=>v.addEventListener('loadedmetadata',fit,{once:true}));
      requestAnimationFrame(fit);track._veoFit=fit;track.addEventListener('scrollend',fit,{passive:true});
      let t=null;
      track.addEventListener('scroll',()=>{clearTimeout(t);t=setTimeout(()=>{
        const i=current();fit();
        if(count)count.textContent=(i+1)+' / '+total;
        [...track.querySelectorAll('video')].forEach((v,idx)=>{if(v.closest('.veo-gmap-slide')!==track.children[i])v.pause()});
      },80)},{passive:true});
    }

    // Alto máximo de la foto/video del globo según el espacio real del mapa: en celular el mapa
    // mide ~400 px, así que una foto vertical no puede usar 340 px más el título y los botones.
    sizeMedia(){
      const h=this.el.clientHeight||0;const max=Math.max(120,Math.min(340,h-215));
      this.el.style.setProperty('--veo-gm-media-max',max+'px');
    }
    setMode(){this.map?.setMapTypeId('roadmap')} // siempre calles

    remove(){
      this.destroyed=true;clearTimeout(this._tileTimer);this._resizeObs?.disconnect();document.removeEventListener('visibilitychange',this._onWake);window.removeEventListener('online',this._onWake);
      try{this.info?.close();this.clusterer?.clearMarkers();this.clusterer?.setMap?.(null);for(const m of this.markerObjs)m.setMap(null);for(const l of this.routeLines)l.setMap(null);this.gm.event.clearInstanceListeners(this.map);this.gm.event.clearInstanceListeners(this.info)}catch(_){}
      this.el.removeEventListener('click',this._clickHandler);
      this.markerObjs=[];this.routeLines=[];
    }
  }

  window.VEOGoogleMap=VEOGoogleMap;
})();
