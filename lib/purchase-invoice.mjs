import { documentLines, RequestError, validDate } from './gdexpress.mjs';

export const purchaseDefaults = Object.freeze({
  workflowCode: 'COMPRASCL',
  paymentCode: '30',
  documentTypeCode: 'FCCLP-GIRO',
});

export function invoiceIdentity(doc) {
  return `DTE-${doc.receptor}-${doc.rutEmisor.toUpperCase()}-${doc.tipo}-${doc.folio}`;
}

export function buildPurchaseInvoice(doc, detail, company, associations) {
  if (!['33', '34'].includes(doc.tipo)) throw new RequestError(422, 'El envío está disponible para facturas afectas y exentas, tipos 33 y 34.');
  if (!validDate(detail.emision)) throw new RequestError(422, 'El XML no contiene una fecha de emisión válida.');
  if (!company.branch?.code) throw new RequestError(422, 'Asocia la empresa o sucursal de Finnegans al RUT receptor.');
  if (detail.moneda && !['CLP', 'PESO CL', 'PESO CHILENO'].includes(detail.moneda.trim().toUpperCase())) {
    throw new RequestError(422, 'Este flujo admite facturas en pesos chilenos. La moneda del XML requiere otra contabilización.');
  }
  if (detail.ajustes.length || detail.impuestos.length || detail.ivaNoRetenido) {
    throw new RequestError(422, 'La factura contiene ajustes globales, impuestos adicionales o retenciones que requieren su propia configuración contable.');
  }
  const lines = documentLines(detail.items);
  const codes = new Map(associations.filter(product => product.active).map(product => [product.lineKey, product.code]));
  if (!lines.length || lines.some(line => !codes.has(line.lineKey))) {
    throw new RequestError(422, 'Asocia un producto activo a cada ítem antes de enviar el folio.');
  }
  let net = 0;
  let exempt = 0;
  const Productos = lines.map(line => {
    const quantity = line.cantidad ?? 1;
    if (!Number.isFinite(quantity) || quantity <= 0 || !Number.isFinite(line.subtotal) || line.subtotal < 0) {
      throw new RequestError(422, 'El XML contiene un ítem sin cantidad o importe válido.');
    }
    const isExempt = doc.tipo === '34' || line.exento;
    if (isExempt) exempt += line.subtotal;
    else net += line.subtotal;
    const price = Number((line.subtotal / quantity).toFixed(10));
    if (!Number.isFinite(price) || Math.abs(price * quantity - line.subtotal) >= .01) {
      throw new RequestError(422, 'El precio unitario del ítem no permite reproducir el importe del XML.');
    }
    return {
      ProductoCodigo: codes.get(line.lineKey),
      Cantidad: quantity,
      Precio: price,
      PrecioBase: price,
      ImporteExento: isExempt ? line.subtotal : 0,
      Descripcion: [line.nombre, line.descripcion].filter(Boolean).join(' · ').slice(0, 250),
    };
  });
  const iva = detail.iva ?? 0;
  const equal = (a, b) => Math.abs(a - b) < .01;
  if (!Number.isFinite(detail.total) || iva < 0 || !equal(net, detail.neto ?? 0) ||
      !equal(exempt, detail.exento ?? 0) || !equal(net + exempt + iva, detail.total)) {
    throw new RequestError(422, 'El neto, exento e IVA de los ítems no coinciden con el XML. Revisa el comprobante.');
  }
  const proveedor = doc.rutEmisor.toUpperCase().replace(/[.\s-]/g, '');
  const { workflowCode, paymentCode, documentTypeCode } = { ...purchaseDefaults, ...company.purchaseSettings };
  const moneda = 'PES';
  const origen = ' · enviado por DTE GDEXPRESS';
  return {
    IdentificacionExterna: invoiceIdentity(doc),
    Descripcion: (detail.proveedor || doc.rutEmisor).slice(0, 200 - origen.length) + origen,
    EmpresaCodigo: company.branch.code,
    Fecha: detail.emision,
    FechaComprobante: detail.emision,
    Proveedor: proveedor,
    CondicionPagoCodigo: paymentCode,
    TransaccionTipoCodigo: 'OPER',
    TransaccionSubtipoCodigo: documentTypeCode,
    WorkflowCodigo: workflowCode,
    NumeroComprobante: doc.folio,
    MonedaCodigo: moneda,
    ComprobanteTipoImpositivoCodigo: null,
    CAE: '',
    CAEFechaVto: null,
    Productos,
    Conceptos: [],
    Retenciones: [],
    Cotizaciones: [{ MonedaCodigo: moneda, Cotizacion: 1 }],
    ImporteTotalControl: detail.total,
    IdentificacionExternaPadre: '',
  };
}
