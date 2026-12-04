import { findReceived, RequestError } from '../lib/gdexpress.mjs';
import { fail, json, protect, seal } from '../lib/web.mjs';

export async function GET(request) {
  try {
    const config = protect(request);
    const query = new URL(request.url).searchParams;
    const receptor = query.get('rut') ?? config.companies.keys().next().value;
    if (!config.companies.has(receptor)) throw new RequestError(400, 'Selecciona uno de los RUT disponibles.');
    const data = await findReceived(config, receptor, query.get('desde'), query.get('hasta'));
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
