import { createHash, createHmac } from 'node:crypto';
import { database, requireRegistry } from './company-registry.mjs';
import { getFinnegansToken, listProducts } from './finnegans.mjs';
import { documentLines, RequestError } from './gdexpress.mjs';

export function catalogScope(clientId) {
  return createHmac('sha256', Buffer.from(process.env.DTE_CONFIG_KEY, 'hex')).update('finnegans/products/v1\0').update(clientId).digest('hex');
}

const genericItemWords = new Set(['para', 'por', 'del', 'con', 'una', 'los', 'las', 'segun', 'item', 'producto', 'productos', 'servicio', 'servicios', 'concepto', 'conceptos', 'cargo', 'cargos']);
const normalize = value => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

export function itemFingerprint(item) {
  for (const text of [item.nombre, item.descripcion]) {
    const words = normalize(text ?? '').match(/[\p{L}\p{N}]+/gu) ?? [];
    if (words.some(word => !genericItemWords.has(word))) {
      return createHash('sha256').update(words.join(' ')).digest('base64url');
    }
  }
  return null;
}

async function withProducts(operation) {
  requireRegistry();
  try {
    try {
      return await operation(database());
    } catch (error) {
      if (!['42P01', '42703'].includes(error.code)) throw error;
    }
    const sql = database();
    await sql.transaction([
      sql`SELECT pg_advisory_xact_lock(8601094725706102::bigint)`,
      sql`CREATE TABLE IF NOT EXISTS public.dte_products (
        rut text NOT NULL, catalog text NOT NULL, code text NOT NULL,
        name text NOT NULL, description text NOT NULL, active boolean NOT NULL,
        PRIMARY KEY (rut, catalog, code)
      )`,
      sql`CREATE TABLE IF NOT EXISTS public.dte_item_products (
        rut text NOT NULL, catalog text NOT NULL, issuer text NOT NULL, document_type text NOT NULL,
        folio text NOT NULL, line_key text NOT NULL, code text NOT NULL,
        PRIMARY KEY (rut, catalog, issuer, document_type, folio, line_key),
        FOREIGN KEY (rut, catalog, code) REFERENCES public.dte_products (rut, catalog, code)
      )`,
      sql`ALTER TABLE public.dte_item_products
        ADD COLUMN IF NOT EXISTS item_fingerprint text,
        ADD COLUMN IF NOT EXISTS selected_at timestamptz`,
      sql`CREATE INDEX IF NOT EXISTS dte_item_products_fingerprint
        ON public.dte_item_products (rut, catalog, item_fingerprint)
        WHERE item_fingerprint IS NOT NULL`,
      sql`CREATE TABLE IF NOT EXISTS public.dte_product_syncs (
        rut text PRIMARY KEY, available_at timestamptz NOT NULL
      )`,
      sql`ALTER TABLE public.dte_product_syncs ADD COLUMN IF NOT EXISTS result jsonb`,
    ], { isolationLevel: 'ReadCommitted' });
    return await operation(database());
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError(503, 'No se pudo acceder al catálogo de productos. Intenta nuevamente.');
  }
}

export async function syncPublicProducts(rut, connection) {
  const catalog = catalogScope(connection.clientId);
  const attempt = await withProducts(async sql => {
    const [reserved] = await sql`INSERT INTO public.dte_product_syncs AS sync (rut, available_at, result)
      VALUES (${rut}, now() + interval '90 seconds', ${JSON.stringify({ catalog })}::jsonb)
      ON CONFLICT (rut) DO UPDATE SET available_at = EXCLUDED.available_at, result = EXCLUDED.result
      WHERE sync.available_at <= now() OR sync.result->>'catalog' IS DISTINCT FROM ${catalog}
      RETURNING available_at::text AS reservation`;
    if (reserved) return reserved;
    const [existing] = await sql`SELECT result FROM public.dte_product_syncs WHERE rut = ${rut} AND result->>'catalog' = ${catalog}`;
    return existing?.result ?? {};
  });
  if (!attempt.reservation) {
    if (attempt.counts) return { ...attempt.counts, recent: true };
    if (attempt.error) throw new RequestError(attempt.error.status, attempt.error.message);
    return { pending: true };
  }

  function saveResult(result, interval) {
    return withProducts(sql => sql`UPDATE public.dte_product_syncs
      SET result = ${JSON.stringify({ catalog, ...result })}::jsonb, available_at = now() + ${interval}::interval
      WHERE rut = ${rut} AND available_at = ${attempt.reservation}::timestamptz`);
  }

  let counts;
  try {
    const token = await getFinnegansToken(connection);
    counts = await syncProducts(rut, connection.clientId, token);
  } catch (error) {
    const details = error instanceof RequestError
      ? { status: error.status, message: error.message }
      : { status: 503, message: 'No se pudo sincronizar el catálogo. Intenta nuevamente.' };
    await saveResult({ error: details }, '20 seconds').catch(() => {});
    throw error;
  }
  await saveResult({ counts }, '1 minute').catch(() => {});
  return counts;
}

export async function syncProducts(rut, clientId, token) {
  requireRegistry();
  const catalog = catalogScope(clientId);
  const { products, invalid, duplicates } = await listProducts(token);
  return withProducts(async sql => {
    const [, [counts]] = await sql.transaction([
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${rut + ':' + catalog}, 0))`,
      sql`WITH incoming AS (
        SELECT * FROM jsonb_to_recordset(${JSON.stringify(products)}::jsonb)
          AS product(code text, name text, description text, active boolean)
      ), existing AS MATERIALIZED (
        SELECT p.code FROM public.dte_products p JOIN incoming i ON i.code = p.code
        WHERE p.rut = ${rut} AND p.catalog = ${catalog}
      ), changed AS (
        INSERT INTO public.dte_products AS p (rut, catalog, code, name, description, active)
        SELECT ${rut}, ${catalog}, code, name, description, active FROM incoming
        ON CONFLICT (rut, catalog, code) DO UPDATE SET
          (name, description, active) = (EXCLUDED.name, EXCLUDED.description, EXCLUDED.active)
        WHERE (p.name, p.description, p.active) IS DISTINCT FROM (EXCLUDED.name, EXCLUDED.description, EXCLUDED.active)
        RETURNING code
      )
      SELECT count(*) FILTER (WHERE existing.code IS NULL)::int AS added,
        count(*) FILTER (WHERE existing.code IS NOT NULL)::int AS updated
      FROM changed LEFT JOIN existing USING (code)`,
    ], { isolationLevel: 'ReadCommitted' });
    return { ...counts, unchanged: products.length - counts.added - counts.updated, invalid, duplicates };
  });
}

function itemSuggestionsQuery(sql, doc, catalog, keys) {
  return sql`SELECT incoming.line_key AS "lineKey", previous.code, previous.name
    FROM jsonb_to_recordset(${JSON.stringify(keys)}::jsonb) AS incoming(line_key text, fingerprint text)
    CROSS JOIN LATERAL (
      SELECT a.code, p.name
      FROM public.dte_item_products a JOIN public.dte_products p USING (rut, catalog, code)
      WHERE a.rut = ${doc.receptor} AND a.catalog = ${catalog} AND p.active
        AND a.item_fingerprint = incoming.fingerprint
        AND (a.issuer, a.document_type, a.folio) <> (${doc.rutEmisor}, ${doc.tipo}, ${doc.folio})
      ORDER BY (a.issuer = ${doc.rutEmisor}) DESC, a.selected_at DESC NULLS LAST, a.code
      LIMIT 1
    ) previous`;
}

function itemSuggestionKeys(lines) {
  return lines.filter(line => line.itemFingerprint).map(({ lineKey, itemFingerprint }) => ({
    line_key: lineKey, fingerprint: itemFingerprint,
  }));
}

export async function searchProducts(rut, clientId, query, hint = '', line = null) {
  const catalog = catalogScope(clientId);
  const words = normalize(query).trim().split(/\s+/).filter(Boolean);
  const hints = [...new Set(normalize(hint).match(/[a-z0-9]{3,}/g) ?? [])]
    .filter(word => !genericItemWords.has(word) && /[a-z]/.test(word)).slice(0, 18);
  return withProducts(async sql => {
    const [suggestion] = line?.itemFingerprint ? await itemSuggestionsQuery(sql, line, catalog, [
      { line_key: line.lineKey, fingerprint: line.itemFingerprint },
    ]) : [];
    const rows = await sql`WITH available AS (
      SELECT code, name, description,
        translate(lower(code || ' ' || name || ' ' || description), 'áéíóúüñ', 'aeiouun') AS terms,
        translate(lower(name), 'áéíóúüñ', 'aeiouun') AS title
      FROM public.dte_products WHERE rut = ${rut} AND catalog = ${catalog} AND active
    ), ranked AS (
      SELECT code, name, description, (
        SELECT coalesce(sum(CASE WHEN word = ANY(regexp_split_to_array(title, '[^a-z0-9]+')) THEN 3 ELSE 1 END), 0)::int
        FROM jsonb_array_elements_text(${JSON.stringify(hints)}::jsonb) AS h(word)
        WHERE word = ANY(regexp_split_to_array(terms, '[^a-z0-9]+'))
      ) AS score
      FROM available
      WHERE NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements_text(${JSON.stringify(words)}::jsonb) AS q(word)
        WHERE strpos(terms, word) = 0
      )
    ) SELECT code, name, description, score, code IS NOT DISTINCT FROM ${suggestion?.code ?? null} AS "previouslySelected"
      FROM ranked
      ORDER BY (lower(code) = lower(${query})) DESC, "previouslySelected" DESC, score DESC, name, code LIMIT 31`;
    return { products: rows.slice(0, 30), more: rows.length > 30 };
  });
}

export async function listItemProducts(doc, clientId) {
  return withProducts(sql => sql`SELECT a.line_key AS "lineKey", p.code, p.name, p.active
    FROM public.dte_item_products a JOIN public.dte_products p USING (rut, catalog, code)
    WHERE a.rut = ${doc.receptor} AND a.catalog = ${catalogScope(clientId)}
      AND a.issuer = ${doc.rutEmisor} AND a.document_type = ${doc.tipo} AND a.folio = ${doc.folio}`);
}

export async function loadItemSuggestions(doc, clientId, lines) {
  const keys = itemSuggestionKeys(lines);
  if (!keys.length) return [];
  const catalog = catalogScope(clientId);
  return withProducts(async sql => {
    const [, suggestions] = await sql.transaction([
      sql`UPDATE public.dte_item_products a SET item_fingerprint = incoming.fingerprint
        FROM jsonb_to_recordset(${JSON.stringify(keys)}::jsonb) AS incoming(line_key text, fingerprint text)
        WHERE a.rut = ${doc.receptor} AND a.catalog = ${catalog}
          AND a.issuer = ${doc.rutEmisor} AND a.document_type = ${doc.tipo} AND a.folio = ${doc.folio}
          AND a.line_key = incoming.line_key AND a.item_fingerprint IS NULL`,
      itemSuggestionsQuery(sql, doc, catalog, keys),
    ], { isolationLevel: 'ReadCommitted' });
    return suggestions;
  });
}

export async function resolveItemProducts(doc, clientId, items, associations) {
  const assigned = new Set(associations.map(({ lineKey }) => lineKey));
  const unassigned = documentLines(items).filter(line => !assigned.has(line.lineKey))
    .map(line => ({ lineKey: line.lineKey, itemFingerprint: itemFingerprint(line) }));
  const keys = itemSuggestionKeys(unassigned);
  if (!keys.length) return associations;
  const suggestions = await withProducts(sql => itemSuggestionsQuery(sql, doc, catalogScope(clientId), keys));
  return [...associations, ...suggestions.map(({ lineKey, code }) => ({ lineKey, code, active: true }))];
}

export async function associateItem(doc, clientId, code) {
  return withProducts(async sql => {
    const catalog = catalogScope(clientId);
    if (code === null) {
      await sql`DELETE FROM public.dte_item_products WHERE rut = ${doc.receptor} AND catalog = ${catalog}
        AND issuer = ${doc.rutEmisor} AND document_type = ${doc.tipo} AND folio = ${doc.folio} AND line_key = ${doc.lineKey}`;
      return null;
    }
    const [product] = await sql`WITH selected AS (
        SELECT code, name, active FROM public.dte_products
        WHERE rut = ${doc.receptor} AND catalog = ${catalog} AND code = ${code} AND active
      ), saved AS (
        INSERT INTO public.dte_item_products (rut, catalog, issuer, document_type, folio, line_key, code, item_fingerprint, selected_at)
        SELECT ${doc.receptor}, ${catalog}, ${doc.rutEmisor}, ${doc.tipo}, ${doc.folio}, ${doc.lineKey}, code, ${doc.itemFingerprint ?? null}, now() FROM selected
        ON CONFLICT (rut, catalog, issuer, document_type, folio, line_key) DO UPDATE
        SET code = EXCLUDED.code, item_fingerprint = coalesce(EXCLUDED.item_fingerprint, dte_item_products.item_fingerprint), selected_at = EXCLUDED.selected_at
        RETURNING code
      ) SELECT code, name, active FROM selected JOIN saved USING (code)`;
    if (!product) throw new RequestError(404, 'El producto ya no está disponible para esta empresa.');
    return product;
  });
}
