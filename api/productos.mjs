import { mergeCompanies, readRegistry } from '../lib/company-registry.mjs';
import { getFinnegansToken } from '../lib/finnegans.mjs';
import { RequestError, validDocument } from '../lib/gdexpress.mjs';
import { associateItem, catalogScope, listItemProducts, searchProducts, syncProducts } from '../lib/products.mjs';
import { fail, json, protectConfiguration, readJsonBody, unseal } from '../lib/web.mjs';

function verifiedDocument(token, scope, config) {
  const doc = unseal(token, scope, config);
  if (!validDocument(doc)) throw new RequestError(404, 'El documento ya no está disponible. Vuelve a buscar el período.');
  return doc;
}

async function companyConnection(config, rut) {
  const registry = await readRegistry();
  mergeCompanies(config, registry);
  if (!config.companies.has(rut)) throw new RequestError(400, 'Selecciona uno de los RUT disponibles.');
  return registry.entries.find(company => company.rut === rut)?.finnegans;
}

export async function GET(request) {
  try {
    const config = protectConfiguration(request);
    const query = new URL(request.url).searchParams;
    const doc = query.has('documento') ? verifiedDocument(query.get('documento'), 'document', config) : null;
    const rut = doc?.receptor ?? query.get('rut');
    const connection = await companyConnection(config, rut);
    if (!connection) return json({ configured: false });
    if (doc) return json({
      configured: true,
      catalog: catalogScope(connection.clientId),
      associations: await listItemProducts(doc, connection.clientId),
    });
    if (!query.has('q')) return json({ configured: true });
    const search = query.get('q').trim();
    const hint = (query.get('sugerir') ?? '').slice(0, 600);
    if (search.length > 150) throw new RequestError(400, 'La búsqueda es demasiado larga.');
    return json({ configured: true, ...await searchProducts(rut, connection.clientId, search, hint) });
  } catch (error) {
    return fail(error);
  }
}

export async function POST(request) {
  try {
    const config = protectConfiguration(request);
    const input = await readJsonBody(request, 4096);
    if (!['sync', 'associate'].includes(input.action)) throw new RequestError(400, 'Acción de productos inválida.');
    const doc = input.action === 'associate' ? verifiedDocument(input.lineToken, 'product-line', config) : null;
    const rut = doc?.receptor ?? input.rut;
    const connection = await companyConnection(config, rut);
    if (!connection) throw new RequestError(409, 'Guarda las credenciales de Finnegans de esta empresa en Configuración.');
    if (!doc) {
      const token = await getFinnegansToken(connection);
      return json(await syncProducts(rut, connection.clientId, token));
    }
    if (input.catalog !== catalogScope(connection.clientId)) {
      throw new RequestError(409, 'Cambió el catálogo de la empresa. Vuelve a buscar el documento.');
    }
    if (input.code !== null && (typeof input.code !== 'string' || !input.code || input.code.length > 200 || /[\u0000-\u001f\u007f]/.test(input.code))) {
      throw new RequestError(400, 'Selecciona un producto válido.');
    }
    return json({ product: await associateItem(doc, connection.clientId, input.code) });
  } catch (error) {
    return fail(error);
  }
}
