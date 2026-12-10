import { configForRut, readRegistry } from '../lib/company-registry.mjs';
import { createPurchaseInvoice, getFinnegansToken, verifyPurchaseInvoice } from '../lib/finnegans.mjs';
import { recoverDetail, RequestError, validDocument } from '../lib/gdexpress.mjs';
import { finishInvoice, invoiceStatuses, invoiceSubmission, reactivateInvoice, recordInvoiceError, reserveInvoice } from '../lib/invoice-submissions.mjs';
import { catalogScope, listItemProducts } from '../lib/products.mjs';
import { buildPurchaseInvoice, invoiceIdentity } from '../lib/purchase-invoice.mjs';
import { fail, isSameSite, json, readConfig, readJsonBody, unseal } from '../lib/web.mjs';

const verificationDelay = 90000;

function readDocument(token, config) {
  const doc = unseal(token, 'document', config);
  if (!validDocument(doc)) throw new RequestError(404, 'El folio ya no está disponible. Vuelve a buscar el período.');
  return doc;
}

function view(row, id, account = row?.account, includeAttempt = false) {
  if (!row) return { state: 'pending', id };
  const { state, payload, response, updatedAt } = row;
  const stale = state === 'sending' && Date.now() - new Date(updatedAt).valueOf() > verificationDelay;
  return {
    id, state: stale ? 'unknown' : state, updatedAt,
    ...(row.account === account && { response, ...((state === 'sent' || includeAttempt) && { payload }) }),
  };
}

export async function GET(request) {
  try {
    if (!isSameSite(request)) throw new RequestError(403, 'Abre el buscador desde su dirección habitual.');
    const config = readConfig();
    const doc = readDocument(new URL(request.url).searchParams.get('documento'), config);
    const registry = await readRegistry();
    const company = registry.entries.find(row => row.rut === doc.receptor);
    if (!company && !config.companies.has(doc.receptor)) {
      throw new RequestError(404, 'El folio ya no está disponible. Vuelve a buscar el período.');
    }
    let reason = 'La empresa no tiene una conexión de Finnegans configurada.';
    const connection = company?.finnegans;
    if (connection) {
      try {
        const record = await invoiceSubmission(invoiceIdentity(doc));
        if (record?.state === 'sent' && record.account === catalogScope(connection.clientId) && record.payload) {
          return json({ source: 'sent', payload: record.payload });
        }
      } catch (error) {
        if (!(error instanceof RequestError)) throw error;
      }
    }
    const detail = await recoverDetail(configForRut(config, registry, doc.receptor), doc);
    if (connection) {
      try {
        const associations = await listItemProducts(doc, connection.clientId);
        return json({ source: 'purchase', payload: buildPurchaseInvoice(doc, detail, company, associations) });
      } catch (error) {
        if (!(error instanceof RequestError)) throw error;
        reason = error.message;
      }
    }
    return json({ source: 'dte', reason, payload: { ...doc, ...detail } });
  } catch (error) {
    return fail(error);
  }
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
    if (!['read', 'submit', 'verify', 'reactivate'].includes(input.action)) throw new RequestError(400, 'Acción de envío inválida.');
    const doc = readDocument(input.document, config);
    const id = invoiceIdentity(doc);
    const registry = await readRegistry();
    const company = registry.entries.find(row => row.rut === doc.receptor);
    if (!company?.finnegans) throw new RequestError(409, 'Guarda la conexión de esta empresa en Configuración.');
    const account = catalogScope(company.finnegans.clientId);
    const record = await invoiceSubmission(id);
    const current = view(record, id, account);
    if (input.action === 'read') return json(current);
    if (input.action === 'reactivate') {
      if (current.state !== 'sent') return json(current);
      if (input.confirmedAbsent !== true) throw new RequestError(400, 'Confirma que revisaste el folio en Finnegans antes de reactivarlo.');
      if (record.account !== account) throw new RequestError(409, 'Usa la cuenta de Finnegans con la que se envió el folio para reactivarlo.');
      const token = await getFinnegansToken(company.finnegans);
      const { found } = await verifyPurchaseInvoice(token, id);
      if (found) throw new RequestError(409, 'La factura sigue registrada en Finnegans. El folio permanece enviado.');
      const reactivated = await reactivateInvoice(id, record.attempt, account, {
        message: 'Finnegans no encontró la factura. Ya puedes seleccionar el folio y volver a enviarlo.',
      });
      return json(view(reactivated ?? await invoiceSubmission(id), id, account));
    }
    if (input.action === 'verify') {
      if (current.state !== 'unknown') return json(current);
      if (record.account !== account) throw new RequestError(409, 'Verifica el folio con la cuenta de Finnegans que se usó para enviarlo.');
      const token = await getFinnegansToken(company.finnegans);
      const { found, ...response } = await verifyPurchaseInvoice(token, id);
      if (!found && Date.now() - new Date(record.updatedAt).valueOf() <= verificationDelay) {
        throw new RequestError(409, 'Finnegans aún no encuentra la factura. Vuelve a verificar en un momento.');
      }
      const finished = await finishInvoice(id, record.attempt, found ? 'sent' : 'error', found ? response : {
        httpStatus: 404,
        message: 'Finnegans no encontró la factura por su identificación externa. El folio quedó habilitado para un nuevo envío.',
      });
      return json(view(finished ?? await invoiceSubmission(id), id, account));
    }
    if (current.state !== 'pending' && current.state !== 'error') return json(current);
    let payload = null;
    let token;
    try {
      const [detail, associations] = await Promise.all([
        recoverDetail(configForRut(config, registry, doc.receptor), doc),
        listItemProducts(doc, company.finnegans.clientId),
      ]);
      payload = buildPurchaseInvoice(doc, detail, company, associations);
      token = await getFinnegansToken(company.finnegans);
    } catch (error) {
      if (!(error instanceof RequestError)) throw error;
      const response = { error: error.message, status: error.status };
      const failed = await recordInvoiceError(id, account, payload, response);
      return json(view(failed ?? await invoiceSubmission(id), id, account, Boolean(failed)));
    }
    const attempt = await reserveInvoice(id, account, payload);
    if (!attempt) return json(view(await invoiceSubmission(id), id, account));
    const outcome = await createPurchaseInvoice(token, payload);
    const finished = await finishInvoice(id, attempt, outcome.state, outcome.response);
    return json(view(finished ?? await invoiceSubmission(id), id, account, Boolean(finished)));
  } catch (error) {
    return fail(error);
  }
}
