import { readFile } from 'node:fs/promises';
import { codeMatches, configurationCookie, fail, hasSession, isSameSite, json, loginPage, readAccess, redirectConfiguration, reply } from '../lib/web.mjs';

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
    const signedIn = codeMatches(form.get('password'), config);
    if (request.headers.get('Accept') === 'application/json') {
      return signedIn
        ? reply('{"authenticated":true}', 200, 'application/json; charset=utf-8', { 'Set-Cookie': configurationCookie(config, true) })
        : json({ error: 'La contraseña no coincide. Intenta de nuevo.' }, 401);
    }
    return signedIn
      ? redirectConfiguration(config, { signedIn: true })
      : redirectConfiguration(config, { failed: true });
  } catch (error) {
    return fail(error);
  }
}
