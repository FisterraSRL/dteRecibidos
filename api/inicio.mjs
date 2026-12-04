import { readFile } from 'node:fs/promises';
import configTools from '../lib/config.cjs';
import { codeMatches, fail, hasSession, isSameSite, loginPage, readAccess, readConfig, redirectHome, reply } from '../lib/web.mjs';

export async function GET(request) {
  try {
    if (!hasSession(request, readAccess())) return loginPage(new URL(request.url).searchParams.has('error'));
    const config = readConfig();
    const template = await readFile(new URL('../index.html', import.meta.url), 'utf8');
    const html = configTools.renderPortal(template, config.companies).replace(
      '<!-- Salida web -->',
      '<form class="logout" action="/api/inicio" method="post"><button name="salir" value="1">Cerrar sesión</button></form>',
    );
    return reply(html, 200, 'text/html; charset=utf-8');
  } catch (error) {
    return fail(error);
  }
}

export async function POST(request) {
  if (!isSameSite(request)) return reply('Solicitud fuera del sitio.', 403, 'text/plain; charset=utf-8');
  try {
    const config = readAccess();
    const length = Number(request.headers.get('Content-Length'));
    if (length > 4096) return reply('Solicitud demasiado grande.', 413, 'text/plain; charset=utf-8');
    const form = await request.formData();
    if (form.has('salir')) return redirectHome(config, { signedOut: true });
    return codeMatches(form.get('password'), config)
      ? redirectHome(config, { signedIn: true })
      : redirectHome(config, { failed: true });
  } catch (error) {
    return fail(error);
  }
}
