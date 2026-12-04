import { recoverDetail, recoverPdf, RequestError, validDocument } from '../lib/gdexpress.mjs';
import { fail, json, protect, reply, unseal } from '../lib/web.mjs';

export async function GET(request) {
  try {
    const config = protect(request);
    const query = new URL(request.url).searchParams;
    const doc = unseal(query.get('id'), 'document', config);
    if (!validDocument(doc) || !config.companies.has(doc.receptor)) {
      throw new RequestError(404, 'El documento no está disponible. Vuelve a buscar el período.');
    }
    if (query.get('formato') === 'detalle') return json(await recoverDetail(config, doc));
    if (query.get('formato') !== 'pdf') throw new RequestError(400, 'Selecciona un formato válido.');
    const pdf = await recoverPdf(config, doc);
    const name = `DTE_${doc.rutEmisor}_${doc.tipo}_${doc.folio}.pdf`;
    return reply(pdf, 200, 'application/pdf', { 'Content-Disposition': `attachment; filename="${name}"` });
  } catch (error) {
    return fail(error);
  }
}
