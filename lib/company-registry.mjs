import { neon } from '@neondatabase/serverless';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { RequestError } from './gdexpress.mjs';

const key = () => /^[0-9a-f]{64}$/i.test(process.env.DTE_CONFIG_KEY ?? '')
  ? Buffer.from(process.env.DTE_CONFIG_KEY, 'hex') : null;
const databaseUrl = () => process.env.DTE_DATABASE_DATABASE_URL?.trim();

export function registryAvailable() {
  return Boolean(key() && databaseUrl());
}

export function requireRegistry() {
  if (!registryAvailable()) throw new RequestError(503, 'El almacenamiento privado de Configuración todavía no está conectado.');
}

export function database() {
  return neon(databaseUrl(), { fetchOptions: { signal: AbortSignal.timeout(8000) } });
}

function companyContext(rut) {
  return Buffer.from(`dte-recibidos/company/v1:${rut}`);
}

function encrypt(company) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  cipher.setAAD(companyContext(company.rut));
  const data = Buffer.concat([cipher.update(JSON.stringify(company), 'utf8'), cipher.final()]);
  return JSON.stringify({ iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') });
}

function decrypt(rut, { iv, tag, data }) {
  const decipher = createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64'));
  decipher.setAAD(companyContext(rut));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  const company = JSON.parse(Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8'));
  if (company?.rut !== rut) throw new Error('Registro inválido');
  return company;
}

async function readRows() {
  let sql = database();
  const select = () => sql`SELECT rut, revision, encrypted FROM public.dte_companies ORDER BY rut`;
  try {
    return await select();
  } catch (error) {
    if (error.code !== '42P01') throw error;
  }
  sql = database();
  // Serialize table creation across Vercel instances on the first request.
  await sql.transaction([
    sql`SELECT pg_advisory_xact_lock(8601094725706101::bigint)`,
    sql`CREATE TABLE IF NOT EXISTS public.dte_companies (
      rut text PRIMARY KEY,
      revision uuid NOT NULL,
      encrypted jsonb NOT NULL
    )`,
  ], { isolationLevel: 'ReadCommitted' });
  sql = database();
  return await select();
}

export async function readRegistry() {
  if (!registryAvailable()) return { entries: [], revisions: new Map() };
  try {
    const rows = await readRows();
    return {
      entries: rows.map(({ rut, encrypted }) => decrypt(rut, encrypted)),
      revisions: new Map(rows.map(({ rut, revision }) => [rut, revision])),
    };
  } catch {
    throw new RequestError(503, 'No se pudo leer la configuración privada. Intenta nuevamente.');
  }
}

export async function saveRegistry(registry, company) {
  requireRegistry();
  const { rut } = company;
  const previousRevision = registry.revisions.get(rut);
  let updated;
  try {
    const sql = database();
    const revision = randomUUID();
    const encrypted = encrypt(company);
    updated = previousRevision
      ? await sql`UPDATE public.dte_companies SET revision = ${revision}, encrypted = ${encrypted}::jsonb
          WHERE rut = ${rut} AND revision = ${previousRevision} RETURNING rut`
      : await sql`INSERT INTO public.dte_companies (rut, revision, encrypted) VALUES (${rut}, ${revision}, ${encrypted}::jsonb)
          ON CONFLICT (rut) DO NOTHING RETURNING rut`;
  } catch {
    throw new RequestError(503, 'No se pudo guardar la configuración privada. Intenta nuevamente.');
  }
  if (!updated.length) {
    throw new RequestError(409, 'Otra sesión guardó cambios. Recarga la configuración y vuelve a intentar.');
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
