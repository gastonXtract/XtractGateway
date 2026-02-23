// src/services/ifs/purchase-order-matching.service.ts
import { ifsHttp } from "../../config/http.js";
import { logger } from "../../utils/logger.js";

function preview(obj: unknown, max = 2000) {
  try {
    const s = JSON.stringify(obj);
    return s.length > max
      ? s.slice(0, max) + ` …(+${s.length - max} chars)`
      : s;
  } catch {
    return String(obj);
  }
}

/**
 * Normaliza y obtiene prefijo de compañía para comparar contra ReceiptReference.
 * Regla: comparamos los primeros 3 chars (upper).
 */
function companyPrefix(company: string): string {
  return String(company ?? "").trim().toUpperCase().slice(0, 3);
}

function receiptPrefix(receiptReference: string): string {
  return String(receiptReference ?? "").trim().toUpperCase().slice(0, 3);
}

// ─────────────────────────────────────────────────────────────
// ReceiptInfoSet – obtener ReceiptReference desde remito (CSupRefNo)
// ─────────────────────────────────────────────────────────────

/**
 * Busca el ReceiptReference correspondiente a la compañía.
 * Si hay múltiples resultados para el mismo remito:
 *  - prioriza el que matchee con Company (primeros 3 chars).
 *  - si no hay match por company pero hay filas con ReceiptReference,
 *    por defecto ABORTA el flujo (evita conciliar contra otra compañía).
 */
export async function getReceiptReferenceByRemito(
  remito: string,
  company: string
): Promise<string> {
  const raw = (remito ?? "").trim();
  const comp = String(company ?? "").trim();

  if (!raw) {
    const err: any = new Error("Sin remito");
    err.code = "RECEIPT_REFERENCE_NOT_FOUND";
    logger.error({ remito }, "ReceiptInfoSet – remito vacío, se aborta flujo");
    throw err;
  }

  if (!comp) {
    const err: any = new Error("Company vacío al buscar ReceiptReference");
    err.code = "COMPANY_REQUIRED";
    logger.error({ remito, company }, "ReceiptInfoSet – company vacío, se aborta flujo");
    throw err;
  }

  const valueForFilter = raw;

  // escapamos comillas simples por seguridad
  const escRemito = valueForFilter.replace(/'/g, "''");

  const filter = `CSupRefNo eq '${escRemito}'`;
  const select = "ReceiptReference,SourceRef1,SourceRef2,SourceRef3";
  const url =
    `/ReceiptHandling.svc/ReceiptInfoSet` +
    `?$filter=${encodeURIComponent(filter)}` +
    `&$select=${encodeURIComponent(select)}`;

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
    const err: any = new Error("Sin remito");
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
    const err: any = new Error("Sin remito");
    err.code = "RECEIPT_REFERENCE_NOT_FOUND";
    err.dataPreview = { length: 0 };
    logger.error(
      { remito: raw },
      "ReceiptInfoSet – sin filas para este remito, se aborta flujo"
    );
    throw err;
  }

  // 🔍 Tomamos ReceiptReference (requerido para MatchingPipeLine).
  // Si no viene, dejamos fallback derivado para diagnóstico.
  const withRefs = arr
    .map((row: any) => {
      const receiptReferenceRaw = String(row?.ReceiptReference ?? "").trim();
      const sourceRef1 = String(row?.SourceRef1 ?? "").trim();
      const sourceRef2 = String(row?.SourceRef2 ?? "").trim();
      const sourceRef3 = String(row?.SourceRef3 ?? "").trim();

      const derivedFromSourceRefs = [sourceRef1, sourceRef2, sourceRef3]
        .filter((x) => x !== "")
        .join("-");
      const receiptReference = receiptReferenceRaw || derivedFromSourceRefs;

      return {
        receiptReferenceRaw,
        sourceRef1,
        sourceRef2,
        sourceRef3,
        receiptReference,
      };
    })
    .filter(
      (row: {
        receiptReferenceRaw: string;
        sourceRef1: string;
        sourceRef2: string;
        sourceRef3: string;
        receiptReference: string;
      }) =>
        row.receiptReference !== ""
    );

  if (!withRefs.length) {
    const err: any = new Error("Sin remito");
    err.code = "RECEIPT_REFERENCE_NOT_FOUND";
    err.dataPreview = { length: arr.length, first: arr[0] };
    logger.error(
      {
        remito: raw,
        rows: arr.length,
        firstRowPreview: arr[0],
      },
      "ReceiptInfoSet – ninguna fila tiene ReceiptReference util, se aborta flujo"
    );
    throw err;
  }

  const wantedPrefix = companyPrefix(comp);

  // ✅ Preferimos la fila cuyo ReceiptReference (prefijo 3 chars) coincide con Company
  const matchedByCompany = withRefs.find((row: any) => {
    const rr = String(row.receiptReference ?? "").trim();
    return receiptPrefix(rr) === wantedPrefix;
  });

  if (!matchedByCompany) {
    const candidates = withRefs
      .map(
        (r: any) =>
          `${String(r.sourceRef1 ?? "").trim()}-${String(r.sourceRef2 ?? "").trim()}-${String(r.sourceRef3 ?? "").trim()}`
      )
      .slice(0, 20);

    const err: any = new Error(
      `ReceiptReference no coincide con Company. Esperado prefijo ${wantedPrefix}`
    );
    err.code = "RECEIPT_REFERENCE_COMPANY_MISMATCH";
    err.details = {
      remito: raw,
      company: comp,
      expectedPrefix: wantedPrefix,
      candidates,
    };

    logger.error(
      {
        remito: raw,
        company: comp,
        expectedPrefix: wantedPrefix,
        candidates,
      },
      "ReceiptInfoSet – no hay ReceiptReference que coincida con la compañía, se aborta flujo"
    );

    // ✅ Por defecto abortamos para evitar match con otra compañía
    throw err;

    // 🟡 Si alguna vez querés fallback (NO recomendado), podrías:
    // const receiptReference = String(withRefs[0].ReceiptReference).trim();
    // logger.warn({ remito: raw, company: comp, receiptReference }, "ReceiptInfoSet – fallback a primer ReceiptReference");
    // return receiptReference;
  }

  const receiptReference = String(matchedByCompany.receiptReference).trim();

  logger.info(
    {
      remito: raw,
      company: comp,
      expectedPrefix: wantedPrefix,
      receiptReferenceRaw: matchedByCompany.receiptReferenceRaw,
      sourceRef1: matchedByCompany.sourceRef1,
      sourceRef2: matchedByCompany.sourceRef2,
      sourceRef3: matchedByCompany.sourceRef3,
      receiptReference,
      rows: arr.length,
      withRefs: withRefs.length,
    },
    "ReceiptInfoSet – ReceiptReference obtenido (SourceRefs incluidos)"
  );

  return receiptReference;
}

// ─────────────────────────────────────────────────────────────
// SendDataToPurchase
// ─────────────────────────────────────────────────────────────

export type SendDataToPurchaseBody = {
  Company: string; // header.Company
  InvoiceId: number; // value que devuelve finish
  CurrencyRate: number; // 1
  DivFactor: number; // 1
  NetCurrAmount: number; // subtotal_sin_iva
  ItemId: number; // 1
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
  UpdatePurchasePrice: boolean; // false
  Supplier: string; // Identity (numérico)
  InvoiceNo: string; // header.InvoiceNo
  Currency: string; // inv.currency
  InvoiceAmount: number; // subtotal_sin_iva
  NonDeductibleTaxAmount: number; // 0
  NonDedTaxDomAmt: number; // 0
  OrderNumbers: string; // OC
  AccCompany: string; // header.Company
  IsPostingProposal: "FALSE" | "TRUE"; // "FALSE"
  SupplierCorrespond: "ONLY_MATCH_CORRESPONDING"; // fijo
  CompanyCorrespond: "ONLY_MATCH_COMP_CORRESPOND"; // fijo
  InvoiceId: number; // finish value
  SeriesId: string; // header.SeriesId
  InvoiceCurrencyRate: number; // 1
  ConversionFactor: number; // 1
  OrgInvoiceCurrencyRate: number; // 1
  OrgConversionFactor: number; // 1
  VoucherDate: string; // inv.date (YYYY-MM-DD)
  PreMatchedAmount: number; // 0
  RowCount: number; // 1
  ItemId: number; // 1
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
  OrderNo: string; // OC
  Supplier: string; // Identity
  IsPostingProposal: "FALSE" | "TRUE";
  Currency: string; // inv.currency
  InvoiceCurrencyRate: number; // 1
  ConversionFactor: number; // 1
  VoucherDate: string; // inv.date
  CurrencyRounding: number; // 2
  NetAmount: number; // subtotal_sin_iva
  NonDeductibleTaxAmount: number; // 0
  NonDedTaxDomAmt: number; // 0
  InvoiceId: number; // finish value
  AccCompany: string; // header.Company
  CompanyCorrespond: "ONLY_MATCH_COMP_CORRESPOND";
  SupplierCorrespond: "ONLY_MATCH_CORRESPONDING";
  RowCount: number; // 1

  LineNo?: null;
  ReleaseNo?: null;
  ReceiptNo?: null;
  SequenceNo?: null;
  ReceiptReferences?: string | null;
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
    {
      urlPreview:
        url.length > 1200 ? url.slice(0, 1200) + " …(+truncated)" : url,
    },
    "OC-MATCH ▶ REQUEST MatchingPipeLine"
  );

  try {
    const { data, status, headers } = await ifsHttp.get(url);

    const valueArray = Array.isArray((data as any)?.value)
      ? (data as any).value
      : [];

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
      const err: any = new Error("La factura no tiene OC para conciliar en IFS");
      err.code = "NO_MATCHING_LINES";
      err.status = status;
      err.data = data;

      err.xtract = {
        code: "NO_MATCHING_LINES",
        message: "La factura no tiene OC para conciliar",
      };

      logger.warn({ status, message: err.message }, "OC-MATCH ⚠ NO_MATCHING_LINES");
      throw err;
    }

    return { status, data, valueArray };
  } catch (err: any) {
    const rawData = err?.response?.data ?? err?.data;
    logger.error(
      {
        urlPreview:
          url.length > 1200 ? url.slice(0, 1200) + " …(+truncated)" : url,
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
    OrderNo: string;
    LineNo: string;
    ReleaseNo: string;
    ReceiptNo: number;
    PartNo: string;
    MatchSource: "Receipt";
    ReceiptQty: number;
    PriceQtyToMatch: number;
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
    PriceConvFactor: number;
    PoQty: number;
    PrQty: number;
    PoPrice: number;
    PoAdditionalCostAmount: number;
    PoDiscount: number;
    Company: string;
    InvoicingSupplier: string;
    AlreadyMatched: boolean;
    Match: boolean;
    PriceUnitMeas: "pcs";
    CurrencyConvRate: number;
    Grouped: "FALSE";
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
      { status: resp.status, dataPreview: preview(resp.data) },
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
  logger.info({ url, bodyPreview: { Objkey: objkey } }, "OC-MATCH ▶ REQUEST CreatePostings");
  try {
    const { data, status, headers } = await ifsHttp.post(url, { Objkey: objkey });
    logger.info(
      { status, headersPreview: preview(headers), dataPreview: preview(data) },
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
