import type { IfsMappedInvoice } from '../domain/ifs.type.js';
import type { XtractInvoice } from '../domain/xtract.types.js';

// ───────────────────────────────────────────────────────────────────────────────
// Helpers
// ───────────────────────────────────────────────────────────────────────────────
function toDecimalStrFloor(n: number | string | undefined | null, decimals = 4): string {
  const x = typeof n === 'string' ? Number(n) : Number(n ?? 0);
  if (!Number.isFinite(x)) return '0';
  if (decimals <= 0) return Math.trunc(x).toString();
  const factor = Math.pow(10, decimals);
  const floored = x >= 0 ? Math.floor(x * factor) / factor : Math.ceil(x * factor) / factor;
  let s = floored.toFixed(decimals);
  s = s.replace(/\.?0+$/, '');
  return s === '' ? '0' : s;
}

function money(raw: unknown): number {
  if (raw === null || raw === undefined) return 0;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : 0;
  let s = String(raw).trim();
  if (!s) return 0;
  if (/^-?\d{1,3}(\.\d{3})+(,\d+)?$/.test(s)) s = s.replace(/\./g, '').replace(',', '.');
  else if (/^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) s = s.replace(/,/g, '');
  else if (s.includes(',') && !s.includes('.')) s = s.replace(',', '.');
  const n = Number(s.replace(/\s/g, ''));
  return Number.isFinite(n) ? n : 0;
}

// ✅ Una sola imputación
function getFirstImputations(inv: XtractInvoice): any {
  const norm = (v: any) => Array.isArray(v) ? (v[0] ?? undefined) : (typeof v === 'object' ? v : undefined);
  return norm((inv as any).imputations) ?? norm((inv as any)?.provider?.imputations) ?? {};
}

function getSubtotalSinIva(inv: XtractInvoice): number {
  return money((inv as any)?.extras?.subtotal_sin_iva);
}

function getTotalSinIva(inv: XtractInvoice): number {
  const total = money((inv as any)?.extras?.total_sin_iva);
  return total > 0 ? total : getSubtotalSinIva(inv);
}

// Tipado mínimo para impuestos
type TaxEntry = { key?: unknown; amount?: unknown };

// SUMA percepciones IIBB CABA + Bs.As. (solo percepciones)
function sumIibbPerceptions(inv: XtractInvoice): number {
  const taxes: TaxEntry[] = Array.isArray((inv as any)?.taxes) ? ((inv as any).taxes as TaxEntry[]) : [];
  const keys = new Set(['percepciones_iibb_caba', 'percepciones_iibb_bs_as']);
  let total = 0;
  for (const t of taxes) {
    const k = String(t?.key ?? '').toLowerCase().replace(/\s+/g, '');
    if (keys.has(k)) total += money(t?.amount ?? 0);
  }
  // redondeo humano, luego serializamos a 4 truncados
  return Math.round(total * 100) / 100;
}

/**
 * IVA_CF0 “compuesto”:
 * Suma TODOS los impuestos que NO son percepciones y NO son IVA 21/27.
 * Admite montos negativos (ajustes).
 */
function getCompositeIvaCf0Amount(inv: XtractInvoice): number {
  const taxes: TaxEntry[] = Array.isArray((inv as any)?.taxes) ? ((inv as any).taxes as TaxEntry[]) : [];
  let total = 0;
  for (const t of taxes) {
    const k = String(t?.key ?? '').trim().toLowerCase().replace(/\s+/g, '');
    const isPerception = k.startsWith('percepciones'); // p.ej., percepciones_iibb_caba
    const isVat21or27 = k === 'iva_21' || k === 'iva21' || k === 'iva%21' || k === 'iva_27' || k === 'iva27' || k === 'iva%27';
    if (!isPerception && !isVat21or27) {
      total += money(t?.amount ?? 0); // puede ser negativo
    }
  }
  return Math.round(total * 100) / 100;
}

// Detectores de IVA 0 y 21/27
function hasVat0(inv: XtractInvoice): boolean {
  const taxes: TaxEntry[] = Array.isArray((inv as any)?.taxes) ? ((inv as any).taxes as TaxEntry[]) : [];
  return taxes.some((t: TaxEntry) => {
    const k = String(t?.key ?? '').trim().toLowerCase().replace(/\s+/g, '');
    // variantes comunes detectadas en fuentes
    return k === 'iva_0' || k === 'iva0' || k === 'ivacf0' || k === 'iva_cf0' || k === 'iva%0';
  });
}

function hasVat21or27(inv: XtractInvoice): boolean {
  const taxes: TaxEntry[] = Array.isArray((inv as any)?.taxes) ? ((inv as any).taxes as TaxEntry[]) : [];
  return taxes.some((t: TaxEntry) => {
    const k = String(t?.key ?? '').trim().toLowerCase().replace(/\s+/g, '');
    return k === 'iva_21' || k === 'iva21' || k === 'iva%21' || k === 'iva_27' || k === 'iva27' || k === 'iva%27';
  });
}

function norm(s?: string | null) {
  return String(s ?? '').replace(/[\s_]+/g, '').toUpperCase();
}

// ───────────────────────────────────────────────────────────────────────────────
// Tipo
// ───────────────────────────────────────────────────────────────────────────────
type PostingBody = {
  ParentObjkey: string;
  Company: string;
  CodeA: string;
  CodeB: string;
  CodeC: string;
  Identity: string;
  PartyType: 'Supplier';
  OptionalCode?: string;

  CurrAmount: string;
  DomAmount: string;
  ThirdAmount: string;
  //CurrAmountDebit: string;
  DomAmountDebit: string;
  ThirdAmountDebit: string;
  NetCurrAmount: string;
  NonDeductTaxCurrAmount: string;

  Text: string;
  PostingType: 'MANUAL';
  VoucherType: 'I';
  VoucherDate: string;
  UserGroup: 'CONTABILIDAD';
  Reference: 'MANUAL';
  VoucherCompany: string;
  AddInternal: boolean;
  LineRef: string;
  CurrCode: string;
  CurrRate: string;
  DivFactor: string;
  ParallelCurrRate: string;
  ParallelDivFactor: string;
  RequiredString: string;
};

// ───────────────────────────────────────────────────────────────────────────────
// Builder principal: **UNA sola línea contable**
// ───────────────────────────────────────────────────────────────────────────────
/**
 * Reglas:
 * - Si NO hay percepciones:
 *      base = subtotal_sin_iva
 *      y si coexisten (IVA 21 o 27) **y** (ivaCf0Composite !== 0)
 *      ⇒ base += ivaCf0Composite
 *      NonDeductTaxCurrAmount = 0
 * - Si hay percepciones:
 *      base = subtotal_sin_iva + SUM(percepciones) + ivaCf0Composite (si ≠ 0)
 * - NetCurrAmount = total_sin_iva (fallback a subtotal_sin_iva)
 * - ThirdAmount / ThirdAmountDebit = "0"
 * - LineRef = "1"
 *
 * 🔸 Excepción SOLO para COMPINTLNM:
 *   - NetCurrAmount = TOTAL DE LA FACTURA (inv.total_amount)
 */
export function buildAccountingPostingBody(params: {
  objkey: string;
  header: IfsMappedInvoice;
  inv: XtractInvoice;
  optionalVatCode?: string;
}): PostingBody {
  const { objkey, header, inv, optionalVatCode } = params;

  const imps: any = getFirstImputations(inv);

  const company  = String(imps.auxiliar3 ?? header.Company ?? '').trim();
  const codeA    = String(imps.countable_account ?? '').trim();
  const codeB    = String(imps.auxiliar1 ?? '').trim();
  const codeC    = String(imps.auxiliar2 ?? '').trim();
  const identity = String(imps.auxiliar6 ?? header.Identity ?? '').trim();

  const subtotal        = getSubtotalSinIva(inv);
  const totalSinIva     = getTotalSinIva(inv);
  const iibbSum         = sumIibbPerceptions(inv);
  const ivaCf0Composite = getCompositeIvaCf0Amount(inv);

  const text =
    (header.NcfReference ?? '').toString().trim() ||
    (inv.provider_business_name ?? '').toString().trim() ||
    (inv.client_business_name ?? '').toString().trim() ||
    'SIN_REFERENCIA';

  // Detectar COMPINTLNM
  const aux4 = String((inv as any)?.imputations?.auxiliar4 ?? '').trim();
  const isCompIntLnm = norm(aux4) === 'COMPINTLNM';
  const totalFactura = money((inv as any)?.total_amount ?? 0);

  // ── SIN PERCEPCIONES
  if (iibbSum === 0) {
    // Agregar IVA_CF0 compuesto cuando hay IVA 21/27 y el compuesto != 0
    const addIvaCf0 = hasVat21or27(inv) && ivaCf0Composite !== 0;
    const baseNum = subtotal + (addIvaCf0 ? ivaCf0Composite : 0);
    const baseStr = toDecimalStrFloor(baseNum, 4);

    const body: PostingBody = {
      ParentObjkey: objkey,
      Company: company,
      CodeA: codeA,
      CodeB: codeB,
      CodeC: codeC,
      Identity: identity,
      PartyType: 'Supplier',
      ...(optionalVatCode ? { OptionalCode: optionalVatCode } : {}),
      CurrAmount:       baseStr,
      DomAmount:        baseStr,
      ThirdAmount:      '0',
      //CurrAmountDebit:  baseStr,
      DomAmountDebit:   baseStr,
      ThirdAmountDebit: '0',
      NetCurrAmount:            toDecimalStrFloor(totalSinIva, 4),
      NonDeductTaxCurrAmount:   '0',
      Text: text,
      PostingType: 'MANUAL',
      VoucherType: 'I',
      VoucherDate: header.InvoiceDate,
      UserGroup: 'CONTABILIDAD',
      Reference: 'MANUAL',
      VoucherCompany: company,
      AddInternal: false,
      LineRef: '1',
      CurrCode: header.Currency,
      CurrRate: '1',
      DivFactor: '1',
      ParallelCurrRate: '0.0008',
      ParallelDivFactor: toDecimalStrFloor(header.ParallelDivFactor ?? 1, 4),
      RequiredString: 'S;S;S;S;S;S;S;S;S;K;K;K;N;',
    };

    // ⬅️ Excepción SOLO para COMPINTLNM: NetCurrAmount = total de la factura
    if (isCompIntLnm) {
      body.NetCurrAmount = toDecimalStrFloor(totalFactura, 4);
    }
    return body;
  }

  // ── CON PERCEPCIONES
  let baseForAmounts = subtotal + iibbSum;
  if (ivaCf0Composite !== 0) baseForAmounts += ivaCf0Composite; // admite negativos
  const baseStr = toDecimalStrFloor(baseForAmounts, 4);

  const body: PostingBody = {
    ParentObjkey: objkey,
    Company: company,
    CodeA: codeA,
    CodeB: codeB,
    CodeC: codeC,
    Identity: identity,
    PartyType: 'Supplier',
    ...(optionalVatCode ? { OptionalCode: optionalVatCode } : {}),
    CurrAmount:       baseStr,
    DomAmount:        baseStr,
    ThirdAmount:      '0',
    //CurrAmountDebit:  baseStr,
    DomAmountDebit:   baseStr,
    ThirdAmountDebit: '0',
    NetCurrAmount:            toDecimalStrFloor(totalSinIva, 4),
    NonDeductTaxCurrAmount:   toDecimalStrFloor(iibbSum, 4),
    Text: text,
    PostingType: 'MANUAL',
    VoucherType: 'I',
    VoucherDate: header.InvoiceDate,
    UserGroup: 'CONTABILIDAD',
    Reference: 'MANUAL',
    VoucherCompany: company,
    AddInternal: false,
    LineRef: '1',
    CurrCode: header.Currency,
    CurrRate: '1',
    DivFactor: '1',
    ParallelCurrRate: '0.0008',
    ParallelDivFactor: toDecimalStrFloor(header.ParallelDivFactor ?? 1, 4),
    RequiredString: 'S;S;S;S;S;S;S;S;S;K;K;K;N;',
  };

  // ⬅️ Excepción SOLO para COMPINTLNM: NetCurrAmount = total de la factura
  if (isCompIntLnm) {
    body.NetCurrAmount = toDecimalStrFloor(totalFactura, 4);
    body.CurrAmount = toDecimalStrFloor(totalFactura, 4);
    body.DomAmount = toDecimalStrFloor(totalFactura, 4);
    body.DomAmountDebit = toDecimalStrFloor(totalFactura, 4);
    body.NonDeductTaxCurrAmount = toDecimalStrFloor(totalFactura, 4);
  }
  return body;
}
