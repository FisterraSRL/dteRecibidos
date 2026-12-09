import { readFile } from 'node:fs/promises';
import configTools from '../lib/config.cjs';
import { mergeCompanies, readRegistry } from '../lib/company-registry.mjs';
import { documentViewerHeaders, fail, readConfig, reply } from '../lib/web.mjs';

export async function GET() {
  try {
    const config = mergeCompanies(readConfig(), await readRegistry());
    const template = await readFile(new URL('../index.html', import.meta.url), 'utf8');
    const html = configTools.renderPortal(template, config.companies).replace(
      '<!-- Navegación web -->',
      '<nav class="tabs" aria-label="Secciones"><a href="/" aria-current="page">Documentos</a><a href="/configuracion">Configuración</a></nav>',
    );
    return reply(html, 200, 'text/html; charset=utf-8', documentViewerHeaders);
  } catch (error) {
    return fail(error);
  }
}
