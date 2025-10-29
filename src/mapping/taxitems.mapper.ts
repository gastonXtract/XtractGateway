// src/mapping/taxitems.mapper.ts
import type { IfsMappedInvoice } from "../domain/ifs.type.js";

/**
 * Parser robusto de montos:
 * - "567471.98" (US) => 567471.98
 * - "567.471,98" (EU/AR) => 567471.98
 * - "567,471.98" (con miles) => 567471.98
 * - Soporta signo negativo.
 */
export function parseMoney(raw: unknown): number {
  if (raw === null || raw === undefined) return 0;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : 0;

  let s = String(raw).trim();
  if (!s) return 0;

  // EU/AR: -1.234.567,89
  const euLike = /^-?\d{1,3}(\.\d{3})+(,\d+)?$/;
  if (euLike.test(s)) {
    s = s.replace(/\./g, '').replace(',', '.');
    const n = Number(s);
    return Number.isFinite(n) ? n : 0;
  }

  // US: -1,234,567.89
  const usThousands = /^-?\d{1,3}(,\d{3})+(\.\d+)?$/;
  if (usThousands.test(s)) {
    s = s.replace(/,/g, '');
    const n = Number(s);
    return Number.isFinite(n) ? n : 0;
  }

  // Solo coma decimal
  if (s.includes(',') && !s.includes('.')) s = s.replace(',', '.');

  // Quitar espacios
  s = s.replace(/\s/g, '');

  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
}

type Tax = { key?: string; label?: string; amount?: string };

/** Detecta IVA dinámico (21, 24 o 27). */
export function pickIvaInfo(
  taxes: Tax[] | undefined
): { code: 'IVA_CF21' | 'IVA_CF24' | 'IVA_CF27'; pct: 21 | 24 | 27; amount: number } | null {
  if (!Array.isArray(taxes)) return null;

  const findKey = (k: string) => taxes.find(t => (t.key || '').toLowerCase() === k);
  const iva27 = findKey('iva_27');
  const iva24 = findKey('iva_24');
  const iva21 = findKey('iva_21');

  if (iva27) return { code: 'IVA_CF27', pct: 27, amount: parseMoney(iva27.amount) };
  if (iva24) return { code: 'IVA_CF24', pct: 24, amount: parseMoney(iva24.amount) };
  if (iva21) return { code: 'IVA_CF21', pct: 21, amount: parseMoney(iva21.amount) };

  return null;
}

/** Suma de taxes distintos a IVA_27/IVA_24/IVA_21 (incluye negativos). */
export function sumOtherTaxesAmount(taxes: Tax[] | undefined): number {
  if (!Array.isArray(taxes)) return 0;
  return taxes
    .filter(t => {
      const k = (t.key || '').toLowerCase();
      return k !== 'iva_27' && k !== 'iva_24' && k !== 'iva_21';
    })
    .reduce((acc, t) => acc + parseMoney(t.amount), 0);
}

/** Útil para depurar/mostrar desglose de “otros” taxes. */
export function breakdownOtherTaxes(taxes: Tax[] | undefined): Array<{ key: string; label: string; amount: number }> {
  if (!Array.isArray(taxes)) return [];
  return taxes
    .filter(t => {
      const k = (t.key || '').toLowerCase();
      return k !== 'iva_27' && k !== 'iva_24' && k !== 'iva_21';
    })
    .map(t => ({
      key: t.key ?? '',
      label: t.label ?? '',
      amount: parseMoney(t.amount),
    }));
}

/** Build de TaxItems (se mantiene por compatibilidad con endpoints de percepciones). */
export function buildTaxItemPayload(params: {
  header: IfsMappedInvoice;
  company: string;
  transactionCompany: string | null | undefined;
  baseAmount: number;
  taxAmount: number;
  taxCode: string;          // "IVA_CFxx" o "PIB_COMPRAS"
  taxType: "Tax";           // "Tax"
  taxPercentage: number;    // 27/24/21 para IVA, 0 para percepciones
  deductiblePct: number;    // 100 para IVA, 0 para percepciones
  parentObjkey: string;
  refs: { r2?: string; r3?: string; r4?: string; r5?: string };
}) {
  const {
    header, company, transactionCompany, baseAmount, taxAmount,
    taxCode, taxType, taxPercentage, deductiblePct, parentObjkey, refs,
  } = params;

  const base = Number.isFinite(baseAmount) ? baseAmount : 0;
  const tax = Number.isFinite(taxAmount) ? taxAmount : 0;

  const sourceRef2 = refs.r2 ?? `A${header.InvoiceNo}`;
  const sourceRef3 = refs.r3 ?? header.InvoiceDate;
  const sourceRef4 = refs.r4 ?? (header as any).VendorNo ?? '';
  const sourceRef5 = refs.r5 ?? 'PERCEPCION';

  return {
    ParentObjkey: parentObjkey,
    TaxPercentageEditable: true,
    TaxCurrAmountEditable: true,
    TaxBaseCurrAmountEditable: true,
    NonDedTaxCurrAmtEditable: true,
    TotalTaxCurrAmountEditable: true,
    Transferred: false,

    Company: company,
    TransactionCompany: transactionCompany ?? company,

    SourceRef2: sourceRef2,
    SourceRef3: sourceRef3,
    SourceRef4: sourceRef4,
    SourceRef5: sourceRef5,

    TaxCode: taxCode,
    TaxType: taxType,
    TaxPercentage: taxPercentage,
    DeductiblePercentage: deductiblePct,

    TaxCurrAmount: tax,
    TaxDomAmount: tax,
    TaxParallelAmount: 0,

    TaxBaseCurrAmount: base,
    TaxBaseDomAmount: base,
    TaxBaseParallelAmount: 0,

    NonDedTaxCurrAmount: 0,
    NonDedTaxDomAmount: 0,
    NonDedTaxParallelAmount: 0,

    TotalTaxCurrAmount: tax,
    TotalTaxDomAmount: tax,
    TotalTaxParallelAmount: 0,
  };
}
