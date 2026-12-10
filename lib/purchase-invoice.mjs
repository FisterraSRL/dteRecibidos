import { createHash } from 'node:crypto';
import { documentLines, RequestError, validDate } from './gdexpress.mjs';

export function invoiceIdentity(doc) {
  return `DTE-${doc.receptor}-${doc.rutEmisor.toUpperCase()}-${doc.tipo}-${doc.folio}`;
}

function required(input, label, limit = 200) {
  const value = typeof input === 'string' ? input.trim() : '';
  if (!value || value.length > limit || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new RequestError(422, `Completa el campo ${label}.`);
  }
  return value;
}

export function buildPurchaseInvoice(doc, detail, company, associations, fields) {
  if (!['33', '34'].includes(doc.tipo)) throw new RequestError(422, 'El envío está disponible para facturas afectas y exentas, tipos 33 y 34.');
  if (!validDate(detail.emision) || !validDate(fields.fecha)) throw new RequestError(422, 'Revisa la fecha de emisión y la fecha contable.');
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
  const centroCosto = fields.centroCosto ? required(fields.centroCosto, 'centro de costo') : null;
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
      ...(centroCosto && {
        DimensionDistribucion: [{
          dimensionCodigo: 'DIMCTC',
          distribucionCodigo: '',
          tipoCalculo: '2',
          distribucionItems: [{ codigo: centroCosto, porcentaje: 100 }],
        }],
      }),
    };
  });
  const iva = detail.iva ?? 0;
  const equal = (a, b) => Math.abs(a - b) < .01;
  if (!Number.isFinite(detail.total) || iva < 0 || !equal(net, detail.neto ?? 0) ||
      !equal(exempt, detail.exento ?? 0) || !equal(net + exempt + iva, detail.total)) {
    throw new RequestError(422, 'El neto, exento e IVA de los ítems no coinciden con el XML. Revisa el comprobante.');
  }
  const subtipo = 'FC';
  const [cuerpoRut, digitoRut] = doc.rutEmisor.toUpperCase().split('-');
  const proveedor = `${cuerpoRut.replace(/\B(?=(\d{3})+(?!\d))/g, '.')}-${digitoRut}`;
  const moneda = required(fields.moneda, 'código de moneda');
  const conceptoIva = iva || fields.iva ? required(fields.iva, 'concepto de IVA') : 'COMPRA_IVA_19';
  const conceptoExento = required(fields.conceptoExento ?? 'ivacomexe', 'concepto exento');
  let cae = '';
  let caeVence = null;
  if (fields.cae || fields.caeVence) {
    cae = required(fields.cae, 'CAE', 16);
    if (!/^\d+$/.test(cae) || !validDate(fields.caeVence)) throw new RequestError(422, 'Revisa el CAE y su vencimiento.');
    caeVence = fields.caeVence;
  }
  return {
    IdentificacionExterna: invoiceIdentity(doc),
    Nombre: `${subtipo} - ${doc.folio}`,
    Descripcion: (detail.proveedor || doc.rutEmisor).slice(0, 200),
    EmpresaCodigo: required(company.branch?.code, 'empresa o sucursal'),
    Fecha: fields.fecha,
    FechaComprobante: detail.emision,
    Proveedor: proveedor,
    CondicionPagoCodigo: '30D',
    TransaccionTipoCodigo: 'OPER',
    TransaccionSubtipoCodigo: subtipo,
    WorkflowCodigo: 'VENTAS',
    NumeroComprobante: required(fields.numero, 'número de comprobante'),
    MonedaCodigo: moneda,
    ComprobanteTipoImpositivoCodigo: fields.comprobante ? required(fields.comprobante, 'tipo impositivo') : null,
    CAE: cae,
    CAEFechaVto: caeVence,
    Productos,
    Conceptos: [
      { ConceptoCodigo: conceptoIva, ImporteEditable: true, ConceptoImporte: iva, ConceptoImporteGravado: net },
      { ConceptoCodigo: conceptoExento, ImporteEditable: true, ConceptoImporte: 0, ConceptoImporteGravado: exempt },
    ],
    Retenciones: [],
    Cotizaciones: [{ MonedaCodigo: moneda, Cotizacion: 1 }],
    ImporteTotalControl: detail.total,
    IdentificacionExternaPadre: '',
  };
}

export function invoiceDigest(payload, account) {
  return createHash('sha256').update(account).update('\0').update(JSON.stringify(payload)).digest('hex');
}
