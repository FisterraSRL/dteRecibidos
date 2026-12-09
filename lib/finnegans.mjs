import { RequestError } from './gdexpress.mjs';

const base = 'https://api.finneg.com/api';

async function read(route, options, action) {
  try {
    const response = await fetch(`${base}/${route}`, {
      ...options, redirect: 'error', signal: AbortSignal.timeout(18000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      const message = response.status === 401 || response.status === 403
        ? 'Finnegans rechazó las credenciales o el permiso para consultar empresaSucursal.'
        : `Finnegans no pudo ${action} (HTTP ${response.status}).`;
      throw new RequestError(502, message);
    }
    const text = (await response.text()).trim();
    try { return JSON.parse(text); } catch { return text; }
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError(502, `No se pudo conectar con Finnegans para ${action}.`);
  }
}

export async function listBranches({ clientId, clientSecret }) {
  const result = await read('oauth/token', {
    method: 'POST',
    headers: { Authorization: `Basic ${clientSecret}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId }),
  }, 'obtener el token');
  const token = typeof result === 'string' ? result : result?.access_token;
  if (typeof token !== 'string' || token.length < 10 || /[\r\n]/.test(token)) {
    throw new RequestError(502, 'Finnegans no devolvió un token válido.');
  }
  const list = await read('empresaSucursal/list', {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  }, 'leer las empresas y sucursales');
  if (!Array.isArray(list)) throw new RequestError(502, 'Finnegans devolvió un catálogo de sucursales con un formato inesperado.');
  const branches = new Map();
  for (const row of list) {
    const code = String(row?.codigo ?? row?.Codigo ?? '').trim();
    const name = String(row?.nombre ?? row?.Nombre ?? row?.descripcion ?? row?.Descripcion ?? '').trim();
    if (code && code.length <= 100) branches.set(code, { code, name: name || code });
  }
  if (!branches.size) throw new RequestError(422, 'Finnegans no devolvió empresas o sucursales para estas credenciales.');
  return [...branches.values()].sort((a, b) => a.name.localeCompare(b.name, 'es'));
}
