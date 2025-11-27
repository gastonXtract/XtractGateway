import type { IfsMappedInvoice, IfsInvoiceLine } from '../domain/ifs.type.js';

/**
 * Mapa de IVA desde Xtract -> (código IFS, porcentaje).
 * - 'iva_105' => (IVACF_10.5, 10.5)
 * - 'iva_21'  => (IVA_CF21, 21)
 * - 'iva_27'  => (IVA_CF27, 27)
 * Otros/ausente => (IVA_CF0, 0)
 */
const VAT_MAP: Record<string, { code: string; pct: number }> = {
  iva_105: { code: 'IVACF_10.5', pct: 10.5 },
  iva_21: { code: 'IVA_CF21', pct: 21 },
  iva_27: { code: 'IVA_CF27', pct: 27 },
};

/**
 * Dado el array taxes de Xtract, resuelve el IVA principal (si existe).
 * Devuelve el código IFS, porcentaje y el monto informado por Xtract.
 *
 * Ejemplo de entrada:
 *   { key: "iva_105", label: "IVA %10.5", amount: "10776675.0" }
 */
export function resolveVatFromXtractTaxes(
  taxes: Array<{ key?: string; amount?: number | string }> | unknown
): { code: string; pct: number; amount: number } {
  const list = Array.isArray(taxes) ? taxes : [];
  const byKey = (k: string) => list.find(t => String(t?.key ?? '').toLowerCase() === k);

  const candidates =
    byKey('iva_27') ??
    byKey('iva_21') ??
    byKey('iva_105') ??
    list.find(t => String(t?.key ?? '').toLowerCase().startsWith('iva_'));

  if (candidates) {
    const key = String(candidates.key ?? '').toLowerCase();
    const map = VAT_MAP[key] ?? { code: 'IVA_CF0', pct: 0 };
    const amountNum = Number(String(candidates.amount ?? '0').replace(',', '.'));
    return { code: map.code, pct: map.pct, amount: Number.isFinite(amountNum) ? amountNum : 0 };
  }
  return { code: 'IVA_CF0', pct: 0, amount: 0 };
}

/**
 * Builder de línea de factura para IFS con overrides para IVA/TotalTax y base neta.
 * - netAmountOverride: permite setear la base (Net/Gross/NetDom/ActualNet) de la línea.
 *
 * Además:
 * - CPurchaseType se toma de imputations.auxiliar8 de Xtract (cpurchaseTypeFromAux8).
 *   Si viene vacío o no viene, se usa '02' como valor por defecto.
 *
 * Tips IVA:
 *  - Para IVA 10.5% usá:
 *      vatPercentage: 10.5  y (opcional) vatCode: 'IVACF_10.5'
 *    Si NO pasás vatCode, el builder elige automáticamente 'IVACF_10.5' cuando vatPercentage = 10.5.
 *
 * - withholdBlocked: si es true, se envían Irs1099TypeId e InternalIncomeType en null.
 */
export function buildIfsInvoiceLine(
  objkey: string,
  hdr: IfsMappedInvoice,
  opts?: {
    /** ej: 'IVA_CF27' | 'IVA_CF21' | 'IVACF_10.5' | 'IVA_CF0' */
    vatCode?: string;
    /** 27 | 21 | 10.5 | 0 */
    vatPercentage?: number;
    /** monto de IVA de la línea */
    vatAmountOverride?: number;
    /** monto de otros impuestos de la línea (para IVA_CF0 suele ser suma de percepciones) */
    totalTaxAmountOverride?: number;
    /** base neta de la línea */
    netAmountOverride?: number;
    /** PartDescription */
    description?: string;

    /** Indica si la factura tiene OC (se mantiene solo por compatibilidad) */
    hasOC?: boolean;
    /** Valor de Xtract imputations.auxiliar8 */
    cpurchaseTypeFromAux8?: string | null | undefined;

    /** Si true, proveedor bloqueado para retenciones ⇒ IRS / IncomeType en null */
    withholdBlocked?: boolean;
  }
): IfsInvoiceLine {
  // Determinar porcentaje
  const vatPercentage =
    typeof opts?.vatPercentage === 'number' ? opts.vatPercentage : 27;

  // Determinar código si no vino explícito
  let vatCode = opts?.vatCode;
  if (!vatCode) {
    if (vatPercentage === 27) vatCode = 'IVA_CF27';
    else if (vatPercentage === 21) vatCode = 'IVA_CF21';
    else if (vatPercentage === 10.5) vatCode = 'IVACF_10.5';
    else vatCode = 'IVA_CF0';
  }

  // Base neta: por defecto la del header, o el override si se pasó
  const baseNet =
    typeof opts?.netAmountOverride === 'number' ? opts.netAmountOverride : hdr.NetCurrAmount;

  // IVA de la línea (por defecto, el del header)
  const baseVat =
    typeof opts?.vatAmountOverride === 'number' ? opts.vatAmountOverride : hdr.VatCurrAmount;

  // TotalTax de la línea (por defecto, el IVA del header)
  const totalTax =
    typeof opts?.totalTaxAmountOverride === 'number'
      ? opts.totalTaxAmountOverride
      : hdr.VatCurrAmount;

  // CPurchaseType según auxiliar8 de Xtract (si no viene, '02')
  const aux8Raw = opts?.cpurchaseTypeFromAux8;
  const aux8 =
    typeof aux8Raw === 'string'
      ? aux8Raw.trim()
      : String(aux8Raw ?? '').trim();
  const cPurchaseType = aux8 || '02';

  const isWithholdBlocked = opts?.withholdBlocked === true;

  return {
    ParentObjkey: objkey,
    Company: hdr.Company,
    Creator: 'MAN_SUPP_INVOICE_API',
    VatCode: vatCode,

    NetCurrAmount: baseNet,
    VatCurrAmount: baseVat,
    Identity: hdr.Identity,
    PartyType: 'Supplier',

    GrossAmount: baseNet, // según planilla = Net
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
    TotalTaxCurrAmount: totalTax, // para IVA_CF0 = suma de percepciones
    NonDeductTaxCurrAmount: 0,
    ActualNetCurrAmount: baseNet,
    NonDeductTaxDomAmount: 0,
    NonDedTaxParallelAmt: 0,

    TaxTypeDb: 'TAX',
    TaxReceivedDb: '1',
    PostPropLineAuthorized: 'FALSE',
    EditableInvoice: 'TRUE',

    // Regla nueva: si ReportAndWithhold = "Blocked" ⇒ null
    Irs1099TypeId: isWithholdBlocked ? "" : '78',
    InternalIncomeType: isWithholdBlocked ? null : 24,

    // Regla solicitada: CPurchaseType viene de auxiliar8 (Xtract), default '02'
    CPurchaseType: cPurchaseType,
  };
}
