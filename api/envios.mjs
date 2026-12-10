import { configForRut, readRegistry } from '../lib/company-registry.mjs';
import { createPurchaseInvoice, getFinnegansToken, verifyPurchaseInvoice } from '../lib/finnegans.mjs';
import { recoverDetail, RequestError, validDocument } from '../lib/gdexpress.mjs';
import { finishInvoice, invoiceStatuses, invoiceSubmission, recordInvoiceError, reserveInvoice } from '../lib/invoice-submissions.mjs';
import { catalogScope, listItemProducts } from '../lib/products.mjs';
import { buildPurchaseInvoice, invoiceIdentity } from '../lib/purchase-invoice.mjs';
import { fail, isSameSite, json, readConfig, readJsonBody, unseal } from '../lib/web.mjs';

function readDocument(token, config) {
  const doc = unseal(token, 'document', config);
  if (!validDocument(doc)) throw new RequestError(404, 'El folio ya no está disponible. Vuelve a buscar el período.');
  return doc;
}

function view(row, id, account = row?.account) {
  if (!row) return { state: 'pending', id };
  const { state, payload, response, updatedAt } = row;
  const stale = state === 'sending' && Date.now() - new Date(updatedAt).valueOf() > 90000;
  return { id, state: stale ? 'unknown' : state, ...(row.account === account && { payload, response }), updatedAt };
}

export async function POST(request) {
  try {
    if (!isSameSite(request)) throw new RequestError(403, 'Abre el buscador desde su dirección habitual.');
    const config = readConfig();
    const input = await readJsonBody(request, 100000);
    if (input.action === 'statuses') {
      if (!Array.isArray(input.documents) || input.documents.length > 200) throw new RequestError(400, 'Selección de folios inválida.');
      const documents = input.documents.map(token => readDocument(token, config));
      if (!documents.length) return json({ statuses: [] });
      const registry = await readRegistry();
      const configured = new Set(registry.entries.filter(company => company.finnegans).map(company => company.rut));
      const ids = documents.filter(doc => configured.has(doc.receptor)).map(invoiceIdentity);
      if (!ids.length) return json({ statuses: [] });
      return json({ statuses: (await invoiceStatuses(ids)).map(row => view(row, row.id)) });
    }
    if (!['read', 'preview', 'submit', 'verify'].includes(input.action)) throw new RequestError(400, 'Acción de envío inválida.');
    const doc = readDocument(input.document, config);
    const id = invoiceIdentity(doc);
    const registry = await readRegistry();
    const company = registry.entries.find(row => row.rut === doc.receptor);
    if (!company?.finnegans) throw new RequestError(409, 'Guarda la conexión de esta empresa en Configuración.');
    const account = catalogScope(company.finnegans.clientId);
    const record = await invoiceSubmission(id);
    const current = view(record, id, account);
    if (input.action === 'read') return json(current);
    if (input.action === 'verify') {
      if (current.state !== 'unknown') return json(current);
      if (record.account !== account) throw new RequestError(409, 'Verifica el folio con la cuenta de Finnegans que se usó para enviarlo.');
      const token = await getFinnegansToken(company.finnegans);
      const response = await verifyPurchaseInvoice(token, id);
      const finished = await finishInvoice(id, record.attempt, 'sent', response);
      return json(view(finished ?? await invoiceSubmission(id), id, account));
    }
    if (input.action === 'submit' && record && record.state !== 'error') return json(current);
    let payload = null;
    let token;
    try {
      const [detail, associations] = await Promise.all([
        recoverDetail(configForRut(config, registry, doc.receptor), doc),
        listItemProducts(doc, company.finnegans.clientId),
      ]);
      payload = buildPurchaseInvoice(doc, detail, company, associations);
      if (input.action === 'preview') return json({ id, state: current.state, payload });
      token = await getFinnegansToken(company.finnegans);
    } catch (error) {
      if (input.action !== 'submit' || !(error instanceof RequestError)) throw error;
      const response = { error: error.message, status: error.status };
      const failed = await recordInvoiceError(id, account, payload, response);
      return json(view(failed ?? await invoiceSubmission(id), id, account));
    }
    const attempt = await reserveInvoice(id, account, payload);
    if (!attempt) return json(view(await invoiceSubmission(id), id, account));
    const outcome = await createPurchaseInvoice(token, payload);
    const finished = await finishInvoice(id, attempt, outcome.state, outcome.response);
    return json(view(finished ?? await invoiceSubmission(id), id, account));
  } catch (error) {
    return fail(error);
  }
}
