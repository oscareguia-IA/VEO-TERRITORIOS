'use strict';
// Genera el PDF del "Reporte ejecutivo de sitios" desde el servidor, con un navegador headless
// (puppeteer-core + @sparticuz/chromium). Abre /api/reporte-impresion (misma app, autorizado por token),
// que trae los datos ya incrustados + reporte.js, y ejecuta VEOReport.pdfBase64() dentro de la página.
// Devuelve un Buffer con el PDF, o lanza si no se pudo. El llamador decide qué hacer si falla.

let _chromium, _puppeteer;

// Deadline global: si algo tarda más que esto, abortamos y el correo se manda sin adjunto
// (así nunca rebasamos el maxDuration de la función en Vercel).
async function generarPdf({ base, token, deadlineMs = 45000 } = {}) {
  if (!base) throw new Error('reporte-pdf: falta base URL.');
  if (!token || String(token).trim().length < 16) throw new Error('reporte-pdf: falta token.');
  // @sparticuz/chromium v158 es ES Module: hay que cargarlo con import() dinámico (require() falla en Vercel).
  const mod = _chromium || (_chromium = await import('@sparticuz/chromium'));
  const chromium = mod.default || mod;
  const pmod = _puppeteer || (_puppeteer = await import('puppeteer-core'));
  const puppeteer = pmod.default || pmod;

  let browser;
  const tarea = (async () => {
    browser = await puppeteer.launch({
      args: chromium.args,
      defaultViewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
      executablePath: await chromium.executablePath(),
      headless: chromium.headless ?? true,
    });
    const page = await browser.newPage();
    const url = String(base).replace(/\/+$/, '') + '/api/reporte-impresion?token=' + encodeURIComponent(token);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForFunction('window.__ready===true', { timeout: 15000 });
    const b64 = await page.evaluate(() => window.__generar());
    if (!b64) throw new Error('reporte-pdf: la página no devolvió el PDF.');
    return Buffer.from(b64, 'base64');
  })();

  const limite = new Promise((_, rej) => setTimeout(() => rej(new Error('reporte-pdf: tiempo agotado (' + deadlineMs + ' ms).')), deadlineMs));
  try {
    return await Promise.race([tarea, limite]);
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

module.exports = { generarPdf };
