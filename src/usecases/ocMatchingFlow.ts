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
      (inv as any)?.extras?.oc ??
      (inv as any)?.purchase_order ??
      (inv as any)?.extras?.purchase_order ??
      ""
  )
    .trim()
    .replace(/\D+/g, "")
    .replace(/^0+/, "");

// suma de InvoicedNetAmount para diagnóstico (IFS)
const sumInvoicedNetAmount = (lines: any[]): number =>
  round2((lines ?? []).reduce((acc, l) => acc + toNumber(l?.InvoicedNetAmount), 0));

type MatchResult =
  | { ok: true; line: any }
  | {
      ok: false;
      reason: "PRICE_MISMATCH" | "QTY_MISMATCH" | "PRICE_QTY_MISMATCH" | "NO_MATCH";
    };

/**
 * Match “inteligente”:
 * 1) busca match exacto (qty+price)
 * 2) si no encuentra, detecta si hay al menos un qty match y/o price match en alguna línea
 */
function matchProductToLine(product: any, lines: any[], usedIdx: Set<number>): MatchResult {
  const qty = toNumber(product?.quantity);
  const price = round2(toNumber(product?.unit_amount));

  // 1) exact match
  for (let i = 0; i < lines.length; i++) {
    if (usedIdx.has(i)) continue;
    const l = lines[i];

    const lQty = toNumber(l?.ReceiptQty);
    const lPrice = round2(toNumber(l?.FbuyUnitPrice));

    if (qty === lQty && price === lPrice) {
      usedIdx.add(i);
      return { ok: true, line: l };
    }
  }

  // 2) diagnosticar mismatch
  let foundQtyMatch = false;
  let foundPriceMatch = false;

  for (let i = 0; i < lines.length; i++) {
    if (usedIdx.has(i)) continue;
    const l = lines[i];

    const lQty = toNumber(l?.ReceiptQty);
    const lPrice = round2(toNumber(l?.FbuyUnitPrice));

    if (qty === lQty) foundQtyMatch = true;
    if (price === lPrice) foundPriceMatch = true;
  }

  if (foundQtyMatch && !foundPriceMatch) return { ok: false, reason: "PRICE_MISMATCH" };
  if (!foundQtyMatch && foundPriceMatch) return { ok: false, reason: "QTY_MISMATCH" };
  if (foundQtyMatch && foundPriceMatch) return { ok: false, reason: "PRICE_QTY_MISMATCH" };

  return { ok: false, reason: "NO_MATCH" };
}

function makeErr(code: string, message: string, extra?: Record<string, any>) {
  const e: any = new Error(message);
  e.code = code;
  if (extra) Object.assign(e, extra);
  return e;
}

const fmtMoney = (n: number) => {
  const v = round2(toNumber(n));
  return String(v);
};

/**
 * Valida que el ReceiptReference corresponda a la company.
 * Regla: los primeros 3 chars deben ser la company (LNM-..., CLI-..., etc).
 * - Si no coincide, log warning y devuelve el original (fallback).
 */
function ensureReceiptReferenceMatchesCompany(receiptRef: string, company: string): string {
  const rr = String(receiptRef ?? "").trim();
  const comp = String(company ?? "").trim();

  if (!rr || !comp) return rr;

  const prefix = rr.slice(0, 3).toUpperCase();
  const comp3 = comp.slice(0, 3).toUpperCase();

  if (prefix === comp3) return rr;

  logger.warn(
    { receiptReference: rr, company: comp, receiptPrefix: prefix, companyPrefix: comp3 },
    "OC-MATCH ⚠ ReceiptReference no coincide con Company (se intentó corregir en service / fallback local)"
  );

  // fallback: devolvemos igual, pero al menos queda trazado.
  return rr;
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
    throw makeErr("OC_FLOW_MISSING_DATA", "Datos mínimos faltantes para conciliación por OC", {
      company,
      invoiceIdValue,
      oc,
    });
  }

  const remito = String((inv as any)?.extras?.remito ?? (inv as any)?.remito ?? "").trim();

  // ✅ 1) Remito requerido + ReceiptReference válido
  if (!remito) {
    throw makeErr("RECEIPT_REFERENCE_NOT_FOUND", "Error en el remito de la factura", {
      oc,
      remito,
      detail: "Remito vacío/no informado en Xtract",
    });
  }

  let receiptReference = "";
  try {
    // ✅ FIX TS2554: ahora requiere (remito, company)
    receiptReference = String(await getReceiptReferenceByRemito(remito, company)).trim();
  } catch (e: any) {
    // ✅ si el service tiraba NO_MATCHING_LINES, acá lo convertimos a remito error (que es lo correcto)
    throw makeErr("RECEIPT_REFERENCE_NOT_FOUND", "Error en el remito de la factura", {
      oc,
      remito,
      company,
      cause: e,
    });
  }

  if (!receiptReference) {
    throw makeErr("RECEIPT_REFERENCE_NOT_FOUND", "Error en el remito de la factura", {
      oc,
      remito,
      company,
      detail: "IFS no devolvió ReceiptReference para el remito",
    });
  }

  // ✅ extra safety: validar prefijo por company
  receiptReference = ensureReceiptReferenceMatchesCompany(receiptReference, company);

  const net = round2(getSubtotalSinIva(inv));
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
  if (!parentObjkey) {
    throw makeErr("OC_MATCHINGHEADER_NO_OBJKEY", "MatchingHeader no devolvió Objkey");
  }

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

  // ✅ 2) Este SÍ es el caso real de "no hay líneas para conciliar" (ya tenemos receiptReference válido)
  if (!lines.length) {
    throw makeErr("NO_MATCHING_LINES", "La factura no tiene OC para conciliar", {
      oc,
      remito,
      company,
      receiptReference,
    });
  }

  const sumLines = round2(sumInvoicedNetAmount(lines));
  const diffNet = round2(net - sumLines);

  logger.info(
    {
      oc,
      remito,
      company,
      receiptReference,
      invoiceNet: net,
      ifsLinesCount: lines.length,
      ifsLinesNetSum: sumLines,
      diffNet,
    },
    "OC-MATCH – líneas obtenidas desde IFS"
  );

  // ✅ si el neto total no coincide, devolvemos motivo explícito
  if (Math.abs(diffNet) > 0.01) {
    throw makeErr(
      "OC_NET_MISMATCH",
      `Coincide Remito, pero no coincide el monto neto (Factura=${fmtMoney(net)} / OC=${fmtMoney(
        sumLines
      )})`,
      {
        oc,
        remito,
        company,
        receiptReference,
        invoiceNet: net,
        ifsLinesNetSum: sumLines,
        diffNet,
      }
    );
  }

  const products = Array.isArray((inv as any).products) ? (inv as any).products : [];

  const usedIdx = new Set<number>();
  let matchedLines: any[] = [];

  // ✅ Match por products si están bien armados; si fallan, fallback a "conciliar todo lo que IFS devolvió"
  try {
    if (!products.length) {
      throw makeErr("OC_PRODUCTS_EMPTY", "Factura sin products[] para comparar", {
        detail: "Factura sin products[] para comparar",
      });
    }

    for (const p of products) {
      const res = matchProductToLine(p, lines, usedIdx);

      if (!res.ok) {
        throw makeErr("OC_PRODUCT_MATCH_FAILED", "Products no matchean con líneas IFS", {
          reason: res.reason,
          product: {
            quantity: p?.quantity,
            unit_amount: p?.unit_amount,
            description: p?.description ?? p?.name,
          },
        });
      }

      matchedLines.push(res.line);
    }
  } catch (e: any) {
    logger.warn(
      {
        oc,
        remito,
        company,
        receiptReference,
        invoiceNet: net,
        ifsLinesCount: lines.length,
        ifsLinesNetSum: sumLines,
        reason: e?.code ?? e?.message,
        detail: e?.product ?? e?.detail,
      },
      "OC-MATCH ⚠ products no confiables → fallback: conciliar todas las líneas IFS"
    );

    matchedLines = lines;
  }

  logger.info(
    { oc, parentObjkey, linesToMatch: matchedLines.length },
    "OC-MATCH – comenzando SetMatchedInfo"
  );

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

    if (r.status >= 200 && r.status < 300) matchedCount++;
  }

  await createPostingsForMatch(parentObjkey);

  return { parentObjkey, matched: matchedCount };
}
