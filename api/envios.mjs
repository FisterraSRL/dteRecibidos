import { configForRut, readRegistry } from '../lib/company-registry.mjs';
import { createPurchaseInvoice, getFinnegansToken, verifyPurchaseInvoice } from '../lib/finnegans.mjs';
import { recoverDetail, RequestError, validDocument } from '../lib/gdexpress.mjs';
import { finishInvoice, invoiceStatuses, invoiceSubmission, reserveInvoice } from '../lib/invoice-submissions.mjs';
import { catalogScope, listItemProducts } from '../lib/products.mjs';
import { buildPurchaseInvoice, invoiceDigest, invoiceIdentity } from '../lib/purchase-invoice.mjs';
import { fail, json, protectConfiguration, readJsonBody, unseal } from '../lib/web.mjs';

function readDocument(token, config) {
  const doc = unseal(token, 'document', config);
  if (!validDocument(doc)) throw new RequestError(404, 'El folio ya no está disponible. Vuelve a buscar el período.');
  return doc;
}

function view(row, id) {
  if (!row) return { state: 'pending', id };
  const { state, payload, response, updatedAt } = row;
  const stale = state === 'sending' && Date.now() - new Date(updatedAt).valueOf() > 90000;
  return { id, state: stale ? 'unknown' : state, payload, response, updatedAt };
}

export async function POST(request) {
  try {
    const config = protectConfiguration(request);
    const input = await readJsonBody(request, 100000);
    if (input.action === 'statuses') {
      if (!Array.isArray(input.documents) || input.documents.length > 200) throw new RequestError(400, 'Selección de folios inválida.');
      const ids = input.documents.map(token => invoiceIdentity(readDocument(token, config)));
      return json({ statuses: (await invoiceStatuses(ids)).map(row => view(row, row.id)) });
    }
    if (!['read', 'preview', 'send', 'verify'].includes(input.action)) throw new RequestError(400, 'Acción de envío inválida.');
    const doc = readDocument(input.document, config);
    const id = invoiceIdentity(doc);
    const record = await invoiceSubmission(id);
    if (input.action === 'read') return json(view(record, id));

    const registry = await readRegistry();
    const company = registry.entries.find(row => row.rut === doc.receptor);
    if (!company?.finnegans) throw new RequestError(409, 'Guarda la conexión de esta empresa en Configuración.');
    const account = catalogScope(company.finnegans.clientId);
    const current = view(record, id);
    if (input.action === 'verify') {
      if (current.state !== 'unknown') return json(current);
      if (record.account !== account) throw new RequestError(409, 'Verifica el folio con la cuenta de Finnegans que se usó para enviarlo.');
      const token = await getFinnegansToken(company.finnegans);
      const response = await verifyPurchaseInvoice(token, id);
      const finished = await finishInvoice(id, record.attempt, 'sent', response);
      return json(view(finished ?? await invoiceSubmission(id), id));
    }
    if (record && record.state !== 'error') return json(current);
    if (!input.fields || typeof input.fields !== 'object' || Array.isArray(input.fields)) {
      throw new RequestError(422, 'Completa los datos de la factura de compra.');
    }
    const [detail, associations] = await Promise.all([
      recoverDetail(configForRut(config, registry, doc.receptor), doc),
      listItemProducts(doc, company.finnegans.clientId),
    ]);
    const payload = buildPurchaseInvoice(doc, detail, company, associations, input.fields);
    const digest = invoiceDigest(payload, account);
    if (input.action === 'preview') return json({ ...current, payload, digest });
    if (input.digest !== digest) throw new RequestError(409, 'La factura cambió después de la revisión. Vuelve a preparar el JSON.');
    const token = await getFinnegansToken(company.finnegans);
    const attempt = await reserveInvoice(id, account, payload);
    if (!attempt) return json(view(await invoiceSubmission(id), id));
    const outcome = await createPurchaseInvoice(token, payload);
    const finished = await finishInvoice(id, attempt, outcome.state, outcome.response);
    return json(view(finished ?? await invoiceSubmission(id), id));
  } catch (error) {
    return fail(error);
  }
}
