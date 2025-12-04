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

// ─────────────────────────────────────────────────────────────
// ReceiptInfoSet – obtener ReceiptReference desde remito (CSupRefNo)
// ─────────────────────────────────────────────────────────────

export async function getReceiptReferenceByRemito(remito: string): Promise<string> {
  const raw = (remito ?? "").trim();

  if (!raw) {
    const err: any = new Error("ReceiptInfoSet - remito vacío");
    err.code = "RECEIPT_REFERENCE_NOT_FOUND";
    logger.error({ remito }, "ReceiptInfoSet – remito vacío, se aborta flujo");
    throw err;
  }

  // ⚙️ Para pruebas, podés dejar fijo este valor:
  // const valueForFilter = "017-099163";
  // En productivo deberíamos usar el remito real:
  const valueForFilter = "044-046486"; //raw

  // escapamos comillas simples por seguridad
  const escRemito = valueForFilter.replace(/'/g, "''");

  const filter = `CSupRefNo eq '${escRemito}'`;
  const url =
    `/ReceiptHandling.svc/ReceiptInfoSet` +
    `?$filter=${encodeURIComponent(filter)}`;

  const resp = await ifsHttp.get(url, {
    validateStatus: () => true,
  });

  logger.info(
    {
      url,
      status: resp.status,
      dataPreview: Array.isArray(resp.data?.value)
        ? { length: resp.data.value.length, first: resp.data.value[0] }
        : resp.data,
    },
    "ReceiptInfoSet – respuesta"
  );

  // Si el servicio responde error HTTP → error y no seguimos el flujo
  if (resp.status < 200 || resp.status >= 300) {
    const err: any = new Error("ReceiptInfoSet - error HTTP");
    err.code = "RECEIPT_REFERENCE_NOT_FOUND";
    err.status = resp.status;
    err.data = resp.data;
    logger.error(
      { remito: raw, status: resp.status, dataPreview: resp.data },
      "ReceiptInfoSet – status no 2xx, se aborta flujo"
    );
    throw err;
  }

  const arr = Array.isArray(resp.data?.value) ? resp.data.value : [];

  if (!arr.length) {
    const err: any = new Error("ReceiptInfoSet - sin filas para ese remito");
    err.code = "RECEIPT_REFERENCE_NOT_FOUND";
    err.dataPreview = { length: 0 };
    logger.error(
      { remito: raw },
      "ReceiptInfoSet – sin filas para este remito, se aborta flujo"
    );
    throw err;
  }

  // 🔍 En vez de usar sólo arr[0], buscamos la primera fila con ReceiptReference no vacío
  const withRef = arr.find(
    (row: any) =>
      typeof row?.ReceiptReference === "string" &&
      row.ReceiptReference.trim() !== ""
  );

  if (!withRef) {
    const err: any = new Error("ReceiptInfoSet - no devuelve el campo ReceiptReference");
    err.code = "RECEIPT_REFERENCE_NOT_FOUND";
    err.dataPreview = { length: arr.length, first: arr[0] };
    logger.error(
      {
        remito: raw,
        rows: arr.length,
        firstRowPreview: arr[0],
      },
      "ReceiptInfoSet – ninguna fila tiene ReceiptReference, se aborta flujo"
    );
    throw err;
  }

  const receiptReference = withRef.ReceiptReference.trim();

  logger.info(
    {
      remito: raw,
      receiptReference,
      rows: arr.length,
    },
    "ReceiptInfoSet – ReceiptReference obtenido"
  );

  return receiptReference;
}

// ─────────────────────────────────────────────────────────────
// SendDataToPurchase
// ─────────────────────────────────────────────────────────────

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
        headersPreview: preview(headers),
        dataPreview: preview(data),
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
        dataPreview: rawData !== undefined ? preview(rawData) : undefined,
      },
      "OC-MATCH ✖ ERROR SendDataToPurchase"
    );
    throw err;
  }
}

// ─────────────────────────────────────────────────────────────
// MatchingHeader
// ─────────────────────────────────────────────────────────────

export type MatchingHeaderBody = {
  UpdatePurchasePrice: boolean;                         // false
  Supplier: string;                                     // Identity (numérico)
  InvoiceNo: string;                                    // header.InvoiceNo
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
  SeriesId: string;                                     // header.SeriesId
  InvoiceCurrencyRate: number;                          // 1
  ConversionFactor: number;                             // 1
  OrgInvoiceCurrencyRate: number;                       // 1
  OrgConversionFactor: number;                          // 1
  VoucherDate: string;                                  // inv.date (YYYY-MM-DD)
  //PreMatchedNonDedTaxAmt: number;                       // 0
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
        headersPreview: preview(headers),
        dataPreview: preview(data),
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

// ─────────────────────────────────────────────────────────────
// MatchingPipeLine
// ─────────────────────────────────────────────────────────────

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

  // Campos null/fijos en la URL:
  LineNo?: null;
  ReleaseNo?: null;
  ReceiptNo?: null;
  SequenceNo?: null;
  ReceiptReferences?: string | null;  // AHORA admite el ReceiptReference
  InvoicingAdviceIds?: null;
  PartNo?: null;
};

export async function getMatchingLines(p: MatchingPipelineParams) {
  const base = "/PostFromPurchaseOrderHandling.svc/MatchingPipeLine";

  const receiptRefsLiteral = p.ReceiptReferences
    ? `'${encodeURIComponent(p.ReceiptReferences)}'`
    : "null";

  const qp =
    `ParentObjkey='${encodeURIComponent(p.ParentObjkey)}'` +
    `,ShowAll='${p.ShowAll}'` +
    `,OrderNo='${p.OrderNo}'` +
    `,LineNo=null,ReleaseNo=null,ReceiptNo=null,SequenceNo=null` +
    `,ReceiptReferences=${receiptRefsLiteral},InvoicingAdviceIds=null` +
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
        headersPreview: preview(headers),
        dataPreview: valueArray.length
          ? { count: valueArray.length, first: valueArray[0] }
          : { count: 0 },
      },
      "OC-MATCH ◀ RESPONSE MatchingPipeLine"
    );

    if (!valueArray.length) {
      const err: any = new Error("MatchingPipeLine - no devuelve nada");
      err.code = "MATCHING_PIPELINE_EMPTY";
      err.status = status;
      err.data = data;

      logger.warn(
        {
          status,
          message: "Sin líneas de OC para conciliar (MatchingPipeLine devolvió 0 registros).",
        },
        "OC-MATCH ⚠ MATCHING_PIPELINE_EMPTY"
      );

      throw err;
    }

    return { status, data, valueArray };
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

// ─────────────────────────────────────────────────────────────
// SetMatchedInfo
// ─────────────────────────────────────────────────────────────

export type SetMatchedInfoBody = {
  MatchingRecInfo: {
    ParentObjkey: string;
    OrderNo: string;             // "1"
    LineNo: string;              // "1"
    ReleaseNo: string;           // "1"
    ReceiptNo: number;           // 1
    PartNo: string;              // del GET anterior
    MatchSource: "Receipt";      // fijo
    ReceiptQty: number;          // 1
    PriceQtyToMatch: number;     // 1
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
      {
        status: resp.status,
        dataPreview: preview(resp.data),
      },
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

// ─────────────────────────────────────────────────────────────
// CreatePostingsForMatch
// ─────────────────────────────────────────────────────────────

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
        headersPreview: preview(headers),
        dataPreview: preview(data),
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
