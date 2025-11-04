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

/** Tipo de impuesto (no lo usamos porque TaxType debe ser "Tax", pero lo dejamos por claridad) */
export function deriveTaxType(_key: string): "Tax" {
  return "Tax"; // IFS exige fijo "Tax"
}

/** Deducibilidad: IVA 100%, percepciones 0%, iva_0_bucket 0% */
export function deriveDeductiblePct(key: string): number {
  const k = key.toLowerCase();
  if (k.startsWith("iva_") && k !== "iva_0_bucket") return 100; // IVA 27/21/10.5 deducible
  if (k.startsWith("percepciones_")) return 0;                   // percepciones no deducibles
  if (k === "iva_0_bucket") return 0;                            // bucket IVA 0% no deducible
  return 0;
}

/** Construye percepciones a partir del array taxes: IVA explícito + bucket 0 + percepciones_* */
export function buildPerceptions(inv: XtractInvoice): PerceptionItem[] {
  const taxes = extractTaxesArray(inv);
  if (taxes.length === 0) return [];

  // 1) IVA explícito si está (monto en absoluto; se trata como su propio impuesto)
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
        amount: Math.abs(t.amount),   // IVA como valor propio (positivo)
        kind: "vat",
        vatPct: (pct ?? 0),
        vatCode: code,
      });
    }
  }

  // 2) Percepciones explícitas (valor absoluto)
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
  //    Excluimos TODAS las líneas de IVA (iva_*) y TODAS las percepciones (percepciones_*)
  const othersSum = taxes
    .filter(t => {
      const kk = t.key.toLowerCase();
      return !kk.startsWith("iva_") && !kk.startsWith("percepciones_");
    })
    .reduce((acc, t) => acc + t.amount, 0);

  const iva0bucket: PerceptionItem[] = [];
  // Solo crear si la suma no es cero (puede ser negativa)
  if (othersSum !== 0) {
    iva0bucket.push({
      key: "iva_0_bucket",
      label: "Otros conceptos (IVA 0%)",
      amount: Number(othersSum.toFixed(2)), // suma con signo
      kind: "iva0bucket",
      vatPct: 0,
      vatCode: "IVA_CF0",
    });
  }

  // Orden: percepciones explícitas, IVA explícito, y por último el bucket IVA 0
  return [...perceps, ...vats, ...iva0bucket];
}

/** Builder total del payload requerido por TaxItems */
export function buildRequiredTaxItemPayload(args: {
  header: IfsMappedInvoice;
  lineObjkey: string;      // Objkey de la LÍNEA (ManSuppInvoiceItems) - no se usa en el payload final
  srcLineObjkey: string;   // Objkey del SourceLine creado en PASO 1 (va en ParentObjkey y en la URL)
  p: PerceptionItem;       // percepción a postear
}): Record<string, any> {
  const { header, srcLineObjkey, p } = args;

  const company = String(header.Company ?? "").trim();
  const transactionCompany = company;

  const taxCode = p.vatCode ?? mapKeyToTaxCode(p.key, p.vatPct);
  const taxType = "Tax"; // fijo por requerimiento

  const taxPct = typeof p.vatPct === "number" ? p.vatPct : 0;
  const deductiblePct = deriveDeductiblePct(p.key);

  // Base: solo para IVA usamos neto; percepciones y bucket IVA 0 → base 0
  const net = Number(header.NetCurrAmount ?? header.InvActualNetCurrAmt ?? header.ActualNetCurrAmount ?? 0) || 0;

  // Monto "natural" (desde Xtract) de la percepción/IVA
  const naturalAmount = Number((p.amount ?? 0).toFixed(2));

  // ⚖️ REGLA SOLICITADA:
  // - PIB_BACOMPRAS / PIB_CABACOMPRAS / IVA_CF0 → TaxCurrAmount = 0 siempre
  // - IVA solo reporta monto cuando vatPct es 21 o 27; en otros IVA (p.ej., 10.5) = 0
  const forcedZeroCodes = new Set(["PIB_BACOMPRAS", "PIB_CABACOMPRAS", "IVA_CF0"]);
  const isForcedZeroByCode = forcedZeroCodes.has((taxCode || "").toUpperCase());
  const isVat = p.kind === "vat";
  const isVat21or27 = isVat && (p.vatPct === 21 || p.vatPct === 27);

  const taxAmountCurr = (isForcedZeroByCode || (isVat && !isVat21or27)) ? 0 : naturalAmount;

  const baseCurr = isVat ? net : 0;

  const taxAmountDom = taxAmountCurr;
  const taxAmountParallel = 0;

  const baseDom = baseCurr;
  const baseParallel = 0;

  // No deducible:
  // - IVA (100% deducible) → 0
  // - percepciones & iva_0_bucket (0% deducible) → monto completo
  //   (pero si forzamos TaxCurrAmount=0, non-ded también queda 0)
  let nonDedCurr = 0;
  if (deductiblePct === 0) nonDedCurr = taxAmountCurr;

  const totalTaxCurr = taxAmountCurr;
  const totalTaxDom = taxAmountDom;
  const totalTaxParallel = taxAmountParallel;

  const TRUE = true;

  return {
    // 🔑 Claves y "editables"
    ParentObjkey: srcLineObjkey,               // DEBE coincidir con el Objkey en la URL de /TaxItems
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
    TaxCode: taxCode,         // p.ej. PIB_BACOMPRAS, PIB_CABACOMPRAS, IVA_CF27, IVA_CF0
    TaxType: taxType,         // **fijo "Tax"**

    TaxPercentage: taxPct,                    // 27, 21, 10.5, 0...
    DeductiblePercentage: deductiblePct,      // IVA=100 / percepciones e IVA0=0

    // Montos (aplican reglas anteriores)
    TaxCurrAmount: taxAmountCurr,
    TaxDomAmount: taxAmountDom,
    TaxParallelAmount: taxAmountParallel,

    TaxBaseCurrAmount: baseCurr,
    TaxBaseDomAmount: baseDom,
    TaxBaseParallelAmount: baseParallel,

    NonDedTaxCurrAmount: nonDedCurr,
    NonDedTaxDomAmount: nonDedCurr,
    NonDedTaxParallelAmount: 0,

    TotalTaxCurrAmount: totalTaxCurr,
    TotalTaxDomAmount: totalTaxDom,
    TotalTaxParallelAmount: totalTaxParallel,
  };
}
