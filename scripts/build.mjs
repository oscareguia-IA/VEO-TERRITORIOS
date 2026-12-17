// Build de producción: copia public/ → dist/ y minifica JS y CSS (sin source maps).
// Los scripts son clásicos (no módulos) y comparten globales, así que esbuild no renombra
// identificadores de nivel superior al transformar archivo por archivo.
import { cp, rm, readdir, readFile, writeFile, stat } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { transform } from 'esbuild';

const SRC = 'public', OUT = 'dist';
await rm(OUT, { recursive: true, force: true });
await cp(SRC, OUT, { recursive: true });

async function* walk(dir) {
  for (const name of await readdir(dir)) {
    const p = join(dir, name);
    if ((await stat(p)).isDirectory()) yield* walk(p); else yield p;
  }
}

let before = 0, after = 0;
for await (const file of walk(OUT)) {
  const ext = extname(file);
  if (ext !== '.js' && ext !== '.css') continue;
  if (file.includes('/vendor/')) continue; // librerías de terceros: ya minificadas, se conserva su aviso de licencia
  const code = await readFile(file, 'utf8');
  if (!code.trim()) continue;
  const out = await transform(code, { loader: ext.slice(1), minify: true, sourcemap: false, target: ext === '.js' ? 'es2020' : 'chrome90', legalComments: 'none' });
  await writeFile(file, out.code);
  before += code.length; after += out.code.length;
}
// Reproductor de cámaras Hikvision (EZUIKit): biblioteca + decodificador WASM/workers servidos desde nuestro dominio.
// Se copian después de minificar para no tocar los archivos del fabricante.
{
  const ez = join('node_modules', 'ezuikit-js');
  await cp(join(ez, 'ezuikit.js'), join(OUT, 'assets', 'vendor', 'ezuikit.js'));
  await cp(join(ez, 'ezuikit_static'), join(OUT, 'ezuikit_static'), { recursive: true });
  console.log('EZUIKit copiado a dist/assets/vendor y dist/ezuikit_static');
}
// pdf.js (lectura del texto del PDF del recorrido de mercado, en el navegador). Build «legacy»: navegadores más viejos.
{
  const pj = join('node_modules', 'pdfjs-dist', 'legacy', 'build');
  // Se sirven como .js (MIME de JavaScript garantizado en Vercel) aunque son módulos ES.
  for (const f of ['pdf.min', 'pdf.worker.min']) await cp(join(pj, f + '.mjs'), join(OUT, 'assets', 'vendor', 'pdfjs', f + '.js'));
  await cp(join('node_modules', 'pdfjs-dist', 'standard_fonts'), join(OUT, 'assets', 'vendor', 'pdfjs', 'standard_fonts'), { recursive: true }); // fuentes base para dibujar las páginas
  console.log('pdf.js copiado a dist/assets/vendor/pdfjs');
}
console.log(`Minificado: ${(before / 1024).toFixed(0)} KB → ${(after / 1024).toFixed(0)} KB`);
