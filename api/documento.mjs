import { recoverDetail, recoverPdf, RequestError, validDocument } from '../lib/gdexpress.mjs';
import { fail, json, isSameSite, readConfig, reply, seal, unseal } from '../lib/web.mjs';
import { configForRut, mergeCompanies, readRegistry } from '../lib/company-registry.mjs';

export async function GET(request) {
  try {
    if (!isSameSite(request)) throw new RequestError(403, 'Abre el buscador desde su dirección habitual.');
    const config = readConfig();
    const registry = await readRegistry();
    mergeCompanies(config, registry);
    const query = new URL(request.url).searchParams;
    const doc = unseal(query.get('id'), 'document', config);
    if (!validDocument(doc) || !config.companies.has(doc.receptor)) {
      throw new RequestError(404, 'El documento no está disponible. Vuelve a buscar el período.');
    }
    const connection = configForRut(config, registry, doc.receptor);
    if (query.get('formato') === 'detalle') {
      const detail = await recoverDetail(connection, doc);
      const occurrences = new Map();
      for (const item of detail.items) occurrences.set(item.linea, (occurrences.get(item.linea) ?? 0) + 1);
      const items = detail.items.map((item, index) => {
        const lineKey = /^[1-9][0-9]{0,8}$/.test(item.linea) && occurrences.get(item.linea) === 1
          ? `line:${item.linea}` : `position:${index + 1}`;
        return { ...item, lineKey, productToken: seal({ ...doc, lineKey }, 'product-line', config) };
      });
      return json({ ...detail, items });
    }
    if (query.get('formato') !== 'pdf') throw new RequestError(400, 'Selecciona un formato válido.');
    const pdf = await recoverPdf(connection, doc);
    const name = `DTE_${doc.rutEmisor}_${doc.tipo}_${doc.folio}.pdf`;
    return reply(pdf, 200, 'application/pdf', { 'Content-Disposition': `attachment; filename="${name}"` });
  } catch (error) {
    return fail(error);
  }
}
