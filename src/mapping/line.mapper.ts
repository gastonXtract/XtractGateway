// src/mapping/line.mapper.ts
import type { IfsMappedInvoice, IfsInvoiceLine } from '../domain/ifs.type.js';

/**
 * Builder de línea de factura para IFS con overrides para IVA/TotalTax y base neta.
 * - netAmountOverride: permite setear la base (Net/Gross/NetDom/ActualNet) de la línea.
 */
export function buildIfsInvoiceLine(
  objkey: string,
  hdr: IfsMappedInvoice,
  opts?: {
    vatCode?: string;                  // ej: 'IVA_CF27' | 'IVA_CF21' | 'IVA_CF24' | 'IVA_CF0'
    vatPercentage?: number;            // 27 | 21 | 24 | 0
    vatAmountOverride?: number;        // monto de IVA de la línea
    totalTaxAmountOverride?: number;   // monto de otros impuestos de la línea
    netAmountOverride?: number;        // ⬅️ NUEVO: base neta de la línea
    description?: string;              // PartDescription
  }
): IfsInvoiceLine {
  const vatCode = opts?.vatCode ?? 'IVA_CF27';
  const vatPercentage = typeof opts?.vatPercentage === 'number' ? opts!.vatPercentage : 27;

  // Base neta: por defecto la del header, o el override si se pasó
  const baseNet = typeof opts?.netAmountOverride === 'number'
    ? opts!.netAmountOverride
    : hdr.NetCurrAmount;

  // IVA de la línea (por defecto, el del header)
  const baseVat = typeof opts?.vatAmountOverride === 'number'
    ? opts!.vatAmountOverride
    : hdr.VatCurrAmount;

  // TotalTax de la línea (por defecto, el IVA del header)
  const totalTax = typeof opts?.totalTaxAmountOverride === 'number'
    ? opts!.totalTaxAmountOverride
    : hdr.VatCurrAmount;

  return {
    ParentObjkey: objkey,
    Company: hdr.Company,
    Creator: 'MAN_SUPP_INVOICE_API',
    VatCode: vatCode,

    NetCurrAmount: baseNet,
    VatCurrAmount: baseVat,
    Identity: hdr.Identity,
    PartyType: 'Supplier',

    GrossAmount: baseNet,                 // según planilla = Net
    CurrCode: hdr.Currency,
    CurrRate: 1,
    DivFactor: 1,

    NetDomAmount: baseNet,
    VatDomAmount: baseVat,
    InvoiceDate: hdr.CCaeDueDate,
    PartDescription: opts?.description ?? 'description',

    MultipleTax: false,
    VatPercentage: vatPercentage,
    ChargeLine: false,

    VatParallelAmount: hdr.ParallelCurrRate ?? 0,
    TotalTaxCurrAmount: totalTax,         // para IVA_CF0 = suma de percepciones
    NonDeductTaxCurrAmount: 0,
    ActualNetCurrAmount: baseNet,
    NonDeductTaxDomAmount: 0,
    NonDedTaxParallelAmt: 0,

    TaxTypeDb: 'TAX',
    TaxReceivedDb: '1',
    PostPropLineAuthorized: 'FALSE',
    EditableInvoice: 'TRUE',
    Irs1099TypeId: '78',
    InternalIncomeType: 24,

    // Si ya agregaste este campo antes, mantenelo:
    CPurchaseType: '02',
  };
}
