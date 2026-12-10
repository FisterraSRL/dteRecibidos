import { SaxesParser } from 'saxes';

const issuerPattern = /^\d{1,8}-[0-9Kk]$/;
const typePattern = /^\d{1,3}$/;
const folioPattern = /^\d{1,12}$/;

export class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function upstreamError(message = 'GDExpress no devolvió una respuesta válida.') {
  return new RequestError(502, message);
}

export function validDocument(doc) {
  return doc && issuerPattern.test(doc.rutEmisor) && typePattern.test(doc.tipo) && folioPattern.test(doc.folio);
}

export function documentLines(items) {
  const counts = new Map();
  for (const item of items) counts.set(item.linea, (counts.get(item.linea) ?? 0) + 1);
  return items.map((item, index) => ({
    ...item,
    lineKey: /^[1-9][0-9]{0,8}$/.test(item.linea) && counts.get(item.linea) === 1
      ? `line:${item.linea}` : `position:${index + 1}`,
  }));
}

function parseXml(source) {
  try {
    const data = Buffer.from(source);
    const utf16 = (data[0] === 0xff && data[1] === 0xfe) || (data[0] === 0xfe && data[1] === 0xff);
    const encoding = utf16
      ? (data[0] === 0xff ? 'utf-16le' : 'utf-16be')
      : data.subarray(0, 160).toString('ascii').match(/<\?xml[^?]*encoding=['"]([^'"]+)['"]/i)?.[1] || 'utf-8';
    const parsed = { children: [], text: '' };
    const stack = [parsed];
    const parser = new SaxesParser();
    parser.on('doctype', () => { throw upstreamError(); });
    parser.on('opentag', tag => {
      if (stack.length > 100) throw upstreamError();
      const node = { name: tag.name.split(':').pop(), text: '', children: [] };
      stack.at(-1).children.push(node);
      stack.push(node);
    });
    parser.on('closetag', () => stack.pop());
    parser.on('text', text => { stack.at(-1).text += text; });
    parser.on('cdata', text => { stack.at(-1).text += text; });
    parser.write(new TextDecoder(encoding, { fatal: true }).decode(data)).close();
    if (parsed.children.length !== 1) throw upstreamError();
    return parsed.children[0];
  } catch {
    throw upstreamError('GDExpress devolvió un XML que no se pudo leer.');
  }
}

const children = (node, name) => node?.children.filter(child => child.name === name) ?? [];
const child = (node, name) => node?.children.find(child => child.name === name);
const field = (node, name) => child(node, name)?.text.trim() ?? '';

function amount(node, name, fallback) {
  const raw = field(node, name) || (fallback ? field(node, fallback) : '');
  return /^[+-]?\d+(?:\.\d+)?$/.test(raw) && Number.isFinite(Number(raw)) ? Number(raw) : null;
}

function base64Data(node) {
  const raw = field(node, 'Data').replace(/\s/g, '');
  if (!raw || raw.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) {
    throw upstreamError('GDExpress no devolvió el archivo solicitado.');
  }
  return Buffer.from(raw, 'base64');
}

export function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

async function callGDExpress(config, route, { body, signal = AbortSignal.timeout(18000) } = {}) {
  const headers = { AuthKey: config.authKey, Accept: 'application/xml' };
  if (body) headers['Content-Type'] = 'application/json';
  let response;
  let data;
  try {
    response = await fetch(`${config.baseUrl}/${route}`, {
      method: body ? 'POST' : 'GET', headers, redirect: 'error', signal,
      body: body ? JSON.stringify(body) : undefined,
    });
    if (response.ok) data = await response.arrayBuffer();
    else await response.body?.cancel();
  } catch {
    throw upstreamError('No se pudo conectar con GDExpress dentro del tiempo disponible.');
  }
  if (response.status === 401 || response.status === 403) throw upstreamError('GDExpress rechazó la credencial o sus permisos.');
  if (!response.ok) throw upstreamError(`GDExpress respondió con el estado HTTP ${response.status}.`);
  const xml = parseXml(data);
  if (field(xml, 'Result') !== '0') throw upstreamError('GDExpress no pudo completar la operación para este documento.');
  return xml;
}

export async function findReceived(config, receptor, desde, hasta) {
  if (!validDate(desde) || !validDate(hasta) || desde > hasta) {
    throw new RequestError(400, 'Indica un período válido. La fecha inicial debe ser anterior o igual a la final.');
  }
  const query = Buffer.from(`(RUTRecep:${receptor} AND TimeStamp:[${desde} TO ${hasta}])`).toString('base64');
  const signal = AbortSignal.timeout(45000);
  const documentos = [];
  const seen = new Set();
  let total;
  for (let page = 1; total === undefined || documentos.length < total; page++) {
    const result = await callGDExpress(config, 'PaginatedSearch', {
      signal, body: { environment: 'P', group: 'R', query, page, pageSize: 50 },
    });
    const count = field(result, 'TotalDocuments');
    if (!/^\d+$/.test(count) || !Number.isSafeInteger(Number(count))) throw upstreamError();
    if (total !== undefined && total !== Number(count)) {
      throw upstreamError('Los resultados cambiaron durante la consulta. Vuelve a buscar el período.');
    }
    total = Number(count);
    if (!total) break;
    const xml = parseXml(base64Data(result));
    const batch = children(xml, 'document');
    if (xml.name !== 'documents' || !batch.length || documentos.length + batch.length > total) throw upstreamError();
    for (const node of batch) {
      const doc = {
        folio: field(node, 'Folio'),
        tipo: field(node, 'TipoDTE'),
        rutEmisor: field(node, 'RUTEmisor'),
        proveedor: field(node, 'IssuerName'),
        recepcion: field(node, 'TimeStamp').slice(0, 10),
        total: amount(node, 'MntTotal', 'TotalAmount'),
        iva: amount(node, 'Iva', 'IVA'),
        moneda: field(node, 'TpoMoneda'),
      };
      const id = `${doc.rutEmisor}/${doc.tipo}/${doc.folio}`;
      if (field(node, 'RUTRecep') !== receptor || !validDocument(doc) || !validDate(doc.recepcion) ||
          doc.recepcion < desde || doc.recepcion > hasta || seen.has(id)) {
        throw upstreamError('GDExpress devolvió documentos repetidos o fuera del período o RUT solicitado.');
      }
      seen.add(id);
      documentos.push(doc);
    }
  }
  documentos.sort((a, b) => b.recepcion.localeCompare(a.recepcion) || Number(b.folio) - Number(a.folio));
  return { total, documentos };
}

export async function testRecipient(config, receptor) {
  const end = new Date();
  const start = new Date(end.valueOf() - 90 * 86400000);
  const range = [start, end].map(date => date.toISOString().slice(0, 10));
  const query = Buffer.from(`(RUTRecep:${receptor} AND TimeStamp:[${range.join(' TO ')}])`).toString('base64');
  const result = await callGDExpress(config, 'PaginatedSearch', {
    body: { environment: 'P', group: 'R', query, page: 1, pageSize: 1 },
  });
  const total = field(result, 'TotalDocuments');
  if (!/^\d+$/.test(total) || !Number.isSafeInteger(Number(total))) throw upstreamError();
  if (Number(total) > 0) {
    const sample = child(parseXml(base64Data(result)), 'document');
    if (field(sample, 'RUTRecep') !== receptor) throw upstreamError('GDExpress devolvió un documento de un RUT diferente.');
  }
  return { total: Number(total) };
}

export async function recoverPdf(config, doc) {
  const route = `RecoverPDF_V2/P/R/${doc.rutEmisor}/${doc.tipo}/${doc.folio}`;
  const file = base64Data(await callGDExpress(config, route));
  if (file.subarray(0, 5).toString('ascii') !== '%PDF-') throw upstreamError('GDExpress no devolvió un PDF válido.');
  return file;
}

export async function recoverDetail(config, doc) {
  const result = await callGDExpress(config, 'RecoverXML_V2', {
    body: {
      environment: 'P', group: 'R', rut: doc.rutEmisor, docType: doc.tipo,
      folio: doc.folio, isForDistribution: 'false',
    },
  });
  const pending = [parseXml(base64Data(result))];
  while (pending.length) {
    const node = pending.pop();
    const header = child(node, 'Encabezado');
    const id = child(header, 'IdDoc');
    const issuer = child(header, 'Emisor');
    if (field(id, 'TipoDTE') !== doc.tipo || field(id, 'Folio') !== doc.folio ||
        field(issuer, 'RUTEmisor').toUpperCase() !== doc.rutEmisor.toUpperCase() ||
        field(child(header, 'Receptor'), 'RUTRecep') !== doc.receptor) {
      for (const subnode of node.children) pending.push(subnode);
      continue;
    }
    const totals = child(header, 'Totales');
    if (!totals) throw upstreamError('El XML devuelto por GDExpress no trae totales.');
    return {
      emision: field(id, 'FchEmis'),
      proveedor: field(issuer, 'RznSoc'),
      moneda: field(totals, 'TpoMoneda'),
      neto: amount(totals, 'MntNeto'),
      exento: amount(totals, 'MntExe'),
      iva: amount(totals, 'IVA'),
      tasaIva: amount(totals, 'TasaIVA'),
      ivaNoRetenido: amount(totals, 'IVANoRet'),
      total: amount(totals, 'MntTotal'),
      impuestos: children(totals, 'ImptoReten').map(tax => ({
        codigo: field(tax, 'TipoImp'), tasa: amount(tax, 'TasaImp'), importe: amount(tax, 'MontoImp'),
      })),
      ajustes: children(node, 'DscRcgGlobal').map(adjustment => ({
        tipo: field(adjustment, 'TpoMov'), descripcion: field(adjustment, 'GlosaDR'),
        unidad: field(adjustment, 'TpoValor'), valor: amount(adjustment, 'ValorDR'),
      })),
      items: children(node, 'Detalle').map(item => ({
        linea: field(item, 'NroLinDet'), nombre: field(item, 'NmbItem'), descripcion: field(item, 'DscItem'),
        exento: field(item, 'IndExe') === '1',
        unidad: field(item, 'UnmdItem'), cantidad: amount(item, 'QtyItem'), precio: amount(item, 'PrcItem'),
        descuento: amount(item, 'DescuentoMonto'), recargo: amount(item, 'RecargoMonto'), subtotal: amount(item, 'MontoItem'),
      })),
    };
  }
  throw upstreamError('El XML devuelto por GDExpress no corresponde al documento seleccionado.');
}
