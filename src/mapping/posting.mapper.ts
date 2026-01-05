// src/mapping/posting.mapper.ts
import type { IfsMappedInvoice } from "../domain/ifs.type.js";
import type { XtractInvoice } from "../domain/xtract.types.js";

// ───────────────────────────────────────────────────────────────────────────────
// Helpers
// ───────────────────────────────────────────────────────────────────────────────
function toDecimalStrFloor(
  n: number | string | undefined | null,
  decimals = 4
): string {
  const x = typeof n === "string" ? Number(n) : Number(n ?? 0);
  if (!Number.isFinite(x)) return "0";
  if (decimals <= 0) return Math.trunc(x).toString();
  const factor = Math.pow(10, decimals);
  const floored =
    x >= 0 ? Math.floor(x * factor) / factor : Math.ceil(x * factor) / factor;
  let s = floored.toFixed(decimals);
  s = s.replace(/\.?0+$/, "");
  return s === "" ? "0" : s;
}

function money(raw: unknown): number {
  if (raw === null || raw === undefined) return 0;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : 0;
  let s = String(raw).trim();
  if (!s) return 0;
  if (/^-?\d{1,3}(\.\d{3})+(,\d+)?$/.test(s))
    s = s.replace(/\./g, "").replace(",", ".");
  else if (/^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) s = s.replace(/,/g, "");
  else if (s.includes(",") && !s.includes(".")) s = s.replace(",", ".");
  const n = Number(s.replace(/\s/g, ""));
  return Number.isFinite(n) ? n : 0;
}

// Una sola imputación “genérica” (factura / proveedor)
function getFirstImputations(inv: XtractInvoice): any {
  const norm = (v: any) =>
    Array.isArray(v)
      ? (v[0] ?? undefined)
      : typeof v === "object"
        ? v
        : undefined;

  return (
    norm((inv as any).imputations) ??
    norm((inv as any)?.provider?.imputations) ??
    {}
  );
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
  const taxes: TaxEntry[] = Array.isArray((inv as any)?.taxes)
    ? ((inv as any).taxes as TaxEntry[])
    : [];
  const keys = new Set(["percepciones_iibb_caba", "percepciones_iibb_bs_as"]);
  let total = 0;
  for (const t of taxes) {
    const k = String(t?.key ?? "")
      .toLowerCase()
      .replace(/\s+/g, "");
    if (keys.has(k)) total += money(t?.amount ?? 0);
  }
  return Math.round(total * 100) / 100;
}

// IVA_CF0 compuesto: suma impuestos no percepción y no IVA 21/27
function getCompositeIvaCf0Amount(inv: XtractInvoice): number {
  const taxes: TaxEntry[] = Array.isArray((inv as any)?.taxes)
    ? ((inv as any).taxes as TaxEntry[])
    : [];
  let total = 0;
  for (const t of taxes) {
    const k = String(t?.key ?? "")
      .trim()
      .toLowerCase()
      .replace(/\s+/g, "");
    const isPerception = k.startsWith("percepciones");
    const isVat21or27 =
      k === "iva_21" ||
      k === "iva21" ||
      k === "iva%21" ||
      k === "iva_27" ||
      k === "iva27" ||
      k === "iva%27";

    if (!isPerception && !isVat21or27) {
      total += money(t?.amount ?? 0);
    }
  }
  return Math.round(total * 100) / 100;
}

function hasVat0(inv: XtractInvoice): boolean {
  const taxes: TaxEntry[] = Array.isArray((inv as any)?.taxes)
    ? ((inv as any).taxes as TaxEntry[])
    : [];
  return taxes.some((t) => {
    const k = String(t?.key ?? "")
      .trim()
      .toLowerCase()
      .replace(/\s+/g, "");
    return (
      k === "iva_0" ||
      k === "iva0" ||
      k === "ivacf0" ||
      k === "iva_cf0" ||
      k === "iva%0"
    );
  });
}

function hasVat21or27(inv: XtractInvoice): boolean {
  const taxes: TaxEntry[] = Array.isArray((inv as any)?.taxes)
    ? ((inv as any).taxes as TaxEntry[])
    : [];
  return taxes.some((t) => {
    const k = String(t?.key ?? "")
      .trim()
      .toLowerCase()
      .replace(/\s+/g, "");
    return (
      k === "iva_21" ||
      k === "iva21" ||
      k === "iva%21" ||
      k === "iva_27" ||
      k === "iva27" ||
      k === "iva%27"
    );
  });
}

function norm(s?: string | null) {
  return String(s ?? "")
    .replace(/[\s_]+/g, "")
    .toUpperCase();
}

// Busca producto que matchee imputaciones y monto
function getProductDescriptionForImps(
  inv: XtractInvoice,
  imps: any,
  itemAmount?: number
): string {
  const products: any[] = Array.isArray((inv as any).products)
    ? ((inv as any).products as any[])
    : [];

  if (!products.length || itemAmount === undefined) return "";

  const targetAmount = money(itemAmount);

  const matched = products.find((p) => {
    const pImps = p.imputations || {};
    return (
      money(p.amount) === targetAmount &&
      String(pImps.auxiliar1 ?? "") === String(imps.auxiliar1 ?? "") &&
      String(pImps.auxiliar2 ?? "") === String(imps.auxiliar2 ?? "") &&
      String(pImps.auxiliar3 ?? "") === String(imps.auxiliar3 ?? "") &&
      String(pImps.countable_account ?? "") ===
        String(imps.countable_account ?? "")
    );
  });

  return (matched?.description ?? "").toString().trim();
}

// ───────────────────────────────────────────────────────────────────────────────
// Tipo principal de línea contable
// ───────────────────────────────────────────────────────────────────────────────

export type PostingBody = {
  ParentObjkey?: string;  // usado en postings virtuales
  InvoiceId?: string;     // usado SOLO en la línea de redondeo FINAL

  Company: string;
  CodeA: string;
  CodeB: string;
  CodeC: string;
  Identity: string;
  PartyType: "Supplier";
  OptionalCode?: string;

  CurrAmount: string;
  DomAmount: string;
  ThirdAmount: string;
  DomAmountDebit: string;
  ThirdAmountDebit: string;
  NetCurrAmount: string;
  NonDeductTaxCurrAmount: string;

  Text: string;
  PostingType: "MANUAL";
  VoucherType: "I";
  VoucherDate: string;
  UserGroup: "CONTABILIDAD";
  Reference: "MANUAL";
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
// Builder principal (línea normal)
// ───────────────────────────────────────────────────────────────────────────────

export function buildAccountingPostingBody(params: {
  objkey: string;
  header: IfsMappedInvoice;
  inv: XtractInvoice;
  optionalVatCode?: string;
  itemAmount?: number;
  itemImputations?: any;
  lineRef?: string;
}): PostingBody {
  const {
    objkey,
    header,
    inv,
    optionalVatCode,
    itemAmount,
    itemImputations,
    lineRef,
  } = params;

  const imps: any = itemImputations ?? getFirstImputations(inv);

  const company = String(imps.auxiliar3 ?? header.Company ?? "").trim();
  const codeA = String(imps.countable_account ?? "").trim();
  const codeB = String(imps.auxiliar1 ?? "").trim();
  const codeC = String(imps.auxiliar2 ?? "").trim();
  const identity = String(imps.auxiliar6 ?? header.Identity ?? "").trim();

  const subtotal = getSubtotalSinIva(inv);
  const totalSinIva = getTotalSinIva(inv);
  const iibbSum = sumIibbPerceptions(inv);
  const ivaCf0Composite = getCompositeIvaCf0Amount(inv);

  const aux4 = String((inv as any)?.imputations?.auxiliar4 ?? "").trim();
  const isCompIntLnm = norm(aux4) === "COMPINTLNM";
  const totalFactura = money((inv as any)?.total_amount ?? 0);

  const hasItemAmount =
    typeof itemAmount === "number" &&
    Number.isFinite(itemAmount) &&
    itemAmount !== 0;

  const hasOC = !!(inv as any).orden_de_compra;

  const composeTextWithNcf = (base: string): string => {
    const ncf = (header as any).NcfReference?.toString().trim() ?? "";
    if (hasOC && ncf) {
      if (base) return `${base} - ${ncf}`;
      return ncf;
    }
    return base || "SIN_REFERENCIA";
  };

  // Línea por producto
  if (hasItemAmount) {
    const baseStr = toDecimalStrFloor(itemAmount!, 4);

    const productDescription =
      getProductDescriptionForImps(inv, imps, itemAmount) || "";
    const infoContableText = String(imps.auxiliar7 ?? "")
      .toString()
      .trim();

    let baseText =
      productDescription ||
      infoContableText ||
      (header as any).NcfReference?.toString().trim() ||
      (inv as any).provider_business_name?.toString().trim() ||
      (inv as any).client_business_name?.toString().trim() ||
      "";

    const text = composeTextWithNcf(baseText);

    const body: PostingBody = {
      ParentObjkey: objkey,
      Company: company,
      CodeA: codeA,
      CodeB: codeB,
      CodeC: codeC,
      Identity: identity,
      PartyType: "Supplier",
      ...(optionalVatCode ? { OptionalCode: optionalVatCode } : {}),
      CurrAmount: baseStr,
      DomAmount: baseStr,
      ThirdAmount: "0",
      DomAmountDebit: baseStr,
      ThirdAmountDebit: "0",
      NetCurrAmount: baseStr,
      NonDeductTaxCurrAmount: "0",
      Text: text,
      PostingType: "MANUAL",
      VoucherType: "I",
      VoucherDate: (header as any).InvoiceDate,
      UserGroup: "CONTABILIDAD",
      Reference: "MANUAL",
      VoucherCompany: company,
      AddInternal: false,
      LineRef: "1", //lineRef ?? "1",
      CurrCode: (header as any).Currency,
      CurrRate: "1",
      DivFactor: "1",
      ParallelCurrRate: toDecimalStrFloor(
        (header as any).ParallelCurrRate ?? 0,
        4
      ),
      ParallelDivFactor: toDecimalStrFloor(
        (header as any).ParallelDivFactor ?? 1,
        4
      ),
      RequiredString: "S;S;S;S;S;S;S;S;S;K;K;K;N;",
    };

    return body;
  }

  // Modo global (sin producto) – textos
  const infoContableText = String(imps.auxiliar7 ?? "")
    .toString()
    .trim();

  let baseGlobalText =
    infoContableText ||
    (header as any).NcfReference?.toString().trim() ||
    (inv as any).provider_business_name?.toString().trim() ||
    (inv as any).client_business_name?.toString().trim() ||
    "";

  const globalText = composeTextWithNcf(baseGlobalText);

  // SIN percepciones
  if (iibbSum === 0) {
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
      PartyType: "Supplier",
      ...(optionalVatCode ? { OptionalCode: optionalVatCode } : {}),
      CurrAmount: baseStr,
      DomAmount: baseStr,
      ThirdAmount: "0",
      DomAmountDebit: baseStr,
      ThirdAmountDebit: "0",
      NetCurrAmount: toDecimalStrFloor(totalSinIva, 4),
      NonDeductTaxCurrAmount: "0",
      Text: globalText,
      PostingType: "MANUAL",
      VoucherType: "I",
      VoucherDate: (header as any).InvoiceDate,
      UserGroup: "CONTABILIDAD",
      Reference: "MANUAL",
      VoucherCompany: company,
      AddInternal: false,
      LineRef: "1", //lineRef ?? "1",
      CurrCode: (header as any).Currency,
      CurrRate: "1",
      DivFactor: "1",
      ParallelCurrRate: toDecimalStrFloor(
        (header as any).ParallelCurrRate ?? 0,
        4
      ),
      ParallelDivFactor: toDecimalStrFloor(
        (header as any).ParallelDivFactor ?? 1,
        4
      ),
      RequiredString: "S;S;S;S;S;S;S;S;S;K;K;K;N;",
    };

    if (isCompIntLnm) {
      body.NetCurrAmount = toDecimalStrFloor(totalFactura, 4);
    }
    return body;
  }

  // CON percepciones
  let baseForAmounts = subtotal + iibbSum;
  if (ivaCf0Composite !== 0) baseForAmounts += ivaCf0Composite;
  const baseStr = toDecimalStrFloor(baseForAmounts, 4);

  const body: PostingBody = {
    ParentObjkey: objkey,
    Company: company,
    CodeA: codeA,
    CodeB: codeB,
    CodeC: codeC,
    Identity: identity,
    PartyType: "Supplier",
    ...(optionalVatCode ? { OptionalCode: optionalVatCode } : {}),
    CurrAmount: baseStr,
    DomAmount: baseStr,
    ThirdAmount: "0",
    DomAmountDebit: baseStr,
    ThirdAmountDebit: "0",
    NetCurrAmount: toDecimalStrFloor(totalSinIva, 4),
    NonDeductTaxCurrAmount: toDecimalStrFloor(iibbSum, 4),
    Text: globalText,
    PostingType: "MANUAL",
    VoucherType: "I",
    VoucherDate: (header as any).InvoiceDate,
    UserGroup: "CONTABILIDAD",
    Reference: "MANUAL",
    VoucherCompany: company,
    AddInternal: false,
    LineRef: "1", //lineRef ?? "1",
    CurrCode: (header as any).Currency,
    CurrRate: "1",
    DivFactor: "1",
    ParallelCurrRate: toDecimalStrFloor(
      (header as any).ParallelCurrRate ?? 0,
      4
    ),
    ParallelDivFactor: toDecimalStrFloor(
      (header as any).ParallelDivFactor ?? 1,
      4
    ),
    RequiredString: "S;S;S;S;S;S;S;S;S;K;K;K;N;",
  };

  if (isCompIntLnm) {
    body.NetCurrAmount = toDecimalStrFloor(totalFactura, 4);
    body.CurrAmount = toDecimalStrFloor(totalFactura, 4);
    body.DomAmount = toDecimalStrFloor(totalFactura, 4);
    body.DomAmountDebit = toDecimalStrFloor(totalFactura, 4);
    body.NonDeductTaxCurrAmount = toDecimalStrFloor(totalFactura, 4);
  }
  return body;
}

// ───────────────────────────────────────────────────────────────────────────────
// NUEVO: builder específico para línea de REDONDEO
// (el InvoiceId se setea afuera, en el use-case, como string)
// ───────────────────────────────────────────────────────────────────────────────

export function buildRoundingPostingBody(params: {
  objkey: string;
  header: IfsMappedInvoice;
  inv: XtractInvoice;
  diff: number;
  lineRef?: string;
}): PostingBody {
  const { header, inv, diff, lineRef } = params;

  const imps: any = getFirstImputations(inv);

  const company = String(
    imps.auxiliar3 ?? (header as any).Company ?? ""
  ).trim();
  const codeA = String(imps.countable_account ?? "").trim();
  const codeB = String(imps.auxiliar1 ?? "").trim();
  const codeC = String(imps.auxiliar2 ?? "").trim();
  const identity = String(
    imps.auxiliar6 ?? (header as any).Identity ?? ""
  ).trim();

  const amount = diff === 0 ? 0 : -diff;
  const amountStr = toDecimalStrFloor(amount, 4);

  const infoContableText = String(imps.auxiliar7 ?? "")
    .toString()
    .trim();
  let baseText =
    infoContableText ||
    (header as any).NcfReference?.toString().trim() ||
    (inv as any).provider_business_name?.toString().trim() ||
    (inv as any).client_business_name?.toString().trim() ||
    "";

  if (!baseText) baseText = "AJUSTE REDONDEO";

  const body: PostingBody = {
    // Importante: no enviamos ParentObjkey en la línea de redondeo
    Company: company,
    CodeA: codeA,
    CodeB: codeB,
    CodeC: codeC,
    Identity: identity,
    PartyType: "Supplier",

    CurrAmount: amountStr,
    DomAmount: amountStr,
    ThirdAmount: "0",
    DomAmountDebit: amountStr,
    ThirdAmountDebit: "0",
    NetCurrAmount: amountStr,
    NonDeductTaxCurrAmount: "0",

    Text: baseText,
    PostingType: "MANUAL",
    VoucherType: "I",
    VoucherDate: (header as any).InvoiceDate,
    UserGroup: "CONTABILIDAD",
    Reference: "MANUAL",
    VoucherCompany: company,
    AddInternal: false,
    LineRef: "1", //lineRef ?? "1",
    CurrCode: (header as any).Currency,
    CurrRate: "1",
    DivFactor: "1",
    ParallelCurrRate: toDecimalStrFloor(
      (header as any).ParallelCurrRate ?? 0,
      4
    ),
    ParallelDivFactor: toDecimalStrFloor(
      (header as any).ParallelDivFactor ?? 1,
      4
    ),
    RequiredString: "S;S;S;S;S;S;S;S;S;K;K;K;N;",
  };

  // OJO: InvoiceId se setea luego en createRoundingPostingLine()
  return body;
}
