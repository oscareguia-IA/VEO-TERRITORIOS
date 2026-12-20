// Botón «Regresar a IA VantaMedia». Solo sale si la app se abrió desde el portal, que la abre con #desde-ia; se recuerda
// mientras viva esta pestaña, también al pasar por el acceso. Copia igual en la Mesa, VEO y Estructura.
(() => {
  const PORTAL = 'https://ia-vantamedia.vercel.app/', MARCA = 'desde-ia';
  try {
    if (location.hash === '#' + MARCA) { sessionStorage.setItem(MARCA, '1'); history.replaceState(history.state, '', location.pathname + location.search); }
    if (window.top !== window || !sessionStorage.getItem(MARCA)) return;
  } catch (e) { return; }
  const poner = () => {
    if (document.getElementById('regresar-ia')) return;
    const e = document.createElement('style'), b = document.createElement('button');
    e.textContent = '#regresar-ia{all:unset;box-sizing:border-box;position:fixed;left:max(14px,env(safe-area-inset-left));bottom:max(14px,env(safe-area-inset-bottom),var(--sube,0px));z-index:2147483000;display:inline-flex;align-items:center;gap:8px;min-height:40px;padding:0 16px 0 12px;border-radius:999px;cursor:pointer;font:650 13.5px/1 system-ui,-apple-system,sans-serif;color:#fff;background:#0b1526;border:1px solid #25d9ff;box-shadow:0 6px 20px rgba(0,0,0,.45);-webkit-tap-highlight-color:transparent}#regresar-ia:hover{background:#14304a}#regresar-ia:focus-visible{outline:3px solid #fff;outline-offset:2px}#regresar-ia svg{width:17px;height:17px;flex:none}@media(pointer:coarse){#regresar-ia{min-height:44px}}@media(max-width:640px){#regresar-ia .largo{display:none}}@media print{#regresar-ia{display:none}}';
    b.id = 'regresar-ia'; b.type = 'button'; b.title = 'Regresar a IA VantaMedia'; b.setAttribute('aria-label', b.title);
    b.innerHTML = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M12.5 4 6.5 10l6 6" fill="none" stroke="#25d9ff" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg><span><span class="largo">Regresar a </span>IA VantaMedia</span>';
    // El portal sigue abierto detrás: basta con cerrar esta ventana. Si el navegador no lo permite, se va al portal aquí mismo.
    b.addEventListener('click', () => { window.close(); setTimeout(() => location.assign(PORTAL), 350); });
    document.head.append(e); document.body.append(b);
    // Si abajo a la izquierda hay un menú, los controles o la bandeja de Vanti, sube para no taparlos.
    const acomodar = () => {
      // Una portada a pantalla completa (como la de Vanti) tapa todo lo demás: mientras esté abierta, el botón va dentro de ella.
      const portada = [...document.querySelectorAll('dialog[open]')].filter(x => x.matches(':modal') && x.offsetWidth > innerWidth * .9 && x.offsetHeight > innerHeight * .9).pop() || document.body;
      if (b.parentNode !== portada) portada.append(b);
      const r = b.getBoundingClientRect(); let sube = 0;
      const cajas = [...document.querySelectorAll('.mobile-nav,.vt,.vt-chat,.vch,#ctrls')].filter(x => portada.contains(x) && getComputedStyle(x).visibility !== 'hidden').map(x => x.getBoundingClientRect())
        .filter(x => x.width && x.height && x.left < r.right + 6 && x.right > r.left - 6 && x.bottom > innerHeight / 3).sort((x, y) => y.bottom - x.bottom);
      for (const x of cajas) if (innerHeight - x.bottom < Math.max(sube, 14) + r.height + 8) sube = Math.max(sube, innerHeight - x.top + 8);
      b.style.setProperty('--sube', Math.min(sube, innerHeight - r.height - 80) + 'px');
    };
    acomodar(); setInterval(acomodar, 300);
  };
  if (document.body) poner(); else document.addEventListener('DOMContentLoaded', poner);
})();
