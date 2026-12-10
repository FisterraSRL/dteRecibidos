import { documentLines, recoverDetail, recoverPdf, RequestError, validDocument } from '../lib/gdexpress.mjs';
import { fail, json, isSameSite, readConfig, reply, seal, unseal } from '../lib/web.mjs';
import { configForRut, mergeCompanies, readRegistry } from '../lib/company-registry.mjs';
import { itemFingerprint, loadItemSuggestions } from '../lib/products.mjs';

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
      const lines = documentLines(detail.items).map(item => ({ ...item, itemFingerprint: itemFingerprint(item) }));
      const finnegans = registry.entries.find(entry => entry.rut === doc.receptor)?.finnegans;
      let suggestions = [];
      if (finnegans) {
        try {
          suggestions = await loadItemSuggestions(doc, finnegans.clientId, lines);
        } catch (error) {
          if (!(error instanceof RequestError)) throw error;
        }
      }
      const suggestionsByLine = new Map(suggestions.map(({ lineKey, code, name }) => [lineKey, { code, name }]));
      const items = lines.map(({ itemFingerprint, ...item }) => ({
        ...item,
        suggestion: suggestionsByLine.get(item.lineKey),
        productToken: seal({ ...doc, lineKey: item.lineKey, itemFingerprint }, 'product-line', config),
      }));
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
