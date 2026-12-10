import { readRegistry, registryAvailable, requireRegistry, saveRegistry } from '../lib/company-registry.mjs';
import { getFinnegansToken, listBranches, listPurchaseOptions } from '../lib/finnegans.mjs';
import { RequestError, testRecipient } from '../lib/gdexpress.mjs';
import { syncProducts } from '../lib/products.mjs';
import { purchaseDefaults } from '../lib/purchase-invoice.mjs';
import { fail, json, protectConfiguration, readJsonBody } from '../lib/web.mjs';

function validRut(value) {
  const compact = typeof value === 'string' ? value.trim().toUpperCase().replace(/[.\s]/g, '') : '';
  const match = /^(\d{1,8})-?([0-9K])$/.exec(compact);
  if (!match || Number(match[1]) === 0) throw new RequestError(400, 'Ingresa un RUT válido con su dígito verificador.');
  const body = String(Number(match[1]));
  const sum = [...body].reverse().reduce((total, digit, index) => total + Number(digit) * (2 + index % 6), 0);
  const expected = '0123456789K'[(11 - sum % 11) % 11];
  if (expected !== match[2]) throw new RequestError(400, 'El dígito verificador del RUT no coincide.');
  return `${body}-${expected}`;
}

function value(input, max, label) {
  if (typeof input !== 'string' || !input.trim() || input.trim().length > max || /[\u0000-\u001f\u007f]/.test(input)) {
    throw new RequestError(400, `Revisa el campo ${label}.`);
  }
  return input.trim();
}

function publicCompanies(config, rows) {
  const companies = new Map([...config.companies].map(([rut, name]) => [rut, {
    rut, name, gdConfigured: true, gdShared: true, finConfigured: false,
  }]));
  for (const row of rows) {
    const { rut, name, branch, purchaseSettings } = row;
    companies.set(rut, { rut, name, branch, purchaseSettings: { ...purchaseDefaults, ...purchaseSettings }, gdConfigured: true, finConfigured: true });
  }
  return [...companies.values()];
}

export async function GET(request) {
  try {
    const config = protectConfiguration(request);
    const registry = await readRegistry();
    return json({ storageReady: registryAvailable(), companies: publicCompanies(config, registry.entries) });
  } catch (error) {
    return fail(error);
  }
}

export async function POST(request) {
  try {
    const config = protectConfiguration(request);
    const input = await readJsonBody(request);
    if (!['test', 'save', 'reveal'].includes(input.action)) throw new RequestError(400, 'Acción de configuración inválida.');
    if (input.action === 'save') requireRegistry();
    const registry = await readRegistry();
    const rut = validRut(input.rut);
    const previous = registry.entries.find(entry => entry.rut === rut);
    const savedAuthKey = previous?.gdAuthKey || (config.companies.has(rut) ? config.authKey : '');
    if (input.action === 'reveal') {
      const credentials = new Map([
        ['gdAuthKey', savedAuthKey],
        ['clientId', previous?.finnegans.clientId],
        ['clientSecret', previous?.finnegans.clientSecret],
      ]);
      if (!credentials.has(input.field)) throw new RequestError(400, 'Selecciona una credencial válida.');
      const credential = credentials.get(input.field);
      if (!credential) throw new RequestError(404, 'Todavía no hay un valor guardado para este campo.');
      return json({ value: credential });
    }
    const name = value(input.name, 180, 'Razón social');
    const gdAuthKey = value(input.gdAuthKey || savedAuthKey, 1000, 'AuthKey');
    const finnegans = {
      clientId: value(input.clientId || previous?.finnegans.clientId, 400, 'Client ID'),
      clientSecret: value(input.clientSecret || previous?.finnegans.clientSecret, 1600, 'Client Secret'),
    };
    const [gdexpress, token] = await Promise.all([
      testRecipient({ ...config, authKey: gdAuthKey }, rut),
      getFinnegansToken(finnegans),
    ]);
    if (input.action === 'test') {
      const [branches, purchaseOptions, catalog] = await Promise.all([
        listBranches(token),
        listPurchaseOptions(token),
        syncProducts(rut, finnegans.clientId, token).then(
          products => ({ products }),
          error => ({ productsError: error instanceof RequestError ? error.message : 'No se pudo sincronizar el catálogo.' }),
        ),
      ]);
      return json({
        rut, gdexpress, branches, purchaseOptions, ...catalog,
        branchCode: previous?.branch?.code,
        purchaseSettings: { ...purchaseDefaults, ...previous?.purchaseSettings },
        purchaseDefaults,
      });
    }
    const [branches, purchaseOptions] = await Promise.all([listBranches(token), listPurchaseOptions(token)]);
    const branch = branches.find(({ code }) => code === input.branchCode);
    if (!branch) throw new RequestError(400, 'Selecciona una empresa o sucursal devuelta por Finnegans.');
    const purchaseSettings = Object.fromEntries([
      ['workflowCode', 'workflow'],
      ['paymentCode', 'condición de pago'],
      ['documentTypeCode', 'tipo de documento'],
    ].map(([field, label]) => {
      const code = value(input[field], 200, label);
      const { options, message } = purchaseOptions[field];
      if (!message && !options.some(option => option.code === code)) {
        throw new RequestError(400, `Selecciona un código activo de ${label} devuelto por Finnegans.`);
      }
      return [field, code];
    }));
    await saveRegistry(registry, { rut, name, gdAuthKey, finnegans, branch, purchaseSettings });
    return json({ rut, name, branch, purchaseSettings });
  } catch (error) {
    return fail(error);
  }
}
