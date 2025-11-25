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
} from "../services/ifs/purchaseOrderMatchingClient.js";

// helpers
const toNumber = (n: any): number => {
  if (n === null || n === undefined || n === "") return 0;
  const s = typeof n === "string" ? n.replace(",", ".") : String(n);
  const v = Number(s);
  return Number.isFinite(v) ? v : 0;
};

const getSubtotalSinIva = (inv: XtractInvoice): number =>
  toNumber(inv?.extras?.subtotal_sin_iva ?? 0);

/**
 * OC normalizada desde la factura (solo dígitos, sin ceros a la izquierda)
 */
const getOC = (inv: XtractInvoice): string =>
  String(
    (inv as any)?.orden_de_compra ??
      (inv as any)?.extras?.orden_de_compra ??
      ""
  )
    .trim()
    .replace(/\D+/g, "")
    .replace(/^0+/, "");

/**
 * Normalizador suave para comparar strings (solo trim).
 */
const norm = (s?: string | null) => String(s ?? "").trim();

export async function runOcMatchingFlow(args: {
  header: IfsMappedInvoice; // ya mapeado (Company, Identity, InvoiceNo, SeriesId…)
  inv: XtractInvoice;       // Xtract original (currency, date, subtotal, OC, remito)
  invoiceIdValue: number;   // value que devolvió finish
}) {
  const { header, inv, invoiceIdValue } = args;

  const company = String(header.Company ?? "").trim();
  const identity = String(header.Identity ?? "").trim(); // Supplier (numérico)
  const invoiceNo = String(header.InvoiceNo ?? "").trim();
  const currency = String(inv.currency ?? header.Currency ?? "ARS").trim();
  const seriesId = String(header.SeriesId ?? "").trim();

  // OC: primero intentamos PoRefNumber del header, si no, la OC desde Xtract
  const ocFromHeader = String((header as any)?.PoRefNumber ?? "").trim();
  const ocFromXtract = getOC(inv);
  const oc = ocFromHeader || ocFromXtract;

  if (!company || !invoiceIdValue || !oc) {
    throw new Error(
      `runOcMatchingFlow: faltan datos mínimos (company=${company}, invoiceIdValue=${invoiceIdValue}, oc=${oc}).`
    );
  }

  const voucherDate = String(header.InvoiceDate ?? "").trim(); // ISO YYYY-MM-DD
  let net = getSubtotalSinIva(inv);                            // NetCurrAmount / InvoiceAmount

  // fallback si subtotal_sin_iva no viene
  if (!net) {
    net =
      toNumber((header as any).NetCurrAmount) ||
      toNumber((header as any).InvActualNetCurrAmt) ||
      0;
  }

  // ─────────────────────────────────────────────
  // Paso 1 — SendDataToPurchase
  // ─────────────────────────────────────────────
  await sendDataToPurchase({
    Company: company,
    InvoiceId: Number(invoiceIdValue),
    CurrencyRate: 1,
    DivFactor: 1,
    NetCurrAmount: net,
    ItemId: 1,
    ProposalExist: "FALSE",
  });

  // ─────────────────────────────────────────────
  // Paso 2 — MatchingHeader (obtiene Objkey)
  // ─────────────────────────────────────────────
  const mh = await createMatchingHeader({
    UpdatePurchasePrice: false,
    Supplier: identity,                  // Identity
    InvoiceNo: invoiceNo,                // el mismo que en el header
    Currency: currency,
    InvoiceAmount: net,
    NonDeductibleTaxAmount: 0,
    NonDedTaxDomAmt: 0,
    OrderNumbers: oc,
    AccCompany: company,
    IsPostingProposal: "FALSE",
    SupplierCorrespond: "ONLY_MATCH_CORRESPONDING",
    CompanyCorrespond: "ONLY_MATCH_COMP_CORRESPOND",
    InvoiceId: Number(invoiceIdValue),
    SeriesId: seriesId || "FAP",
    InvoiceCurrencyRate: 1,
    ConversionFactor: 1,
    OrgInvoiceCurrencyRate: 1,
    OrgConversionFactor: 1,
    VoucherDate: voucherDate,
    PreMatchedNonDeductTaxAmt: 0, 
    PreMatchedAmount: 0,
    RowCount: 1,
    ItemId: 1,
  });

  const parentObjkey = mh.objkey;
  if (!parentObjkey) {
    throw new Error("MatchingHeader no devolvió Objkey");
  }

  // ─────────────────────────────────────────────
  // Paso 3 — MatchingPipeLine: Trae líneas disponibles para conciliar
  // (mismos campos que en la versión anterior)
  // ─────────────────────────────────────────────
  const ml = await getMatchingLines({
    ParentObjkey: parentObjkey,
    ShowAll: "FALSE",
    OrderNo: oc,
    LineNo: null,
    ReleaseNo: null,
    ReceiptNo: null,
    SequenceNo: null,
    ReceiptReferences: null,
    InvoicingAdviceIds: null,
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
    InvoiceId: Number(invoiceIdValue),
    PartNo: null,
    CompanyCorrespond: "ONLY_MATCH_COMP_CORRESPOND",
    SupplierCorrespond: "ONLY_MATCH_CORRESPONDING",
    AccCompany: company,
    RowCount: 1,
  });

  const lines: any[] = Array.isArray(ml.data?.value) ? ml.data.value : [];

  logger.info(
    {
      parentObjkey,
      oc,
      totalLines: lines.length,
      firstLinePreview: lines[0] ?? null,
    },
    "OC-MATCH: MatchingPipeLine líneas recibidas"
  );

  if (lines.length === 0) {
    const err: any = new Error(
      "La factura no tiene líneas de OC para conciliar en IFS. La factura quedó en estado preliminar."
    );
    err.code = "NO_MATCHING_LINES";
    throw err;
  }

  // ─────────────────────────────────────────────
  // ✅ Validación de remito:
  //   ReceiptReference (IFS) debe coincidir con remito Xtract
  // ─────────────────────────────────────────────
  const remitoFromXtract = norm(
    (inv as any)?.remito ?? (inv as any)?.extras?.remito ?? ""
  );

  // Primero filtramos por líneas no conciliadas (como antes)
  let candidates: any[] = lines.filter(l => !Boolean(l?.Match));

  if (!candidates.length) {
    logger.warn(
      { parentObjkey, oc },
      "OC-MATCH: todas las líneas ya aparecen conciliadas (Match = true)"
    );
    const err: any = new Error(
      "No hay líneas de OC disponibles para conciliar en IFS (todas aparecen ya conciliadas)."
    );
    err.code = "NO_MATCHING_LINES";
    throw err;
  }

  if (remitoFromXtract) {
    const beforeCount = candidates.length;

    candidates = candidates.filter(l => {
      const receiptRef = norm(l?.ReceiptReference);
      return receiptRef === remitoFromXtract;
    });

    logger.info(
      {
        remitoFromXtract,
        beforeCount,
        afterCount: candidates.length,
        firstMatch: candidates[0] ?? null,
      },
      "OC-MATCH: filtrado por ReceiptReference == remito Xtract"
    );

    if (!candidates.length) {
      const err: any = new Error(
        `No se encontraron líneas de OC en IFS cuyo ReceiptReference coincida con el remito de Xtract (${remitoFromXtract}).`
      );
      err.code = "REMITO_MISMATCH";
      throw err;
    }
  } else {
    logger.warn(
      { parentObjkey, oc },
      "OC-MATCH: la factura no trae remito en Xtract; se concilia solo por OC como antes"
    );
  }

  let matchedCount = 0;

  for (const l of candidates) {
    // Mapear campos del GET para el SetMatchedInfo (mismos campos que antes)
    const payload = {
      MatchingRecInfo: {
        ParentObjkey: parentObjkey,
        OrderNo: String(l.OrderNo ?? oc),
        LineNo: String(l.LineNo ?? "1"),
        ReleaseNo: String(l.ReleaseNo ?? "1"),
        ReceiptNo: Number(l.ReceiptNo ?? 1),
        PartNo: String(l.PartNo ?? ""),
        MatchSource: "Receipt" as const,
        ReceiptQty: Number(l.ReceiptQty ?? 1),
        PriceQtyToMatch: Number(l.PriceQtyToMatch ?? 1),
        FbuyUnitPrice: Number(l.FbuyUnitPrice ?? 0),
        FbuyUnitPriceInclTax: Number(l.FbuyUnitPriceInclTax ?? 0),
        AdditionalCostAmount: Number(l.AdditionalCostAmount ?? 0),
        AdditionalCostInclTax: Number(l.AdditionalCostInclTax ?? 0),
        InvoicedNetAmount: Number(l.InvoicedNetAmount ?? 0),
        InvoicedNetAmountInclTax: Number(l.InvoicedNetAmountInclTax ?? 0),
        InvNonDedTaxAmt: Number(l.InvNonDedTaxAmt ?? 0),
        InvNonDedTaxDomAmt: Number(l.InvNonDedTaxDomAmt ?? 0),
        NonDeductTaxAmount: Number(l.NonDeductTaxAmount ?? 0),
        Discount: Number(l.Discount ?? 0),
        NetInvPriceCurr: Number(l.NetInvPriceCurr ?? 0),
        TaxAmount: Number(l.TaxAmount ?? 0),
        PriceConvFactor: Number(l.PriceConvFactor ?? 1),
        PoQty: Number(l.PoQty ?? 1),
        PrQty: Number(l.PrQty ?? 1),
        PoPrice: Number(l.PoPrice ?? 0),
        PoAdditionalCostAmount: Number(l.PoAdditionalCostAmount ?? 0),
        PoDiscount: Number(l.PoDiscount ?? 0),
        Company: String(l.Company ?? company),
        InvoicingSupplier: String(l.InvoicingSupplier ?? identity),
        AlreadyMatched: Boolean(l.AlreadyMatched ?? false),
        Match: true,
        PriceUnitMeas: "pcs" as const,
        CurrencyConvRate: Number(l.CurrencyConvRate ?? 1),
        Grouped: "FALSE" as const,
      },
      AddModifyRecords: "TRUE" as const,
    };

    const r = await setMatchedInfo(payload);
    if (r.status === 204) matchedCount += 1;
  }

  // Paso 5 — Cierre de postings del matching
  const cp = await createPostingsForMatch(parentObjkey);

  return {
    parentObjkey,
    matched: matchedCount,
    postingsStatus: cp.status,
  };
}
