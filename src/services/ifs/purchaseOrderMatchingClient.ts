// src/services/ifs/purchaseOrderMatchingClient.ts
import { ifsHttp } from "../../config/http.js";
import { logger } from "../../utils/logger.js";

function preview(obj: unknown, max = 2000) {
  try {
    const s = JSON.stringify(obj);
    return s.length > max ? s.slice(0, max) + ` …(+${s.length - max} chars)` : s;
  } catch {
    return String(obj);
  }
}

export type SendDataToPurchaseBody = {
  Company: string;       // header.Company
  InvoiceId: number;     // value que devuelve finish
  CurrencyRate: number;  // 1
  DivFactor: number;     // 1
  NetCurrAmount: number; // subtotal_sin_iva
  ItemId: number;        // 1
  ProposalExist: "FALSE" | "TRUE"; // "FALSE"
};

export async function sendDataToPurchase(body: SendDataToPurchaseBody) {
  const url = "/ManualSupplierInvoiceHandling.svc/SendDataToPurchase";
  logger.info(
    { url, bodyPreview: JSON.parse(preview(body)) },
    "OC-MATCH ▶ REQUEST SendDataToPurchase"
  );
  try {
    const { data, status, headers } = await ifsHttp.post(url, body);
    logger.info(
      {
        status,
        headersPreview: JSON.parse(preview(headers)),
        dataPreview: JSON.parse(preview(data)),
      },
      "OC-MATCH ◀ RESPONSE SendDataToPurchase"
    );
    return { status, data };
  } catch (err: any) {
    const rawData = err?.response?.data;
    logger.error(
      {
        url,
        errMsg: err?.message,
        status: err?.response?.status,
        // ⚠ no intentamos parsear a JSON si puede venir "undefined" o texto raro
        dataPreview: rawData !== undefined ? preview(rawData) : undefined,
      },
      "OC-MATCH ✖ ERROR SendDataToPurchase"
    );
    throw err;
  }
}

export type MatchingHeaderBody = {
  UpdatePurchasePrice: boolean;                         // false
  Supplier: string;                                     // Identity (numérico)
  InvoiceNo: string;                                    // header.InvoiceNo (ej. "00012-00000012")
  Currency: string;                                     // inv.currency
  InvoiceAmount: number;                                // subtotal_sin_iva
  NonDeductibleTaxAmount: number;                       // 0
  NonDedTaxDomAmt: number;                              // 0
  OrderNumbers: string;                                 // OC
  AccCompany: string;                                   // header.Company
  IsPostingProposal: "FALSE" | "TRUE";                  // "FALSE"
  SupplierCorrespond: "ONLY_MATCH_CORRESPONDING";       // fijo
  CompanyCorrespond: "ONLY_MATCH_COMP_CORRESPOND";      // fijo
  InvoiceId: number;                                    // finish value
  SeriesId: string;                                     // header.SeriesId (FAP/FCP/…)
  InvoiceCurrencyRate: number;                          // 1
  ConversionFactor: number;                             // 1
  OrgInvoiceCurrencyRate: number;                       // 1
  OrgConversionFactor: number;                          // 1
  VoucherDate: string;                                  // inv.date (YYYY-MM-DD)
  PreMatchedNonDeductTaxAmt: number;                    // 0
  PreMatchedAmount: number;                             // 0
  RowCount: number;                                     // 1
  ItemId: number;                                       // 1
};

export async function createMatchingHeader(body: MatchingHeaderBody) {
  const url = "/PostFromPurchaseOrderHandling.svc/MatchingHeader";
  logger.info(
    { url, bodyPreview: JSON.parse(preview(body)) },
    "OC-MATCH ▶ REQUEST MatchingHeader"
  );

  try {
    const { data, status, headers } = await ifsHttp.post(url, body, {
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json;odata.metadata=minimal",
      },
      validateStatus: () => true,
    });

    // 🚫 IMPORTANTE: no parsear el preview, porque puede venir truncado
    logger.info(
      {
        status,
        headersPreview: preview(headers), // antes: JSON.parse(preview(headers))
        dataPreview: preview(data),       // antes: JSON.parse(preview(data))
      },
      "OC-MATCH ◀ RESPONSE MatchingHeader"
    );

    if (status < 200 || status >= 300) {
      const err: any = new Error(`IFS MatchingHeader returned status ${status}`);
      err.status = status;
      err.data = data;
      throw err;
    }

    const objkey: string = (data as any)?.Objkey ?? (data as any)?.keyref ?? "";
    return { status, data, objkey };
  } catch (err: any) {
    const status = err?.response?.status ?? err?.status;
    const rawData = err?.response?.data ?? err?.data;

    logger.error(
      {
        url,
        errMsg: err?.message,
        status,
        // También sin JSON.parse aquí
        dataPreview: rawData !== undefined ? preview(rawData) : undefined,
        headersPreview: err?.response?.headers
          ? preview(err.response.headers)
          : undefined,
      },
      "OC-MATCH ✖ ERROR MatchingHeader"
    );
    throw err;
  }
}


export type MatchingPipelineParams = {
  ParentObjkey: string;
  ShowAll: "FALSE" | "TRUE";
  OrderNo: string;                  // OC
  Supplier: string;                 // Identity
  IsPostingProposal: "FALSE" | "TRUE";
  Currency: string;                 // inv.currency
  InvoiceCurrencyRate: number;      // 1
  ConversionFactor: number;         // 1
  VoucherDate: string;              // inv.date
  CurrencyRounding: number;         // 2
  NetAmount: number;                // subtotal_sin_iva
  NonDeductibleTaxAmount: number;   // 0
  NonDedTaxDomAmt: number;          // 0
  InvoiceId: number;                // finish value
  AccCompany: string;               // header.Company
  CompanyCorrespond: "ONLY_MATCH_COMP_CORRESPOND";
  SupplierCorrespond: "ONLY_MATCH_CORRESPONDING";
  RowCount: number;                 // 1
  // Campos null/fijos que IFS pide en la URL:
  LineNo?: null; ReleaseNo?: null; ReceiptNo?: null; SequenceNo?: null;
  ReceiptReferences?: null; InvoicingAdviceIds?: null; PartNo?: null;
};

export async function getMatchingLines(p: MatchingPipelineParams) {
  const base = "/PostFromPurchaseOrderHandling.svc/MatchingPipeLine";
  const qp =
    `ParentObjkey='${encodeURIComponent(p.ParentObjkey)}'` +
    `,ShowAll='${p.ShowAll}'` +
    `,OrderNo='${p.OrderNo}'` +
    `,LineNo=null,ReleaseNo=null,ReceiptNo=null,SequenceNo=null` +
    `,ReceiptReferences=null,InvoicingAdviceIds=null` +
    `,Supplier='${p.Supplier}'` +
    `,IsPostingProposal='${p.IsPostingProposal}'` +
    `,TaxInformation=null` +
    `,Currency='${p.Currency}'` +
    `,InvoiceCurrencyRate=${p.InvoiceCurrencyRate}` +
    `,ConversionFactor=${p.ConversionFactor}` +
    `,VoucherDate=${p.VoucherDate}` +
    `,CurrencyRounding=${p.CurrencyRounding}` +
    `,NetAmount=${p.NetAmount}` +
    `,NonDeductibleTaxAmount=${p.NonDeductibleTaxAmount}` +
    `,NonDedTaxDomAmt=${p.NonDedTaxDomAmt}` +
    `,InvoiceId=${p.InvoiceId}` +
    `,PartNo=null` +
    `,CompanyCorrespond='${p.CompanyCorrespond}'` +
    `,SupplierCorrespond='${p.SupplierCorrespond}'` +
    `,AccCompany='${p.AccCompany}'` +
    `,RowCount=${p.RowCount}`;

  const select =
    "AdditionalCostAmount,AdditionalCostInclTax,AlreadyMatched,ChargeType,Company,Discount,FbuyUnitPrice," +
    "FbuyUnitPriceInclTax,InvNonDedTaxAmt,InvNonDedTaxDomAmt,InvoicedNetAmount,InvoicedNetAmountInclTax," +
    "InvoicingAdviceId,LineNo,MatchSourceDb,MilestoneStageId,NetInvPriceCurr,OrderNo,ParentObjkey,PartNo," +
    "PoPrice,PoQty,PrQty,PriceQtyToMatch,PriceUnitMeas,ProjectTransactionSeq,ReceiptNo,ReceiptQty," +
    "ReceiptReference,ReleaseNo,SequenceNo,Contract,InventoryPart,PreAccountingId,Match,CurrencyConvRate," +
    "Grouped,InvoicingSupplier,MatchSource,NonDeductTaxAmount,PoAdditionalCostAmount,PoDiscount,PriceConvFactor," +
    "TaxAmount,QtyInvoiced,VendorPartNo,VendorPartDescription,Description,QtyArrived,BuyUnitMeas,PrePosting," +
    "RequisitionNo,ReqLine,ReqRelease,DemandCode,DemandOrderNo,luname,keyref";

  const expand = "InvoicingSupplierRef($select=Name,Objgrants,luname,keyref)";
  const url = `${base}(${qp})?$select=${select}&$expand=${expand}`;

  logger.info(
    { urlPreview: url.length > 1200 ? url.slice(0, 1200) + " …(+truncated)" : url },
    "OC-MATCH ▶ REQUEST MatchingPipeLine"
  );

  try {
    const { data, status, headers } = await ifsHttp.get(url);

    const valueArray = Array.isArray((data as any)?.value) ? (data as any).value : [];

    logger.info(
      {
        status,
        headersPreview: JSON.parse(preview(headers)),
        dataPreview: valueArray.length
          ? { count: valueArray.length, first: valueArray[0] }
          : { count: 0 },
      },
      "OC-MATCH ◀ RESPONSE MatchingPipeLine"
    );

    if (!valueArray.length) {
      const err: any = new Error(
        "La factura no tiene líneas de OC para conciliar en IFS. La factura quedó en estado preliminar."
      );
      err.code = "NO_MATCHING_LINES";
      err.status = status;
      err.data = data;

      logger.warn(
        {
          status,
          message: "Sin líneas de OC para conciliar (MatchingPipeLine devolvió 0 registros).",
        },
        "OC-MATCH ⚠ NO_MATCHING_LINES"
      );

      throw err;
    }

    return { status, data };
  } catch (err: any) {
    const rawData = err?.response?.data ?? err?.data;
    logger.error(
      {
        urlPreview: url.length > 1200 ? url.slice(0, 1200) + " …(+truncated)" : url,
        errMsg: err?.message,
        status: err?.response?.status ?? err?.status,
        dataPreview: rawData !== undefined ? preview(rawData) : undefined,
      },
      "OC-MATCH ✖ ERROR MatchingPipeLine"
    );
    throw err;
  }
}

export type SetMatchedInfoBody = {
  MatchingRecInfo: {
    ParentObjkey: string;
    OrderNo: string;
    LineNo: string;             // "1"
    ReleaseNo: string;          // "1"
    ReceiptNo: number;          // 1
    PartNo: string;             // del GET anterior
    MatchSource: "Receipt";     // fijo
    ReceiptQty: number;         // 1
    PriceQtyToMatch: number;    // 1
    FbuyUnitPrice: number;
    FbuyUnitPriceInclTax: number;
    AdditionalCostAmount: number;
    AdditionalCostInclTax: number;
    InvoicedNetAmount: number;
    InvoicedNetAmountInclTax: number;
    InvNonDedTaxAmt: number;
    InvNonDedTaxDomAmt: number;
    NonDeductTaxAmount: number;
    Discount: number;
    NetInvPriceCurr: number;
    TaxAmount: number;
    PriceConvFactor: number;   // 1
    PoQty: number;
    PrQty: number;
    PoPrice: number;
    PoAdditionalCostAmount: number;
    PoDiscount: number;
    Company: string;
    InvoicingSupplier: string; // Identity
    AlreadyMatched: boolean;   // false
    Match: boolean;            // true
    PriceUnitMeas: "pcs";      // fijo
    CurrencyConvRate: number;  // 1
    Grouped: "FALSE";          // fijo
  };
  AddModifyRecords: "TRUE" | "FALSE";
};

export async function setMatchedInfo(body: SetMatchedInfoBody) {
  const url = "/PostFromPurchaseOrderHandling.svc/SetMatchedInfo";
  logger.info(
    { url, bodyPreview: JSON.parse(preview(body)) },
    "OC-MATCH ▶ REQUEST SetMatchedInfo"
  );
  try {
    const resp = await ifsHttp.post(url, body, { validateStatus: () => true });
    logger.info(
      { status: resp.status, dataPreview: JSON.parse(preview(resp.data)) },
      "OC-MATCH ◀ RESPONSE SetMatchedInfo"
    );
    return { status: resp.status, data: resp.data };
  } catch (err: any) {
    const rawData = err?.response?.data;
    logger.error(
      {
        url,
        errMsg: err?.message,
        status: err?.response?.status,
        dataPreview: rawData !== undefined ? preview(rawData) : undefined,
      },
      "OC-MATCH ✖ ERROR SetMatchedInfo"
    );
    throw err;
  }
}

export async function createPostingsForMatch(objkey: string) {
  const url = "/PostFromPurchaseOrderHandling.svc/CreatePostings";
  logger.info(
    { url, bodyPreview: { Objkey: objkey } },
    "OC-MATCH ▶ REQUEST CreatePostings"
  );
  try {
    const { data, status, headers } = await ifsHttp.post(url, { Objkey: objkey });
    logger.info(
      {
        status,
        headersPreview: JSON.parse(preview(headers)),
        dataPreview: JSON.parse(preview(data)),
      },
      "OC-MATCH ◀ RESPONSE CreatePostings"
    );
    return { status, data };
  } catch (err: any) {
    const rawData = err?.response?.data;
    logger.error(
      {
        url,
        errMsg: err?.message,
        status: err?.response?.status,
        dataPreview: rawData !== undefined ? preview(rawData) : undefined,
      },
      "OC-MATCH ✖ ERROR CreatePostings"
    );
    throw err;
  }
}
