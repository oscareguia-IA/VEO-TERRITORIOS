'use strict';
// Genera el PDF del "Reporte ejecutivo de sitios" desde el servidor, con un navegador headless
// (puppeteer-core + @sparticuz/chromium). Abre /api/reporte-impresion (misma app, autorizado por token),
// que trae los datos ya incrustados + reporte.js, y ejecuta VEOReport.pdfBase64() dentro de la página.
// Devuelve un Buffer con el PDF, o lanza si no se pudo. El llamador decide qué hacer si falla.

let _chromium, _puppeteer;

async function generarPdf({ base, token, deadlineMs = 55000, scale = 1.5 } = {}) {
  if (!base) throw new Error('reporte-pdf: falta base URL.');
  if (!token || String(token).trim().length < 16) throw new Error('reporte-pdf: falta token.');
  const prog = { t0: Date.now(), fase: 'inicio' };
  const ms = () => Date.now() - prog.t0;

  let browser;
  const tarea = (async () => {
    // @sparticuz/chromium y puppeteer-core v26 son ES Modules: import() dinámico (require() falla en Vercel).
    const mod = _chromium || (_chromium = await import('@sparticuz/chromium'));
    const chromium = mod.default || mod;
    const pmod = _puppeteer || (_puppeteer = await import('puppeteer-core'));
    const puppeteer = pmod.default || pmod;
    prog.fase = 'modulos'; prog.modulos = ms();

    browser = await puppeteer.launch({
      args: chromium.args,
      defaultViewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
      executablePath: await chromium.executablePath(),
      headless: chromium.headless ?? true,
    });
    prog.fase = 'launch'; prog.launch = ms();

    const page = await browser.newPage();
    const url = String(base).replace(/\/+$/, '') + '/api/reporte-impresion?token=' + encodeURIComponent(token);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    prog.fase = 'goto'; prog.goto = ms();

    await page.waitForFunction('window.__ready===true', { timeout: 40000 });
    prog.fase = 'ready'; prog.ready = ms();
    const err = await page.evaluate(() => window.__error || null);
    if (err) throw new Error('reporte-pdf: la página falló al render: ' + err);
    // PDF nativo de Chromium: una página 16:9 por diapositiva (rápido; html2canvas no cabe en 60s).
    await page.emulateMediaType('print');
    const out = await page.pdf({ width: '1280px', height: '720px', printBackground: true, pageRanges: '' });
    prog.fase = 'pdf'; prog.pdf = ms();
    const buf = Buffer.from(out);
    if (!buf.length) throw new Error('reporte-pdf: PDF vacío.');
    return buf;
  })();

  const limite = new Promise((_, rej) => setTimeout(() => {
    rej(Object.assign(new Error('reporte-pdf: tiempo agotado (' + deadlineMs + ' ms) en fase ' + prog.fase + ' · ' + JSON.stringify(prog)), { prog }));
  }, deadlineMs));
  try {
    return await Promise.race([tarea, limite]);
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

module.exports = { generarPdf };
