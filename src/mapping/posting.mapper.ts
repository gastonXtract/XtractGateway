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
  const norm = (v: any) => Array.isArray(v) ? v[0] : (typeof v === 'object' ? v : undefined);
  return norm((inv as any).imputations) ?? norm((inv as any)?.provider?.imputations) ?? {};
}

function getSubtotalSinIva(inv: XtractInvoice): number {
  return money((inv as any)?.extras?.subtotal_sin_iva);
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
  CurrAmountDebit: string;
  DomAmountDebit: string;
  ThirdAmountDebit: string;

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
 * - CurrAmount = subtotal_sin_iva (Xtract; si no viene → "0")
 * - DomAmount, ThirdAmount, CurrAmountDebit, DomAmountDebit, ThirdAmountDebit = "0"
 * - LineRef = "1"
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

  const subtotal = getSubtotalSinIva(inv);
  const currAmountStr = toDecimalStrFloor(subtotal, 4);

  const text =
    (header.NcfReference ?? '').toString().trim() ||
    (inv.provider_business_name ?? '').toString().trim() ||
    (inv.client_business_name ?? '').toString().trim() ||
    'SIN_REFERENCIA';

  return {
    ParentObjkey: objkey,

    Company: company,
    CodeA: codeA,
    CodeB: codeB,
    CodeC: codeC,
    Identity: identity,

    PartyType: 'Supplier',
    ...(optionalVatCode ? { OptionalCode: optionalVatCode } : {}),

    CurrAmount: currAmountStr,
    DomAmount: currAmountStr,
    ThirdAmount: currAmountStr,
    CurrAmountDebit: currAmountStr,
    DomAmountDebit: currAmountStr,
    ThirdAmountDebit: currAmountStr,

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
}

// Nota: No exportamos computePostingTaxTotals / shouldUseSpecialPerceptionLogic
