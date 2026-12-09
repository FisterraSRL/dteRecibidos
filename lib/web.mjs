import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import configTools from './config.cjs';
import { RequestError } from './gdexpress.mjs';

const timeoutSeconds = 8 * 60 * 60;
const cookieName = '__Host-dte-session';
const commonHeaders = {
  'Cache-Control': 'private, no-store',
  'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; form-action 'self'; base-uri 'none'",
  'Referrer-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'X-Robots-Tag': 'noindex, nofollow',
};

export function reply(body, status, type, extra = {}) {
  return new Response(body, { status, headers: { ...commonHeaders, 'Content-Type': type, ...extra } });
}

export function json(body, status = 200) {
  return reply(JSON.stringify(body), status, 'application/json; charset=utf-8');
}

export function fail(error) {
  if (error instanceof RequestError) return json({ error: error.message }, error.status);
  return json({ error: 'No se pudo completar la solicitud. Vuelve a intentar.' }, 500);
}

export function readAccess() {
  const accessCode = process.env.APP_ACCESS_CODE?.trim();
  const authKey = process.env.GDEXPRESS_AUTH_KEY?.trim();
  if (!accessCode || accessCode.length < 12 || !authKey) {
    throw new RequestError(503, 'El buscador todavía no tiene configurado su acceso de producción.');
  }
  const signingKey = createHmac('sha256', authKey).update('dte-recibidos/web-session/v1\0').update(accessCode).digest();
  return { accessCode, signingKey, authKey };
}

export function readConfig() {
  const access = readAccess();
  try {
    const parsed = configTools.parseConfig({
      baseUrl: process.env.GDEXPRESS_BASE_URL,
      companies: JSON.parse(process.env.GDEXPRESS_COMPANIES),
    });
    return { ...parsed, ...access };
  } catch {
    throw new RequestError(503, 'El buscador todavía no tiene configuradas las empresas y la URL de producción.');
  }
}

export function isSameSite(request) {
  const fetchSite = request.headers.get('Sec-Fetch-Site');
  if (fetchSite === 'cross-site') return false;
  if (fetchSite === 'same-origin') return true;
  const origin = request.headers.get('Origin');
  return !origin || origin === new URL(request.url).origin;
}

function hash(value) {
  return createHash('sha256').update(value).digest();
}

export function codeMatches(provided, config) {
  return typeof provided === 'string' && provided.length <= 256 &&
    timingSafeEqual(hash(provided), hash(config.accessCode));
}

function sign(payload, scope, config) {
  return createHmac('sha256', config.signingKey).update(`${scope}:${payload}`).digest('base64url');
}

export function seal(value, scope, config) {
  const payload = Buffer.from(JSON.stringify({ value, expires: Date.now() + timeoutSeconds * 1000 })).toString('base64url');
  return `${payload}.${sign(payload, scope, config)}`;
}

export function unseal(token, scope, config) {
  if (!token || token.length > 512 || !/^[\w-]+\.[\w-]+$/.test(token)) return null;
  const [payload, signature] = token.split('.');
  if (!timingSafeEqual(hash(signature), hash(sign(payload, scope, config)))) return null;
  try {
    const result = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return result.expires > Date.now() ? result.value : null;
  } catch {
    return null;
  }
}

export function hasSession(request, config) {
  const entry = request.headers.get('Cookie')?.split(';').map(item => item.trim())
    .find(item => item.startsWith(`${cookieName}=`));
  return unseal(entry?.slice(cookieName.length + 1), 'session', config) === true;
}

export function redirectHome(config, options = {}) {
  const headers = { Location: options.failed ? '/?error=1' : '/' };
  if (options.signedIn || options.signedOut) {
    const value = options.signedIn ? seal(true, 'session', config) : '';
    const age = options.signedIn ? timeoutSeconds : 0;
    headers['Set-Cookie'] = `${cookieName}=${value}; Path=/; Max-Age=${age}; HttpOnly; Secure; SameSite=Lax`;
  }
  return reply(null, 303, 'text/plain', headers);
}

export function protect(request) {
  if (!isSameSite(request)) throw new RequestError(403, 'Abre el buscador desde su dirección habitual.');
  if (!hasSession(request, readAccess())) throw new RequestError(401, 'La sesión expiró. Vuelve a abrir el buscador e inicia sesión.');
  return readConfig();
}

export function loginPage(failed) {
  const message = failed ? '<p role="alert" class="error">La contraseña no coincide. Intenta de nuevo.</p>' : '';
  const html = `<!doctype html><html lang="es"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1"><title>Acceso · DTE recibidos</title>
  <style>
    *{box-sizing:border-box} body{font:1rem/1.5 "Segoe UI",system-ui,sans-serif;color:#182847;background:#f3f6fb;margin:0}
    header{background:#192a50;color:white;border-bottom:3px solid #468eff}
    header div{width:min(calc(100% - 2rem),74rem);min-height:3.5rem;margin:auto;display:flex;align-items:center;gap:.7rem;font-weight:650}
    header div::before{content:"";width:1.1rem;height:1.1rem;border:2px solid #8fc6ff;border-radius:.2rem;box-shadow:inset 0 0 0 2px #192a50;background:#8fc6ff}
    h1{font-size:2rem;line-height:1.15;margin:0 0 1rem;letter-spacing:-.035em}
    main{max-width:29rem;margin:clamp(2.5rem,9vw,6rem) auto;padding:1.5rem;border:1px solid #dce4f0;border-radius:.55rem;background:white;box-shadow:0 2px 8px #192a5009}
    label{display:block;font-size:.9rem;font-weight:650;margin-bottom:.35rem}
    input,button{width:100%;font:inherit;border-radius:.35rem;padding:.65rem .75rem}
    input{color:inherit;border:1px solid #afbed4}button{cursor:pointer;border:0;background:#2254c7;color:white;font-weight:650}
    .password-field{display:flex;align-items:stretch;gap:.5rem}.password-field input{min-width:0}
    .visibility-toggle{width:auto;flex-shrink:0;color:#2254c7;background:#edf3ff;border:1px solid #afbed4;font-size:.875rem}
    .visibility-toggle:hover{background:#dfebff}.submit{margin-top:.9rem}.submit:hover{background:#183d9b}
    :focus-visible{outline:3px solid #3379e7;outline-offset:2px}
    .error{color:#882d23;font-size:.9rem} @media(max-width:32rem){main{margin-inline:1rem}}
  </style></head><body><header><div>GDExpress</div></header><main><h1>DTE recibidos</h1>
  <form action="/api/inicio" method="post">
    <label for="password">Contraseña de acceso</label>
    <div class="password-field">
      <input id="password" name="password" type="password" maxlength="256" autocomplete="current-password" required>
      <button id="password-visibility" class="visibility-toggle" type="button" aria-controls="password" hidden>Mostrar contraseña</button>
    </div>
    ${message}<button class="submit" type="submit">Ingresar al buscador</button>
  </form></main>
  <script>
    const password = document.getElementById('password');
    const visibility = document.getElementById('password-visibility');
    visibility.hidden = false;
    visibility.addEventListener('click', () => {
      const show = password.type === 'password';
      password.type = show ? 'text' : 'password';
      visibility.textContent = show ? 'Ocultar contraseña' : 'Mostrar contraseña';
    });
  </script></body></html>`;
  return reply(html, 200, 'text/html; charset=utf-8');
}
