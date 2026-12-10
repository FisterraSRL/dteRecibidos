import { randomUUID } from 'node:crypto';
import { database, requireRegistry } from './company-registry.mjs';
import { RequestError } from './gdexpress.mjs';

async function withSubmissions(operation) {
  requireRegistry();
  try {
    try {
      return await operation(database());
    } catch (error) {
      if (error.code !== '42P01') throw error;
    }
    const sql = database();
    await sql.transaction([
      sql`SELECT pg_advisory_xact_lock(8601094725706103::bigint)`,
      sql`CREATE TABLE IF NOT EXISTS public.dte_invoice_submissions (
        external_id text PRIMARY KEY, state text NOT NULL, attempt uuid NOT NULL, account text NOT NULL,
        payload jsonb NOT NULL, response jsonb, updated_at timestamptz NOT NULL DEFAULT now()
      )`,
    ], { isolationLevel: 'ReadCommitted' });
    return await operation(database());
  } catch {
    throw new RequestError(503, 'No se pudo consultar el registro de envíos.');
  }
}

export function invoiceStatuses(ids) {
  return withSubmissions(sql => sql`SELECT external_id AS id, state, account, response, updated_at AS "updatedAt"
    FROM public.dte_invoice_submissions WHERE external_id IN (SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`);
}

export function invoiceSubmission(id) {
  return withSubmissions(async sql => {
    const [row] = await sql`SELECT state, attempt, account, payload, response, updated_at AS "updatedAt"
      FROM public.dte_invoice_submissions WHERE external_id = ${id}`;
    return row ?? null;
  });
}

export function reserveInvoice(id, account, payload) {
  return withSubmissions(async sql => {
    const [row] = await sql`INSERT INTO public.dte_invoice_submissions AS submission (external_id, state, attempt, account, payload)
      VALUES (${id}, 'sending', ${randomUUID()}, ${account}, ${JSON.stringify(payload)}::jsonb)
      ON CONFLICT (external_id) DO UPDATE SET state = 'sending', attempt = EXCLUDED.attempt,
        account = EXCLUDED.account, payload = EXCLUDED.payload, response = NULL, updated_at = now()
      WHERE submission.state IN ('pending', 'error') RETURNING attempt`;
    return row?.attempt ?? null;
  });
}

export function recordInvoiceError(id, account, payload, response) {
  return withSubmissions(async sql => {
    const [row] = await sql`INSERT INTO public.dte_invoice_submissions AS submission (external_id, state, attempt, account, payload, response)
      VALUES (${id}, 'error', ${randomUUID()}, ${account}, ${JSON.stringify(payload)}::jsonb, ${JSON.stringify(response)}::jsonb)
      ON CONFLICT (external_id) DO UPDATE SET state = 'error', attempt = EXCLUDED.attempt, account = EXCLUDED.account,
        payload = EXCLUDED.payload, response = EXCLUDED.response, updated_at = now()
      WHERE submission.state IN ('pending', 'error')
      RETURNING state, account, payload, response, updated_at AS "updatedAt"`;
    return row ?? null;
  });
}

export function finishInvoice(id, attempt, state, response) {
  return withSubmissions(async sql => {
    const [row] = await sql`UPDATE public.dte_invoice_submissions
      SET state = ${state}, response = ${JSON.stringify(response)}::jsonb, updated_at = now()
      WHERE external_id = ${id} AND attempt = ${attempt} AND state IN ('sending', 'unknown')
      RETURNING state, account, payload, response, updated_at AS "updatedAt"`;
    return row ?? null;
  });
}

export function reactivateInvoice(id, attempt, account, response) {
  return withSubmissions(async sql => {
    const [row] = await sql`UPDATE public.dte_invoice_submissions
      SET state = 'pending', response = ${JSON.stringify(response)}::jsonb, updated_at = now()
      WHERE external_id = ${id} AND attempt = ${attempt} AND account = ${account} AND state = 'sent'
      RETURNING state, account, response, updated_at AS "updatedAt"`;
    return row ?? null;
  });
}
