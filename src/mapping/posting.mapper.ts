// src/mapping/posting.mapper.ts
import type { IfsMappedInvoice } from '../domain/ifs.type.js';
import type { XtractInvoice } from '../domain/xtract.types.js';
import { buildPerceptions } from './perceptions.mapper.js';

// ───────────────────────────────────────────────────────────────────────────────
// Helpers
// ───────────────────────────────────────────────────────────────────────────────

// TRUNCAR (no redondear) a `decimals`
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

// Parser robusto de dinero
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

// ✅ Tomar SIEMPRE UNA sola “imputación” (si vienen arrays, toma la primera)
function getFirstImputations(inv: XtractInvoice): any {
  const tryNormalize = (val: any) => {
    if (!val) return undefined;
    if (Array.isArray(val)) return val.length > 0 ? val[0] : undefined;
    if (typeof val === 'object') return val;
    return undefined;
  };
  return (
    tryNormalize((inv as any).imputations) ??
    tryNormalize((inv as any)?.provider?.imputations) ??
    {}
  );
}

function getSubtotalSinIva(inv: XtractInvoice): number {
  return money((inv as any)?.extras?.subtotal_sin_iva);
}

// ───────────────────────────────────────────────────────────────────────────────
// Tipos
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
 * Regla solicitada (APLICA A TODAS LAS FACTURAS):
 *   - CurrAmount = subtotal_sin_iva (de Xtract)
 *   - DomAmount, ThirdAmount, CurrAmountDebit, DomAmountDebit, ThirdAmountDebit = 0
 *   - Una sola imputación, una sola línea (LineRef = '1')
 */
export function buildAccountingPostingBody(params: {
  objkey: string;
  header: IfsMappedInvoice;
  inv: XtractInvoice;
  optionalVatCode?: string;
}): PostingBody {
  const { objkey, header, inv, optionalVatCode } = params;

  // ✅ Forzar una sola imputación
  const imps: any = getFirstImputations(inv);

  const company  = String(imps.auxiliar3 ?? header.Company ?? '').trim();
  const codeA    = String(imps.countable_account ?? '').trim();
  const codeB    = String(imps.auxiliar1 ?? '').trim();
  const codeC    = String(imps.auxiliar2 ?? '').trim();
  const identity = String(imps.auxiliar6 ?? header.Identity ?? '').trim();

  // CurrAmount = subtotal_sin_iva (si no viene, cae a 0)
  const subtotal = getSubtotalSinIva(inv);
  const currAmountStr = toDecimalStrFloor(subtotal, 4);

  const text =
    (header.NcfReference ?? '').toString().trim() ||
    (inv.provider_business_name ?? '').toString().trim() ||
    (inv.client_business_name ?? '').toString().trim() ||
    'SIN_REFERENCIA';

  const voucherDate = header.InvoiceDate;

  return {
    ParentObjkey: objkey,

    Company: company,
    CodeA: codeA,
    CodeB: codeB,
    CodeC: codeC,
    Identity: identity,

    PartyType: 'Supplier',
    ...(optionalVatCode ? { OptionalCode: optionalVatCode } : {}),

    // ⬇️ Montos según nueva regla
    CurrAmount: currAmountStr,
    DomAmount: currAmountStr,
    ThirdAmount: currAmountStr,
    CurrAmountDebit: currAmountStr,
    DomAmountDebit: currAmountStr,
    ThirdAmountDebit: currAmountStr,

    Text: text,
    PostingType: 'MANUAL',
    VoucherType: 'I',
    VoucherDate: voucherDate,
    UserGroup: 'CONTABILIDAD',
    Reference: 'MANUAL',
    VoucherCompany: company,
    AddInternal: false,

    // 🔒 UNA sola línea contable
    LineRef: '1',

    CurrCode: header.Currency,
    CurrRate: '1',
    DivFactor: '1',
    ParallelCurrRate: '0.0008',
    ParallelDivFactor: toDecimalStrFloor(header.ParallelDivFactor ?? 1, 4),
    RequiredString: 'S;S;S;S;S;S;S;S;S;K;K;K;N;',
  };
}

// ───────────────────────────────────────────────────────────────────────────────
// Utilidades existentes (conservadas por compatibilidad, no afectan el header)
// ───────────────────────────────────────────────────────────────────────────────
function isSpecialPerceptionCode(code?: string): boolean {
  const c = String(code || '').toUpperCase();
  return c === 'PIB_BACOMPRAS' || c === 'PIB_CABACOMPRAS' || c === 'IVA_CF0' || c === 'IVACF0' || c === 'IVACF_0';
}

export type PostingTaxTotals = {
  vat21_27: number;
  specialPerceptions: number;
  anyPerception: boolean;
  hasSpecialPerceptions: boolean;
};

export function computePostingTaxTotals(inv: XtractInvoice): PostingTaxTotals {
  const perceps = buildPerceptions(inv);

  let vat21_27 = 0;
  let specialPerceptions = 0;
  let hasSpecialPerceptions = false;

  for (const p of perceps) {
    const code = (p.vatCode || '').toUpperCase();

    if (p.kind === 'vat' && (p.vatPct === 21 || p.vatPct === 27)) {
      vat21_27 += Math.abs(Number(p.amount || 0));
      continue;
    }

    if (isSpecialPerceptionCode(code)) {
      hasSpecialPerceptions = true;
      specialPerceptions += Math.abs(Number(p.amount || 0));
      continue;
    }
  }

  return {
    vat21_27: Number(vat21_27.toFixed(2)),
    specialPerceptions: Number(specialPerceptions.toFixed(2)),
    anyPerception: perceps.length > 0,
    hasSpecialPerceptions,
  };
}

export function shouldUseSpecialPerceptionLogic(inv: XtractInvoice): boolean {
  const totals = computePostingTaxTotals(inv);
  return totals.hasSpecialPerceptions;
}
