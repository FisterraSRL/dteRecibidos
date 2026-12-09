import { readFile } from 'node:fs/promises';
import { codeMatches, fail, hasSession, isSameSite, loginPage, readAccess, redirectConfiguration, reply } from '../lib/web.mjs';

export async function GET(request) {
  try {
    if (!hasSession(request, readAccess())) return loginPage(new URL(request.url).searchParams.has('error'));
    const html = await readFile(new URL('../lib/config-page.html', import.meta.url), 'utf8');
    return reply(html, 200, 'text/html; charset=utf-8');
  } catch (error) {
    return fail(error);
  }
}

export async function POST(request) {
  if (!isSameSite(request)) return reply('Solicitud fuera del sitio.', 403, 'text/plain; charset=utf-8');
  try {
    if (request.headers.get('Content-Type')?.split(';')[0] !== 'application/x-www-form-urlencoded') {
      return reply('Usa el formulario de Configuración.', 415, 'text/plain; charset=utf-8');
    }
    if (Number(request.headers.get('Content-Length')) > 4096) {
      return reply('Solicitud demasiado grande.', 413, 'text/plain; charset=utf-8');
    }
    const body = await request.text();
    if (body.length > 4096) return reply('Solicitud demasiado grande.', 413, 'text/plain; charset=utf-8');
    const config = readAccess();
    const form = new URLSearchParams(body);
    if (form.has('salir')) return redirectConfiguration(config, { signedOut: true });
    return codeMatches(form.get('password'), config)
      ? redirectConfiguration(config, { signedIn: true })
      : redirectConfiguration(config, { failed: true });
  } catch (error) {
    return fail(error);
  }
}
