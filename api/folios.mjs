import { findReceived, RequestError } from '../lib/gdexpress.mjs';
import { fail, json, isSameSite, readConfig, seal } from '../lib/web.mjs';
import { configForRut, mergeCompanies, readRegistry } from '../lib/company-registry.mjs';

export async function GET(request) {
  try {
    if (!isSameSite(request)) throw new RequestError(403, 'Abre el buscador desde su dirección habitual.');
    const config = readConfig();
    const registry = await readRegistry();
    mergeCompanies(config, registry);
    const query = new URL(request.url).searchParams;
    const receptor = query.get('rut') ?? config.companies.keys().next().value;
    if (!config.companies.has(receptor)) throw new RequestError(400, 'Selecciona uno de los RUT disponibles.');
    const data = await findReceived(configForRut(config, registry, receptor), receptor, query.get('desde'), query.get('hasta'));
    return json({
      total: data.total,
      documentos: data.documentos.map(doc => {
        const token = seal({ receptor, rutEmisor: doc.rutEmisor, tipo: doc.tipo, folio: doc.folio }, 'document', config);
        return { ...doc, pdf: `/api/documento?formato=pdf&id=${token}`, detalle: `/api/documento?formato=detalle&id=${token}` };
      }),
    });
  } catch (error) {
    return fail(error);
  }
}
