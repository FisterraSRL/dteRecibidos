import { RequestError } from './gdexpress.mjs';

const base = 'https://api.finneg.com/api';
const invoiceNotFound = Symbol('invoiceNotFound');

async function read(route, options, action, allowMissingInvoice = false) {
  try {
    const response = await fetch(`${base}/${route}`, {
      ...options, redirect: 'error', signal: AbortSignal.timeout(18000),
    });
    if (!response.ok) {
      if (allowMissingInvoice && response.status === 404) {
        const result = await response.json().catch(() => null);
        if (Number(result?.status) === 404 && /^not found\s*(?::|$)/i.test(String(result?.error ?? '').trim())) return invoiceNotFound;
      } else {
        await response.body?.cancel();
      }
      const message = response.status === 401 || response.status === 403
        ? `Finnegans rechazó las credenciales o el permiso para ${action}.`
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

export async function getFinnegansToken({ clientId, clientSecret }) {
  const result = await read('oauth/token', {
    method: 'POST',
    headers: { Authorization: `Basic ${clientSecret}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId }),
  }, 'obtener el token');
  const token = typeof result === 'string' ? result : result?.access_token;
  if (typeof token !== 'string' || token.length < 10 || /[\r\n]/.test(token)) {
    throw new RequestError(502, 'Finnegans no devolvió un token válido.');
  }
  return token;
}

function list(route, token, action) {
  return read(route, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  }, action);
}

export async function createPurchaseInvoice(token, payload) {
  try {
    const response = await fetch(`${base}/facturaCompra`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(22000),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
    });
    const result = await response.json().catch(() => ({}));
    const message = value => typeof value === 'string' ? value.replaceAll(token, '[oculto]').slice(0, 1000) : undefined;
    const id = typeof result?.id === 'string' || Number.isSafeInteger(result?.id) ? message(String(result.id))?.slice(0, 200) : undefined;
    const reported = Number(result?.status);
    const failure = result?.error || (Number.isInteger(reported) && reported >= 400);
    const summary = {
      httpStatus: response.status, status: Number.isInteger(reported) ? reported : undefined,
      id, message: message(result?.message), error: message(result?.error),
    };
    if (response.ok && id && !failure) return { state: 'sent', response: summary };
    const duplicate = /ya existe|duplicad|already exists/i.test(summary.error ?? summary.message ?? '');
    const rejected = !duplicate && ((response.status >= 400 && response.status < 500 && ![408, 409].includes(response.status)) ||
      (response.ok && reported >= 400 && reported < 500 && ![408, 409].includes(reported)));
    return { state: rejected ? 'error' : 'unknown', response: {
      ...summary, error: summary.error || summary.message || (rejected
        ? 'Finnegans rechazó el comprobante.'
        : 'Finnegans no confirmó si creó el comprobante. Verifica el envío antes de cualquier reintento.'),
    } };
  } catch {
    return { state: 'unknown', response: { error: 'Se interrumpió la comunicación. Verifica el envío antes de cualquier reintento.' } };
  }
}

export async function verifyPurchaseInvoice(token, externalId) {
  const result = await read(`facturaCompra/${encodeURIComponent(externalId)}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  }, 'verificar la factura de compra', true);
  if (result === invoiceNotFound) return { found: false };
  if (result?.IdentificacionExterna !== externalId) {
    throw new RequestError(409, 'Finnegans aún no confirma este folio. Comprueba la identificación externa en el ERP.');
  }
  return { found: true, externalId, message: 'Finnegans confirmó la factura por su identificación externa.' };
}

export async function listBranches(token) {
  const rows = await list('empresaSucursal/list', token, 'leer las empresas y sucursales');
  if (!Array.isArray(rows)) throw new RequestError(502, 'Finnegans devolvió un catálogo de sucursales con un formato inesperado.');
  const branches = new Map();
  for (const row of rows) {
    const code = String(row?.codigo ?? row?.Codigo ?? '').trim();
    const name = String(row?.nombre ?? row?.Nombre ?? row?.descripcion ?? row?.Descripcion ?? '').trim();
    if (code && code.length <= 100) branches.set(code, { code, name: name || code });
  }
  if (!branches.size) throw new RequestError(422, 'Finnegans no devolvió empresas o sucursales para estas credenciales.');
  return [...branches.values()].sort((a, b) => a.name.localeCompare(b.name, 'es'));
}

export async function listPurchaseOptions(token) {
  const sources = [
    ['workflowCode', 'Workflow', 'workflows'],
    ['paymentCode', 'CondicionPago', 'condiciones de pago'],
    ['documentTypeCode', 'TransaccionSubtipo', 'tipos de documento'],
  ];
  const catalogs = await Promise.all(sources.map(async ([field, entity, label]) => {
    try {
      const rows = await list(`${entity}/list`, token, `consultar ${label}`);
      if (!Array.isArray(rows)) throw new RequestError(502, `Finnegans devolvió un formato inesperado al consultar ${label}.`);
      const options = new Map();
      for (const row of rows) {
        const active = String(row?.activo ?? row?.Activo ?? true).toLowerCase();
        if (active === 'false' || active === '0' || active === 'no') continue;
        const code = String(row?.codigo ?? row?.Codigo ?? '').trim();
        if (!code || code.length > 200 || /[\u0000-\u001f\u007f]/.test(code)) continue;
        const name = String(row?.nombre ?? row?.Nombre ?? row?.descripcion ?? row?.Descripcion ?? '').trim();
        options.set(code, { code, name });
      }
      return [field, { options: [...options.values()].sort((a, b) => a.name.localeCompare(b.name, 'es') || a.code.localeCompare(b.code, 'es')) }];
    } catch (error) {
      if (!(error instanceof RequestError)) throw error;
      return [field, { options: [], message: error.message }];
    }
  }));
  return Object.fromEntries(catalogs);
}

export async function listProducts(token) {
  // El catálogo puede no registrar auditoría y rechazar updatedSince.
  const rows = await list('producto/list', token, 'leer los productos');
  if (!Array.isArray(rows)) throw new RequestError(502, 'Finnegans devolvió un catálogo de productos con un formato inesperado.');
  const products = new Map();
  let invalid = 0;
  let duplicates = 0;
  for (const row of rows) {
    // El LIST estándar expone el código que facturaCompra consume como ProductoCodigo.
    const rawCode = row?.codigo ?? row?.Codigo;
    const code = typeof rawCode === 'string' ? rawCode.trim() : '';
    const rawActive = row?.activo ?? row?.Activo ?? true;
    if (!code || code.length > 200 || /[\u0000-\u001f\u007f]/.test(code) || typeof rawActive !== 'boolean') {
      invalid++;
      continue;
    }
    const name = String(row.nombre ?? row.Nombre ?? '').trim() || code;
    const description = String(row.descripcion ?? row.Descripcion ?? '').trim();
    if (products.has(code)) duplicates++;
    products.set(code, { code, name, description, active: rawActive });
  }
  if (invalid && !products.size) throw new RequestError(502, 'El catálogo de Finnegans no contiene códigos de producto válidos.');
  return { products: [...products.values()], invalid, duplicates };
}
