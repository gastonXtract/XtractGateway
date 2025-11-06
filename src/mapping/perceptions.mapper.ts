// src/mapping/perceptions.mapper.ts
import type { XtractInvoice } from "../domain/xtract.types.js";
import type { IfsMappedInvoice } from "../domain/ifs.type.js";

/** Percepción unificada */
export type PerceptionItem = {
  key: string;         // ej: "percepciones_iibb_bs_as" | "iva_27" | "iva_0_bucket"
  label: string;       // texto legible
  amount: number;      // suma algebraica (puede ser negativo en iva_0_bucket)
  kind: "percepcion" | "vat" | "iva0bucket";
  vatPct?: number;     // solo para VAT
  vatCode?: string;    // ej IVA_CF27 | IVA_CF0
};

const money = (v: any) => {
  if (v === null || v === undefined || v === "") return 0;
  let s = String(v).trim();
  if (!s) return 0;
  // 1.234.567,89 → 1234567.89
  if (/^-?\d{1,3}(\.\d{3})+(,\d+)?$/.test(s)) s = s.replace(/\./g, "").replace(",", ".");
  // 1,234,567.89 → 1234567.89
  if (/^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) s = s.replace(/,/g, "");
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
};

export function extractTaxesArray(inv: XtractInvoice): Array<{ key: string; label: string; amount: number }> {
  const taxes = (inv as any)?.taxes;
  if (!Array.isArray(taxes)) return [];
  return taxes.map(t => ({
    key: String(t?.key ?? "").trim(),
    label: String(t?.label ?? "").trim(),
    amount: money(t?.amount),
  }));
}

/** Regla de TaxCode a partir del key de percepción */
export function mapKeyToTaxCode(key: string, ivaPct?: number): string {
  const k = key.toLowerCase();

  // IVA
  if (k === "iva_27") return "IVA_CF27";
  if (k === "iva_21") return "IVA_CF21";
  if (k === "iva_10_5" || k === "iva_105" || k === "iva_10,5") return "IVA_CF10_5";
  if (k === "iva_0" || k === "iva_0_bucket" || ivaPct === 0) return "IVA_CF0";
  if (k.startsWith("iva_") && typeof ivaPct === "number") return `IVA_CF${String(ivaPct).replace(".", "_")}`;

  // IIBB (percepciones)
  if (k === "percepciones_iibb_bs_as") return "PIB_BACOMPRAS";
  if (k === "percepciones_iibb_caba")  return "PIB_CABACOMPRAS";

  // Fallback genérico
  return "TAX_OTHER";
}

/** Tipo de impuesto (IFS requiere fijo "Tax") */
export function deriveDeductiblePct(key: string): number {
  const k = key.toLowerCase();
  if (k.startsWith("iva_") && k !== "iva_0_bucket") return 100; // IVA 27/21/10.5 deducible
  if (k.startsWith("percepciones_")) return 0;                   // percepciones no deducibles
  if (k === "iva_0_bucket") return 0;                            // bucket IVA 0% no deducible
  return 0;
}

export function deriveTaxType(_key: string): "Tax" {
  return "Tax";
}

/** Construye percepciones a partir del array taxes: IVA explícito + bucket 0 + percepciones_* */
export function buildPerceptions(inv: XtractInvoice): PerceptionItem[] {
  const taxes = extractTaxesArray(inv);
  if (taxes.length === 0) return [];

  // 1) IVA explícito
  const vats: PerceptionItem[] = [];
  for (const t of taxes) {
    const k = t.key.toLowerCase();
    if (k.startsWith("iva_")) {
      const pct =
        k === "iva_27" ? 27 :
        k === "iva_21" ? 21 :
        k.includes("10") ? 10.5 :
        k === "iva_0" ? 0 : undefined;

      const code = mapKeyToTaxCode(k, pct);
      vats.push({
        key: k,
        label: t.label || `IVA ${pct ?? ""}%`,
        amount: Math.abs(t.amount),
        kind: "vat",
        vatPct: (pct ?? 0),
        vatCode: code,
      });
    }
  }

  // 2) Percepciones explícitas
  const perceps: PerceptionItem[] = [];
  for (const t of taxes) {
    const k = t.key.toLowerCase();
    if (k.startsWith("percepciones_")) {
      perceps.push({
        key: k,
        label: t.label || k,
        amount: Math.abs(t.amount),
        kind: "percepcion",
      });
    }
  }

  // 3) IVA 0 bucket: suma ALGEBRAICA de los "otros" conceptos
  const othersSum = taxes
    .filter(t => {
      const kk = t.key.toLowerCase();
      return !kk.startsWith("iva_") && !kk.startsWith("percepciones_");
    })
    .reduce((acc, t) => acc + t.amount, 0);

  const iva0bucket: PerceptionItem[] = [];
  if (othersSum !== 0) {
    iva0bucket.push({
      key: "iva_0_bucket",
      label: "Otros conceptos (IVA 0%)",
      amount: Number(othersSum.toFixed(2)),
      kind: "iva0bucket",
      vatPct: 0,
      vatCode: "IVA_CF0",
    });
  }

  return [...perceps, ...vats, ...iva0bucket];
}

/** Builder total del payload requerido por TaxItems */
export function buildRequiredTaxItemPayload(args: {
  header: IfsMappedInvoice;
  lineObjkey: string;      // Objkey de la LÍNEA (ManSuppInvoiceItems)
  srcLineObjkey: string;   // Objkey del SourceLine (ParentObjkey)
  p: PerceptionItem;
}): Record<string, any> {
  const { header, srcLineObjkey, p } = args;

  const company = String(header.Company ?? "").trim();
  const transactionCompany = company;

  const taxCode = p.vatCode ?? mapKeyToTaxCode(p.key, p.vatPct);
  const taxType = "Tax";

  const taxPct = typeof p.vatPct === "number" ? p.vatPct : 0;
  const deductiblePct = deriveDeductiblePct(p.key);

  // base para IVA = neto; percepciones y bucket IVA 0 → base 0
  const net = Number(header.NetCurrAmount ?? header.InvActualNetCurrAmt ?? header.ActualNetCurrAmount ?? 0) || 0;
  const baseCurr = p.kind === "vat" && (taxPct === 21 || taxPct === 27) ? net : 0;
  const baseDom = baseCurr;
  const baseParallel = 0;

  // monto natural
  const amount = Number((p.amount ?? 0).toFixed(2));

  // Reglas específicas
  const codeU = (taxCode || "").toUpperCase();
  const isIIBB = codeU === "PIB_BACOMPRAS" || codeU === "PIB_CABACOMPRAS";
  const isVat21 = p.kind === "vat" && p.vatPct === 21;
  const isVat27 = p.kind === "vat" && p.vatPct === 27;
  const isVat0  = codeU === "IVA_CF0" || p.kind === "iva0bucket";

  let TaxCurrAmount = 0;
  let TaxDomAmount = 0;
  let TaxParallelAmount = 0;

  let NonDedTaxCurrAmount = 0;
  let NonDedTaxDomAmount = 0;

  let TotalTaxCurrAmount = 0;
  let TotalTaxDomAmount = 0;
  let TotalTaxParallelAmount = 0;

  if (isIIBB) {
    // PIB_* → Solo Total + NonDed = amount; Tax* = 0
    TotalTaxCurrAmount = amount;
    TotalTaxDomAmount = amount;
    TotalTaxParallelAmount = 0;

    NonDedTaxCurrAmount = amount;
    NonDedTaxDomAmount = amount;

    TaxCurrAmount = 0;
    TaxDomAmount = 0;
    TaxParallelAmount = 0;
  } else if (isVat21 || isVat27) {
    // IVA 21/27 → Total, TaxCurr, TaxDom = amount; Parallel = 0; NonDed = 0
    TotalTaxCurrAmount = amount;
    TotalTaxDomAmount = amount;
    TotalTaxParallelAmount = 0;

    TaxCurrAmount = amount;
    TaxDomAmount = amount;
    TaxParallelAmount = 0;

    NonDedTaxCurrAmount = 0;
    NonDedTaxDomAmount = 0;
  } else if (isVat0) {
    // IVA 0 (bucket) → Total y Dom = amount; Parallel = 0; NonDed = amount;
    // ❗ Ajuste solicitado: TaxCurrAmount = 0 (antes era = amount)
    TotalTaxCurrAmount = amount;
    TotalTaxDomAmount = amount;
    TotalTaxParallelAmount = 0;

    TaxCurrAmount = 0;      // ← cambio solicitado
    TaxDomAmount = amount;
    TaxParallelAmount = 0;

    NonDedTaxCurrAmount = amount;
    NonDedTaxDomAmount = amount;
  } else {
    // Otros (p.ej. IVA 10.5 o taxes desconocidos) → conservador
    const taxIsVatButNot21or27 = p.kind === "vat" && !(p.vatPct === 21 || p.vatPct === 27);
    const curr = taxIsVatButNot21or27 ? 0 : amount;

    TaxCurrAmount = curr;
    TaxDomAmount = curr;
    TaxParallelAmount = 0;

    TotalTaxCurrAmount = curr;
    TotalTaxDomAmount = curr;
    TotalTaxParallelAmount = 0;

    NonDedTaxCurrAmount = deductiblePct === 0 ? curr : 0;
    NonDedTaxDomAmount = deductiblePct === 0 ? curr : 0;
  }

  const TRUE = true;

  return {
    ParentObjkey: srcLineObjkey, // DEBE coincidir con la URL
    TaxPercentageEditable: TRUE,
    TaxCurrAmountEditable: TRUE,
    TaxBaseCurrAmountEditable: TRUE,
    NonDedTaxCurrAmtEditable: TRUE,
    TotalTaxCurrAmountEditable: TRUE,
    Transferred: false,

    Company: company,
    TransactionCompany: transactionCompany,

    // Ajustables si tu planilla mapea algo específico:
    SourceRef2: "*",
    SourceRef3: "*",
    SourceRef4: "*",
    SourceRef5: "*",

    // Impuesto
    TaxCode: taxCode,
    TaxType: taxType,

    TaxPercentage: taxPct,
    DeductiblePercentage: deductiblePct,

    // Montos (según reglas)
    TaxCurrAmount,
    TaxDomAmount,
    TaxParallelAmount,

    TaxBaseCurrAmount: baseCurr,
    TaxBaseDomAmount: baseDom,
    TaxBaseParallelAmount: baseParallel,

    NonDedTaxCurrAmount,
    NonDedTaxDomAmount,
    NonDedTaxParallelAmount: 0,

    TotalTaxCurrAmount,
    TotalTaxDomAmount,
    TotalTaxParallelAmount,
  };
}
