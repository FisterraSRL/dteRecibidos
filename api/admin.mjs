import { readFile } from 'node:fs/promises';
import { fail, hasSession, readAccess, redirectHome, reply } from '../lib/web.mjs';

export async function GET(request) {
  try {
    if (!hasSession(request, readAccess())) return redirectHome();
    const html = await readFile(new URL('../lib/config-page.html', import.meta.url), 'utf8');
    return reply(html, 200, 'text/html; charset=utf-8');
  } catch (error) {
    return fail(error);
  }
}
