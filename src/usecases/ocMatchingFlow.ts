// src/usecases/ocMatchingFlow.ts
import { logger } from "../utils/logger.js";
import type { IfsMappedInvoice } from "../domain/ifs.type.js";
import type { XtractInvoice } from "../domain/xtract.types.js";
import {
  sendDataToPurchase,
  createMatchingHeader,
  getMatchingLines,
  setMatchedInfo,
  createPostingsForMatch,
  getReceiptReferenceByRemito,
} from "../services/ifs/purchaseOrderMatchingClient.js";

/* ───────────────── helpers ───────────────── */

const toNumber = (n: any): number => {
  if (n === null || n === undefined || n === "") return 0;
  const s = typeof n === "string" ? n.replace(",", ".") : String(n);
  const v = Number(s);
  return Number.isFinite(v) ? v : 0;
};

const round2 = (n: number) => Math.round(n * 100) / 100;

const getSubtotalSinIva = (inv: XtractInvoice): number =>
  toNumber(inv?.extras?.subtotal_sin_iva ?? 0);

const getOC = (inv: XtractInvoice): string =>
  String(
    (inv as any)?.orden_de_compra ??
      (inv as any)?.extras?.orden_de_compra ??
      ""
  )
    .trim()
    .replace(/\D+/g, "")
    .replace(/^0+/, "");

type MatchResult =
  | { ok: true; line: any }
  | { ok: false; reason: "PRICE_MISMATCH" | "QTY_MISMATCH" | "NO_MATCH" };

function matchProductToLine(
  product: any,
  lines: any[],
  usedIdx: Set<number>
): MatchResult {
  const qty = toNumber(product.quantity);
  const price = round2(toNumber(product.unit_amount));

  for (let i = 0; i < lines.length; i++) {
    if (usedIdx.has(i)) continue;
    const l = lines[i];

    const lQty = toNumber(l.ReceiptQty);
    const lPrice = round2(toNumber(l.FbuyUnitPrice));

    const qtyOk = qty === lQty;
    const priceOk = price === lPrice;

    if (qtyOk && priceOk) {
      usedIdx.add(i);
      return { ok: true, line: l };
    }

    if (qtyOk && !priceOk) {
      return { ok: false, reason: "PRICE_MISMATCH" };
    }

    if (!qtyOk && priceOk) {
      return { ok: false, reason: "QTY_MISMATCH" };
    }
  }

  return { ok: false, reason: "NO_MATCH" };
}

/* ───────────────── main flow ───────────────── */

export async function runOcMatchingFlow(args: {
  header: IfsMappedInvoice;
  inv: XtractInvoice;
  invoiceIdValue: number;
}) {
  const { header, inv, invoiceIdValue } = args;

  const company = String(header.Company ?? "").trim();
  const identity = String(header.Identity ?? "").trim();
  const invoiceNo = String(header.InvoiceNo ?? "").trim();
  const currency = String(inv.currency ?? header.Currency ?? "ARS").trim();
  const seriesId = String(header.SeriesId ?? "").trim();
  const oc = getOC(inv);

  if (!company || !invoiceIdValue || !oc) {
    throw new Error("Datos mínimos faltantes para conciliación por OC");
  }

  const remito =
    String((inv as any)?.extras?.remito ?? (inv as any)?.remito ?? "").trim();

  const receiptReference = await getReceiptReferenceByRemito(remito);

  const net = getSubtotalSinIva(inv);
  const voucherDate = String(header.InvoiceDate ?? "").trim();

  await sendDataToPurchase({
    Company: company,
    InvoiceId: invoiceIdValue,
    CurrencyRate: 1,
    DivFactor: 1,
    NetCurrAmount: net,
    ItemId: 1,
    ProposalExist: "FALSE",
  });

  const mh = await createMatchingHeader({
    UpdatePurchasePrice: false,
    Supplier: identity,
    InvoiceNo: invoiceNo,
    Currency: currency,
    InvoiceAmount: net,
    NonDeductibleTaxAmount: 0,
    NonDedTaxDomAmt: 0,
    OrderNumbers: oc,
    AccCompany: company,
    IsPostingProposal: "FALSE",
    SupplierCorrespond: "ONLY_MATCH_CORRESPONDING",
    CompanyCorrespond: "ONLY_MATCH_COMP_CORRESPOND",
    InvoiceId: invoiceIdValue,
    SeriesId: seriesId || "FAP",
    InvoiceCurrencyRate: 1,
    ConversionFactor: 1,
    OrgInvoiceCurrencyRate: 1,
    OrgConversionFactor: 1,
    VoucherDate: voucherDate,
    PreMatchedAmount: 0,
    RowCount: 1,
    ItemId: 1,
  });

  const parentObjkey = mh.objkey;
  if (!parentObjkey) throw new Error("MatchingHeader no devolvió Objkey");

  const ml = await getMatchingLines({
    ParentObjkey: parentObjkey,
    ShowAll: "FALSE",
    OrderNo: oc,
    Supplier: identity,
    IsPostingProposal: "FALSE",
    Currency: currency,
    InvoiceCurrencyRate: 1,
    ConversionFactor: 1,
    VoucherDate: voucherDate,
    CurrencyRounding: 2,
    NetAmount: net,
    NonDeductibleTaxAmount: 0,
    NonDedTaxDomAmt: 0,
    InvoiceId: invoiceIdValue,
    AccCompany: company,
    CompanyCorrespond: "ONLY_MATCH_COMP_CORRESPOND",
    SupplierCorrespond: "ONLY_MATCH_CORRESPONDING",
    RowCount: 1,
    ReceiptReferences: receiptReference,
  });

  const lines = ml.valueArray ?? [];
  if (!lines.length) {
    const err: any = new Error("No tiene OC para conciliar en IFS");
    err.code = "NO_MATCHING_LINES";
    throw err;
  }

  const products = Array.isArray((inv as any).products)
    ? (inv as any).products
    : [];

  const usedIdx = new Set<number>();
  const matchedLines: any[] = [];

  for (const p of products) {
    const res = matchProductToLine(p, lines, usedIdx);

    if (!res.ok) {
      const err: any = new Error();
      if (res.reason === "PRICE_MISMATCH") {
        err.message = "Coincide Remito, No coincide el precio y si coincide la cantidad";
        err.code = "PRICE_MISMATCH";
      } else if (res.reason === "QTY_MISMATCH") {
        err.message = "Coincide Remito, No coincide la cantidad y si coincide el precio";
        err.code = "QTY_MISMATCH";
      } else {
        err.message = "No se encontró línea de OC para conciliar";
        err.code = "NO_MATCHING_LINES";
      }
      throw err;
    }

    matchedLines.push(res.line);
  }

  let matchedCount = 0;

  for (const l of matchedLines) {
    const r = await setMatchedInfo({
      MatchingRecInfo: {
        ParentObjkey: parentObjkey,
        OrderNo: String(l.OrderNo),
        LineNo: String(l.LineNo),
        ReleaseNo: String(l.ReleaseNo),
        ReceiptNo: Number(l.ReceiptNo),
        PartNo: String(l.PartNo ?? ""),
        MatchSource: "Receipt",
        ReceiptQty: Number(l.ReceiptQty),
        PriceQtyToMatch: Number(l.PriceQtyToMatch),
        FbuyUnitPrice: Number(l.FbuyUnitPrice),
        FbuyUnitPriceInclTax: Number(l.FbuyUnitPriceInclTax),
        AdditionalCostAmount: Number(l.AdditionalCostAmount),
        AdditionalCostInclTax: Number(l.AdditionalCostInclTax),
        InvoicedNetAmount: Number(l.InvoicedNetAmount),
        InvoicedNetAmountInclTax: Number(l.InvoicedNetAmountInclTax),
        InvNonDedTaxAmt: Number(l.InvNonDedTaxAmt),
        InvNonDedTaxDomAmt: Number(l.InvNonDedTaxDomAmt),
        NonDeductTaxAmount: Number(l.NonDeductTaxAmount),
        Discount: Number(l.Discount),
        NetInvPriceCurr: Number(l.NetInvPriceCurr),
        TaxAmount: Number(l.TaxAmount),
        PriceConvFactor: Number(l.PriceConvFactor),
        PoQty: Number(l.PoQty),
        PrQty: Number(l.PrQty),
        PoPrice: Number(l.PoPrice),
        PoAdditionalCostAmount: Number(l.PoAdditionalCostAmount),
        PoDiscount: Number(l.PoDiscount),
        Company: String(l.Company),
        InvoicingSupplier: String(l.InvoicingSupplier),
        AlreadyMatched: false,
        Match: true,
        PriceUnitMeas: "pcs",
        CurrencyConvRate: Number(l.CurrencyConvRate),
        Grouped: "FALSE",
      },
      AddModifyRecords: "TRUE",
    });

    if (r.status === 204) matchedCount++;
  }

  await createPostingsForMatch(parentObjkey);

  return { parentObjkey, matched: matchedCount };
}
