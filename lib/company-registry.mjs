import { get, put, BlobPreconditionFailedError } from '@vercel/blob';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { RequestError } from './gdexpress.mjs';

const pathname = 'internal/dte-company-registry.v1.json';
const aad = Buffer.from(pathname);
const key = () => /^[0-9a-f]{64}$/i.test(process.env.DTE_CONFIG_KEY ?? '')
  ? Buffer.from(process.env.DTE_CONFIG_KEY, 'hex') : null;

export function registryAvailable() {
  return Boolean(key() && (process.env.BLOB_READ_WRITE_TOKEN ||
    (process.env.BLOB_STORE_ID && process.env.VERCEL_OIDC_TOKEN)));
}

export function requireRegistry() {
  if (!registryAvailable()) throw new RequestError(503, 'El almacenamiento privado de Configuración todavía no está conectado.');
}

function encrypt(companies) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  cipher.setAAD(aad);
  const data = Buffer.concat([cipher.update(JSON.stringify(companies), 'utf8'), cipher.final()]);
  return JSON.stringify({ iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') });
}

function decrypt({ iv, tag, data }) {
  const decipher = createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64'));
  decipher.setAAD(aad);
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  const entries = JSON.parse(Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8'));
  if (!Array.isArray(entries)) throw new Error('Registro inválido');
  return entries;
}

export async function readRegistry() {
  if (!registryAvailable()) return { entries: [], etag: null };
  try {
    const result = await get(pathname, { access: 'private', useCache: false, abortSignal: AbortSignal.timeout(8000) });
    if (!result) return { entries: [], etag: null };
    if (result.statusCode !== 200 || !result.blob.etag) throw new Error('Respuesta inválida');
    return { entries: decrypt(await new Response(result.stream).json()), etag: result.blob.etag };
  } catch {
    throw new RequestError(503, 'No se pudo leer la configuración privada. Intenta nuevamente.');
  }
}

export async function saveRegistry(registry, company) {
  const next = [...registry.entries.filter(entry => entry.rut !== company.rut), company];
  try {
    await put(pathname, encrypt(next), {
      access: 'private', contentType: 'application/json', addRandomSuffix: false,
      allowOverwrite: Boolean(registry.etag), ...(registry.etag && { ifMatch: registry.etag }),
      abortSignal: AbortSignal.timeout(8000),
    });
  } catch (error) {
    if (error instanceof BlobPreconditionFailedError || (!registry.etag && /already exists/i.test(error.message))) {
      throw new RequestError(409, 'Otra sesión guardó cambios. Recarga la configuración y vuelve a intentar.');
    }
    throw new RequestError(503, 'No se pudo guardar la configuración privada. Intenta nuevamente.');
  }
}

export function mergeCompanies(config, registry) {
  for (const { rut, name } of registry.entries) config.companies.set(rut, name);
  return config;
}

export function configForRut(config, registry, rut) {
  const company = registry.entries.find(entry => entry.rut === rut);
  return company ? { ...config, authKey: company.gdAuthKey } : config;
}
