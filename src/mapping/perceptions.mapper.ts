// src/mapping/perceptions.mapper.ts
import type { XtractInvoice } from "../domain/xtract.types.js";
import type { IfsMappedInvoice } from "../domain/ifs.type.js";

/** Percepción / impuesto unificado */
export type PerceptionItem = {
  key: string; // ej: "percepciones_iibb_bs_as" | "iva_27" | "iva_0_bucket" | "percepcion_iva"
  label: string; // texto legible
  amount: number; // suma algebraica (puede ser negativo en iva_0_bucket)
  kind: "percepcion" | "vat" | "iva0bucket";
  vatPct?: number; // solo para VAT
  vatCode?: string; // ej IVA_CF27 | IVA_CF0 | PERC_IVA3
};

const money = (v: any) => {
  if (v === null || v === undefined || v === "") return 0;
  let s = String(v).trim();
  if (!s) return 0;
  // 1.234.567,89 → 1234567.89
  if (/^-?\d{1,3}(\.\d{3})+(,\d+)?$/.test(s))
    s = s.replace(/\./g, "").replace(",", ".");
  // 1,234,567.89 → 1234567.89
  if (/^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) s = s.replace(/,/g, "");
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
};

const norm = (s?: string) =>
  String(s ?? "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "");

/** Normaliza separadores para poder buscar prefijos sin depender de _ / - / espacios */
const normalizeSeparators = (s?: string) => norm(s).replace(/[\s_-]+/g, "_");

/** ¿Es una Percepción IVA? (key o label) */
const isPercepcionIva = (key?: string, label?: string) => {
  const nk = normalizeSeparators(key);
  const nl = normalizeSeparators(label);
  // Claves tipo: "percepcion_iva", "percepcion_iva_rg_2048", etc.
  if (nk.startsWith("percepcion_iva")) return true;
  // Labels tipo: "Percepción IVA", "Percepcion IVA RG 2048", etc.
  if (nl.startsWith("percepcion_iva")) return true;
  // Compat: algunos podrían venir como "percepciones_iva" en label
  if (nl.startsWith("percepciones_iva")) return true;
  return false;
};

export function extractTaxesArray(
  inv: XtractInvoice
): Array<{ key: string; label: string; amount: number }> {
  const taxes = (inv as any)?.taxes;
  if (!Array.isArray(taxes)) return [];
  return taxes.map((t) => ({
    key: String(t?.key ?? "").trim(),
    label: String(t?.label ?? "").trim(),
    amount: money(t?.amount),
  }));
}

/** Regla de TaxCode a partir del key de percepción */
export function mapKeyToTaxCode(key: string, ivaPct?: number): string {
  const k = norm(key);

  // IVA (VAT)
  if (k === "iva_27") return "IVA_CF27";
  if (k === "iva_21") return "IVA_CF21";
  if (k === "iva_10_5" || k === "iva_105" || k === "iva_10,5")
    return "IVA_CF10.5";
  if (k === "iva_0" || k === "iva_0_bucket" || ivaPct === 0) return "IVA_CF0";
  if (k.startsWith("iva_") && typeof ivaPct === "number") {
    // fallback genérico de IVA → tratamos como IVA 0 si no matchea ninguno conocido
    return "IVA_CF0";
  }

  // IIBB (percepciones)
  if (k === "percepciones_iibb_bs_as") return "PIB_BACOMPRAS";
  if (k === "percepciones_iibb_caba") return "PIB_CABACOMPRAS";

  // NUEVO: percepcion_iibb_arba → también PIB_BACOMPRAS
  if (k === "percepcion_iibb_arba") return "PIB_BACOMPRAS";

  // Percepción IVA específica: aceptamos prefijos tipo "percepcion_iva_*"
  if (normalizeSeparators(key).startsWith("percepcion_iva")) return "PERC_IVA3";

  // ⚠️ Fallback genérico: en este flujo NO queremos TAX_OTHER, usamos IVA_CF0
  return "IVA_CF0";
}

/** Porcentaje deducible (IFS) a partir del key */
export function deriveDeductiblePct(key: string): number {
  const k = norm(key);
  if (k.startsWith("iva_") && k !== "iva_0_bucket") return 100; // IVA 27/21/10.5 deducible
  if (k.startsWith("percepciones_")) return 0; // percepciones no deducibles
  if (normalizeSeparators(key).startsWith("percepcion_iva")) return 0; // Percepción IVA no deducible
  if (k === "iva_0_bucket") return 0; // bucket IVA 0% no deducible
  return 0;
}

export function deriveTaxType(_key: string): "Tax" {
  return "Tax";
}

/** Construye percepciones a partir del array taxes: IVA explícito + bucket 0 + percepciones_* + Percepción IVA */
export function buildPerceptions(inv: XtractInvoice): PerceptionItem[] {
  const taxes = extractTaxesArray(inv);
  if (taxes.length === 0) return [];

  // 1) IVA explícito
  const vats: PerceptionItem[] = [];
  for (const t of taxes) {
    const k = norm(t.key);
    if (k.startsWith("iva_")) {
      const pct =
        k === "iva_27"
          ? 27
          : k === "iva_21"
            ? 21
            : k.includes("10")
              ? 10.5
              : k === "iva_0"
                ? 0
                : undefined;

      const code = mapKeyToTaxCode(k, pct);
      vats.push({
        key: k,
        label: t.label || `IVA ${pct ?? ""}%`,
        amount: Math.abs(t.amount),
        kind: "vat",
        vatPct: pct ?? 0,
        vatCode: code,
      });
    }
  }

  // 2) Percepciones explícitas (IIBB, etc.) + Percepción IVA
  const perceps: PerceptionItem[] = [];
  for (const t of taxes) {
    const k = norm(t.key);

    const percIva = isPercepcionIva(t.key, t.label);

    // NUEVO:
    // - seguimos tomando "percepciones_*" como percepciones
    // - además, tratamos cualquier "percepcion_iibb_*" (ej: percepcion_iibb_arba) como percepción IIBB
    const isIibbPerception = k.startsWith("percepcion_iibb");

    if (k.startsWith("percepciones_") || percIva || isIibbPerception) {
      const base = {
        key: percIva ? "percepcion_iva" : k,
        label:
          t.label ||
          (percIva
            ? "Percepción IVA"
            : isIibbPerception
              ? "Percepción IIBB"
              : k),
        amount: Math.abs(t.amount),
        kind: "percepcion" as const,
      };
      perceps.push(percIva ? { ...base, vatCode: "PERC_IVA3" } : base);
    }
  }

  // 3) IVA 0 bucket: suma ALGEBRAICA de los "otros" conceptos
  const othersSum = taxes
    .filter((t) => {
      const kk = norm(t.key);
      const isPercIva = isPercepcionIva(t.key, t.label);
      const isIibbPerception = kk.startsWith("percepcion_iibb");
      // Excluir IVA_* y percepciones (incluye Percepción IVA + percepcion_iibb_*)
      return (
        !kk.startsWith("iva_") &&
        !kk.startsWith("percepciones_") &&
        !isPercIva &&
        !isIibbPerception
      );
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
  lineObjkey: string; // Objkey de la LÍNEA (ManSuppInvoiceItems)
  srcLineObjkey: string; // Objkey del SourceLine (ParentObjkey)
  p: PerceptionItem;
}): Record<string, any> {
  const { header, srcLineObjkey, p } = args;

  const company = String(header.Company ?? "").trim();
  const transactionCompany = company;

  let taxCode = p.vatCode ?? mapKeyToTaxCode(p.key, p.vatPct);
  const taxType = "Tax";

  if (!taxCode || taxCode.toUpperCase() === "TAX_OTHER") {
    taxCode = "IVA_CF0";
  }
  if (taxCode.toUpperCase() === "IVA_CF10_5") {
    taxCode = "IVA_CF10.5";
  }

  const taxPct = typeof p.vatPct === "number" ? p.vatPct : 0;
  const deductiblePct = deriveDeductiblePct(p.key);

  const net =
    Number(
      header.NetCurrAmount ??
        header.InvActualNetCurrAmt ??
        header.ActualNetCurrAmount ??
        0
    ) || 0;

  const baseCurr =
    p.kind === "vat" && (taxPct === 21 || taxPct === 27) ? net : 0;
  const baseDom = baseCurr;
  const baseParallel = 0;

  const amount = Number((p.amount ?? 0).toFixed(2));
  const codeU = (taxCode || "").toUpperCase();

  // === FLAGS ESPECÍFICOS ===
  const isIIBB = codeU === "PIB_BACOMPRAS" || codeU === "PIB_CABACOMPRAS";

  const isPercIva = codeU === "PERC_IVA3";

  const isVat21 = codeU === "IVA_CF21" || (p.kind === "vat" && p.vatPct === 21);

  const isVat27 = codeU === "IVA_CF27" || (p.kind === "vat" && p.vatPct === 27);

  const isVat105 =
    codeU === "IVA_CF10.5" || (p.kind === "vat" && p.vatPct === 10.5);

  const isVat0 = codeU === "IVA_CF0" || p.kind === "iva0bucket";

  let TaxCurrAmount = 0;
  let TaxDomAmount = 0;
  let TaxParallelAmount = 0;

  let NonDedTaxCurrAmount = 0;
  let NonDedTaxDomAmount = 0;

  let TotalTaxCurrAmount = 0;
  let TotalTaxDomAmount = 0;
  let TotalTaxParallelAmount = 0;

  // ===================== REGLAS =====================

  if (isIIBB || isPercIva) {
    // PIB_BACOMPRAS / PIB_CABACOMPRAS / PERC_IVA3
    TotalTaxCurrAmount = amount;
    TotalTaxDomAmount = amount;
    TotalTaxParallelAmount = 0;

    TaxCurrAmount = amount;
    TaxDomAmount = amount;
    TaxParallelAmount = 0;

    NonDedTaxCurrAmount = 0;
    NonDedTaxDomAmount = amount;
  } else if (isVat21 || isVat27 || isVat105) {
    TotalTaxCurrAmount = amount;
    TotalTaxDomAmount = amount;
    TotalTaxParallelAmount = 0;

    TaxCurrAmount = amount;
    TaxDomAmount = amount;
    TaxParallelAmount = 0;

    NonDedTaxCurrAmount = 0;
    NonDedTaxDomAmount = 0;
  } else if (isVat0) {
    TotalTaxCurrAmount = amount;
    TotalTaxDomAmount = amount;
    TotalTaxParallelAmount = 0;

    TaxCurrAmount = amount;
    TaxDomAmount = amount;
    TaxParallelAmount = 0;

    NonDedTaxCurrAmount = 0;
    NonDedTaxDomAmount = amount;
  } else {
    const curr = amount;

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

  const payload: Record<string, any> = {
    ParentObjkey: srcLineObjkey,
    TaxPercentageEditable: TRUE,
    TaxCurrAmountEditable: TRUE,
    TaxBaseCurrAmountEditable: TRUE,
    NonDedTaxCurrAmtEditable: TRUE,
    TotalTaxCurrAmountEditable: TRUE,
    Transferred: false,

    Company: company,
    TransactionCompany: transactionCompany,

    SourceRef2: "*",
    SourceRef3: "*",
    SourceRef4: "*",
    SourceRef5: "*",

    TaxCode: taxCode,
    TaxType: taxType,

    TaxPercentage: taxPct,
    DeductiblePercentage: deductiblePct,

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

  // 🔧 Ajuste pedido:
  // Si el impuesto es PIB_BACOMPRAS o PIB_CABACOMPRAS,
  // NO enviar TaxParallelAmount ni TotalTaxParallelAmount en el JSON.
  if (isIIBB) {
    delete payload.TaxParallelAmount;
    delete payload.TotalTaxParallelAmount;
  }

  return payload;
}
