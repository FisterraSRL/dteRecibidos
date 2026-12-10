import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import configTools from './config.cjs';
import { RequestError } from './gdexpress.mjs';

const timeoutSeconds = 8 * 60 * 60;
const cookieName = '__Host-dte-admin';
const contentPolicy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; form-action 'self'; base-uri 'none'";
const commonHeaders = {
  'Cache-Control': 'private, no-store',
  'Content-Security-Policy': `${contentPolicy}; frame-ancestors 'none'`,
  'Referrer-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'X-Robots-Tag': 'noindex, nofollow',
};

export function reply(body, status, type, extra = {}) {
  return new Response(body, { status, headers: { ...commonHeaders, 'Content-Type': type, ...extra } });
}

export function replyDocuments(html) {
  const response = reply(html, 200, 'text/html; charset=utf-8', {
    'Content-Security-Policy': `${contentPolicy}; frame-src blob:; frame-ancestors https://go.finneg.com`,
  });
  response.headers.delete('X-Frame-Options');
  return response;
}

export function json(body, status = 200) {
  return reply(JSON.stringify(body), status, 'application/json; charset=utf-8');
}

export function fail(error) {
  if (error instanceof RequestError) return json({ error: error.message }, error.status);
  return json({ error: 'No se pudo completar la solicitud. Vuelve a intentar.' }, 500);
}

export async function readJsonBody(request, limit = 12000) {
  if (request.headers.get('Content-Type')?.split(';')[0] !== 'application/json') {
    throw new RequestError(415, 'Envía la solicitud en formato JSON desde el portal.');
  }
  if (Number(request.headers.get('Content-Length')) > limit) throw new RequestError(413, 'La solicitud es demasiado larga.');
  const text = await request.text();
  if (text.length > limit) throw new RequestError(413, 'La solicitud es demasiado larga.');
  try {
    const data = JSON.parse(text);
    if (!data || Array.isArray(data) || typeof data !== 'object') throw new Error();
    return data;
  } catch {
    throw new RequestError(400, 'La solicitud enviada no es válida.');
  }
}

export function readAccess() {
  const accessCode = process.env.APP_ACCESS_CODE?.trim();
  if (!accessCode || accessCode.length < 12) {
    throw new RequestError(503, 'El acceso a Configuración todavía no está habilitado.');
  }
  const signingKey = createHmac('sha256', readAuthKey()).update('dte-recibidos/admin/v1\0').update(accessCode).digest();
  return { accessCode, signingKey };
}

function readAuthKey() {
  const authKey = process.env.GDEXPRESS_AUTH_KEY?.trim();
  if (!authKey) throw new RequestError(503, 'La conexión a GDExpress todavía no está configurada.');
  return authKey;
}

export function readConfig() {
  const authKey = readAuthKey();
  try {
    const parsed = configTools.parseConfig({
      baseUrl: process.env.GDEXPRESS_BASE_URL,
      companies: JSON.parse(process.env.GDEXPRESS_COMPANIES),
    });
    const signingKey = createHmac('sha256', authKey).update('dte-recibidos/documents/v1').digest();
    return { ...parsed, authKey, signingKey };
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
  if (typeof token !== 'string' || token.length > 512 || !/^[\w-]+\.[\w-]+$/.test(token)) return null;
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

export function configurationCookie(config, signedIn) {
  const value = signedIn ? seal(true, 'session', config) : '';
  const age = signedIn ? timeoutSeconds : 0;
  return `${cookieName}=${value}; Path=/; Max-Age=${age}; HttpOnly; Secure; SameSite=Lax`;
}

export function redirectConfiguration(config, options) {
  const headers = { Location: options.failed ? '/configuracion?error=1' : '/configuracion' };
  if (options.signedIn || options.signedOut) {
    headers['Set-Cookie'] = configurationCookie(config, options.signedIn);
  }
  return reply(null, 303, 'text/plain', headers);
}

export function protectConfiguration(request) {
  if (!isSameSite(request)) throw new RequestError(403, 'Abre el buscador desde su dirección habitual.');
  if (!hasSession(request, readAccess())) throw new RequestError(401, 'Inicia sesión en Configuración para continuar.');
  return readConfig();
}

export function loginPage(failed) {
  const message = failed ? '<p role="alert" class="error">La contraseña no coincide. Intenta de nuevo.</p>' : '';
  const html = `<!doctype html><html lang="es"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1"><title>Configuración · DTE recibidos</title>
  <style>
    *{box-sizing:border-box} body{font:1rem/1.45 "Segoe UI",system-ui,sans-serif;color:#202c3b;background:#fff;margin:0}
    header{border-bottom:2px solid #be5149}
    header div,main{padding-inline:clamp(.65rem,1.2vw,1.5rem)}
    header div{min-height:3.05rem;display:flex;align-items:center;gap:.55rem;font-weight:650}
    header div::before{content:"";width:.75rem;height:1rem;border:1.5px solid #006a9e;border-radius:.15rem;background:repeating-linear-gradient(to bottom,#006a9e 0 1px,transparent 1px 3px) center / .36rem .43rem no-repeat}
    nav{display:flex;gap:.65rem;border-bottom:1px solid #dce1e6}
    nav a{color:#526172;text-decoration:none;padding:.52rem .45rem;border-bottom:2px solid transparent;font-size:.875rem}
    nav a:hover{color:#006a9e;background:#eaf4fb}
    nav a[aria-current]{color:#006a9e;border-bottom-color:#006a9e;font-weight:700}
    h1{font-size:1.25rem;line-height:1.3;font-weight:650;margin:0;padding-block:1rem .85rem}
    form{max-width:27rem;margin-top:.85rem;padding:.9rem;border:1px solid #dce1e6;border-top:2px solid #55a8cc}
    label{display:block;color:#526172;font-size:.8125rem;font-weight:600;margin-bottom:.35rem}
    input,button{font:inherit;font-size:.875rem;border-radius:.25rem;padding:.4rem .6rem}
    input{color:inherit;background:#f6f7f8;border:1px solid #aab6c2}button{cursor:pointer;border:1px solid transparent;background:#006a9e;color:white;font-weight:600}
    .password-field{display:flex;align-items:stretch;gap:.4rem;flex-wrap:wrap}.password-field input{flex:1;min-width:8rem}
    .visibility-toggle{color:#006a9e;background:#fff;border-color:#aab6c2}
    .visibility-toggle:hover{background:#eaf4fb}.submit{margin-top:.75rem}.submit:hover{background:#005480}
    :focus-visible{outline:3px solid #3379e7;outline-offset:2px}
    .error{color:#882d23;font-size:.875rem;margin:.65rem 0 0}
  </style></head><body><header><div>GDExpress</div></header>
  <main><h1>Configuración</h1>
  <nav aria-label="Secciones"><a href="/">Documentos</a><a href="/configuracion" aria-current="page">Configuración</a></nav>
  <form action="/configuracion" method="post">
    <label for="password">Contraseña de acceso</label>
    <div class="password-field">
      <input id="password" name="password" type="password" maxlength="256" autocomplete="current-password" required>
      <button id="password-visibility" class="visibility-toggle" type="button" aria-controls="password" hidden>Mostrar contraseña</button>
    </div>
    ${message}<button class="submit" type="submit">Ingresar a Configuración</button>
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
