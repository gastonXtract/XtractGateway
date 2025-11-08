// src/usecases/submitInvoiceWithPerceptionsLinePostingAndPdfAndContabNoPO.ts
import axios, { type AxiosRequestConfig, type AxiosRequestHeaders, type AxiosResponse } from "axios";
import { logger } from "../utils/logger.js";

import {
  getInvoiceById,
  getInvoiceFileUrl,
} from "../services/xtract/xtractClient.js";
import { getLatestCurrencyRate } from "../services/ifs/currencyRatesClient.js";
import { getInvoiceRecipient } from "../services/ifs/supplierAnalysisClient.js";
import { determineCompany, rules } from "../mapping/rules.js";
import { env } from "../config/env.js";
import { mapXtractToIFS } from "../mapping/invoice.mapper.js";
import { buildIfsInvoiceLine } from "../mapping/line.mapper.js";
import {
  createVirtualInvoice,
  updateVirtualInvoice,
  createVirtualInvoiceItem,
  finishInvoice,
} from "../services/ifs/manualSupplierInvoiceAssistantClient.js";
import type { IfsInvoiceLine, IfsMappedInvoice } from "../domain/ifs.type.js";
import type { XtractInvoice } from "../domain/xtract.types.js";

import { buildAccountingPostingBody } from "../mapping/posting.mapper.js";
import { sendAccountingPostingsMultipart } from "../services/ifs/accountingPostingsClient.js";

import {
  buildPerceptions,
  buildRequiredTaxItemPayload,
  type PerceptionItem,
} from "../mapping/perceptions.mapper.js";
import {
  createSourceLineForItem,
  postTaxItemToSourceLine,
  saveSourceLineTaxItems,
} from "../services/ifs/sourceLinesClient.js";

import {
  createAndConnectDocument,
  type CreateAndConnectBody,
} from "../services/ifs/documentHomeClient.js";
import { uploadOriginalFileData } from "../services/ifs/documentRevisionHandlingClient.js";

import { contabilizarInvoice } from "../services/ifs/contabClient.js";
import { xtractHttp } from "../config/http.js";

type Input = {
  invoiceId: number;
  companyOverride?: string;
  ivaPctOverride?: number;
  montoEsNetoOverride?: boolean;
};

// ───────────────── helpers ─────────────────
const sleep = (ms: number) => new Promise(res => setTimeout(res, ms));

const toNumber = (n: any): number => {
  if (n === null || n === undefined || n === "") return 0;
  const s = typeof n === "string" ? n.replace(",", ".") : String(n);
  const v = Number(s);
  return Number.isFinite(v) ? v : 0;
};

function norm(s?: string | null) {
  return String(s ?? "")
    .replace(/[\s_]+/g, "")
    .toUpperCase();
}

function extractIfsError(err: any): string {
  const d = err?.response?.data;
  if (typeof d === "string") return d;
  if (d && typeof d === "object") {
    if (typeof d.message === "string") return d.message;
    if (d.error?.message) return String(d.error.message);
    if (d.ErrorMessage) return String(d.ErrorMessage);
    if (d.Message) return String(d.Message);
    try {
      const asStr = JSON.stringify(d);
      const m = asStr.match(/HTTP\/1\.1\s+\d{3}\s+[^\r\n]+/i);
      if (m) return m[0];
      return asStr;
    } catch { /* ignore */ }
  }
  return err?.message || "Error desconocido de IFS";
}

/** Cliente dedicado para PUT Xtract (baseURL desde .env XTRACT_PUT_URL). */
const xtractPutBase =
  (env as any)?.XTRACT_PUT_URL ||
  (env as any)?.app?.XTRACT_PUT_URL ||
  process.env.XTRACT_PUT_URL ||
  "https://api.xtract.app/api/v1";

const xtractToken =
  (env as any)?.XTRACT_TOKEN ||
  (env as any)?.app?.XTRACT_TOKEN ||
  process.env.XTRACT_TOKEN ||
  "";

if (!xtractToken) {
  logger.warn("XTRACT_TOKEN no está definido en el .env — el PUT fallará con 401.");
}

const xtractPutClient = axios.create({
  baseURL: xtractPutBase,
  timeout: 30000,
});

// Interceptor para adjuntar el token en cada request
xtractPutClient.interceptors.request.use((config) => {
  config.headers = config.headers ?? {};
  (config.headers as any).Authorization = `Bearer ${xtractToken}`;
  return config;
});

/** PUT a Xtract según contrato nuevo (completed / with_errors). */
async function putXtract(invoiceId: number, body: Record<string, any>) {
  const url = `/invoices/${invoiceId}`;

  // mergea headers de tu xtractHttp (si tenés otros por default) + JSON
  const headers: AxiosRequestHeaders = {
    "Content-Type": "application/json",
    ...(xtractHttp.defaults?.headers as any),
    // Nota: Authorization la setea el interceptor del cliente
  };

  const config: AxiosRequestConfig = {
    headers,
    validateStatus: () => true,
    timeout: (xtractHttp.defaults?.timeout as number | undefined) ?? 30000,
  };

  // reintentos suaves sólo ante 5xx
  const backoffs: number[] = [0, 250, 750];
  let lastStatus = 0;

  for (let i = 0; i < backoffs.length; i++) {
    const delay = backoffs[i] ?? 0;
    if (delay > 0) await sleep(delay);

    try {
      const resp = await xtractPutClient.put(url, body, config);
      lastStatus = resp.status;
      logger.info(
        {
          invoiceId,
          putStatus: resp.status,
          // ¡OJO! nunca logueamos el token
          baseURL: xtractPutBase,
          attempt: i + 1,
          putDataPreview: resp.data,
        },
        "XTRACT PUT - RESPONSE"
      );
      if (resp.status < 500) break; // 2xx/4xx => no más reintentos
    } catch (e: any) {
      logger.info(
        { invoiceId, attempt: i + 1, baseURL: xtractPutBase, error: e?.message },
        "XTRACT PUT - NETWORK/CLIENT ERROR"
      );
    }
  }

  return lastStatus; // el caller decide si ignora 5xx o reintenta
}

// ───────────── main use-case ─────────────
export async function submitInvoiceWithPerceptionsLinePostingAndPdfAndContabNoPO(
  input: Input
) {
  const inv = await getInvoiceById(input.invoiceId);
  const invoiceNoFromRules = rules.InvoiceNo(inv).InvoiceNo;
  const company = determineCompany(inv, undefined, input.companyOverride);

  const identityFromAux = (inv.imputations?.auxiliar6 ?? "").toString().trim();
  const identityForLookup =
    identityFromAux !== "" ? identityFromAux : rules.Identity(inv).Identity;

  const rate = await getLatestCurrencyRate({
    company,
    currencyCode: inv.currency || "ARS",
    date: inv.date,
  });

  const recipient = identityForLookup
    ? await getInvoiceRecipient({ company, supplierIdentity: identityForLookup })
    : null;

  const ivaPct =
    typeof input.ivaPctOverride === "number" ? input.ivaPctOverride : env.app.defaultIvaPct;
  const montoEsNeto =
    typeof input.montoEsNetoOverride === "boolean" ? input.montoEsNetoOverride : true;

  const header: IfsMappedInvoice = mapXtractToIFS({
    inv, rate, recipient, ivaPct, montoEsNeto, company,
  });

  if (!header.PayTermId || String(header.PayTermId).trim() === "") {
    const pt = (recipient?.PayTermId ?? "").toString().trim();
    if (pt) header.PayTermId = pt;
  }

  logger.info(
    {
      step: "P1A",
      company,
      identityFromHeader: header.Identity,
      identityForLookup,
      headerPreview: {
        Company: header.Company,
        Identity: header.Identity,
        InvoiceNo: header.InvoiceNo,
        SeriesId: header.SeriesId,
        InvoiceRecipient: header.InvoiceRecipient,
        PayTermId: header.PayTermId,
        InvActualNetCurrAmt: header.InvActualNetCurrAmt,
        InvVatCurrAmt: header.InvVatCurrAmt,
        Currency: header.Currency,
      },
    },
    "PERCEPTIONS+POSTING+PDF+CONTAB – STEP P1A - Header listo"
  );

  let objkey = "";
  let lineObjkey: string | null = null;
  let invoiceIdValue = "";

  try {
    // POST & PATCH header
    const { objkey: ok, status: postStatus } = await createVirtualInvoice(header);
    objkey = ok;
    logger.info({ postStatus, objkey }, "PERCEPTIONS+POSTING+PDF+CONTAB – STEP P1B - POST header OK");

    const { status: patchStatus } = await updateVirtualInvoice(objkey, header);
    logger.info({ patchStatus, objkey }, "PERCEPTIONS+POSTING+PDF+CONTAB – STEP P1C - PATCH header OK");

    // Línea base por IVA
    const taxesArr = Array.isArray((inv as any).taxes) ? (inv as any).taxes : [];
    const vat = taxesArr.find((t: any) => String(t?.key ?? "").toLowerCase().startsWith("iva_"));
    const vatPct = (() => {
      const k = String(vat?.key ?? "").toLowerCase();
      if (k === "iva_27") return 27;
      if (k === "iva_21") return 21;
      if (k.includes("10")) return 10.5;
      return 0;
    })();

    const baseVatCode =
      vatPct === 27 ? "IVA_CF27" :
      vatPct === 21 ? "IVA_CF21" :
      vatPct === 10.5 ? "IVA_CF10_5" : "IVA_CF0";

    const baseVatAmount = toNumber(vat?.amount ?? 0);

    const baseLinePayload: IfsInvoiceLine = buildIfsInvoiceLine(
      objkey,
      header,
      {
        vatCode: baseVatCode,
        vatPercentage: vatPct,
        vatAmountOverride: baseVatAmount,
        totalTaxAmountOverride: baseVatAmount,
        description: vatPct
          ? `Línea base percepciones (IVA ${vatPct}%)`
          : "Línea base percepciones (IVA 0%)",
      }
    );

    const rLine = await createVirtualInvoiceItem(objkey, baseLinePayload);
    lineObjkey = rLine?.lineObjkey ?? null;

    logger.info(
      { objkey, lineStatus: rLine.status, lineObjkey, baseVatCode, baseVatPct: vatPct, baseVatAmount },
      "PERCEPTIONS+POSTING+PDF+CONTAB – STEP P2A - Línea base OK"
    );

    if (!lineObjkey) throw new Error("No se obtuvo Objkey de la línea base (requerido para SourceLines).");

    // Percepciones
    const perceptions: PerceptionItem[] = buildPerceptions(inv as XtractInvoice);
    if (perceptions.length > 0) {
      const srcResp = await createSourceLineForItem({
        SourceObjkey: lineObjkey,
        CalcBase: "NET_BASE",
        PackageName: "MAN_SUPP_INVOICE_API",
      });
      const srcLineObjkey = (srcResp as any)?.objkey ?? null;
      if (!srcLineObjkey) throw new Error("No se obtuvo Objkey del SourceLine.");

      for (const p of perceptions) {
        const taxItem = buildRequiredTaxItemPayload({ header, lineObjkey, srcLineObjkey, p });
        await postTaxItemToSourceLine(srcLineObjkey, taxItem);
      }
      await saveSourceLineTaxItems(srcLineObjkey);
      logger.info({ srcLineObjkey, count: perceptions.length }, "PERCEPTIONS+POSTING+PDF+CONTAB – STEP P2C - Percepciones guardadas");
    }

    // Postings
    const optionalVatCode = baseVatCode || "IVA_CF0";
    const postingJson = buildAccountingPostingBody({ objkey, header, inv, optionalVatCode });

    const { status: postingsStatus, data: postingsResp, ok: batchOk, okDetails } =
      await sendAccountingPostingsMultipart({ objkey, postingJson, extraLines: [] });

    if (!batchOk) {
      const err: any = new Error(`Batch postings not OK (details=${okDetails})`);
      err.status = postingsStatus;
      err.batchDetails = okDetails;
      err.batchRaw = postingsResp;
      err.objkey = objkey;
      throw err;
    }

    // Finish → InvoiceId
    const rFinish1 = await finishInvoice({
      Objkey: objkey,
      Identity: String(header.Identity ?? "").trim(),
      UpdateHeader: false,
      IsZeroInv: false,
    });
    invoiceIdValue = String(rFinish1?.data?.value ?? "").trim();

    logger.info(
      { postingsStatus, finishStatus: rFinish1.status, invoiceIdValue },
      "PERCEPTIONS+POSTING+PDF+CONTAB – STEP P3 - Finish OK (InvoiceId obtenido)"
    );
    if (!invoiceIdValue) throw new Error("No se obtuvo el InvoiceId (value) del finishInvoice.");

    // PDF → CreateAndConnect + upload
    const { url: fileUrl, filename } = await getInvoiceFileUrl(input.invoiceId);
    if (!fileUrl || !filename) throw new Error("No se obtuvo url/filename desde Xtract file_url.");

    const docKeys = await createAndConnectDocument({
      LuName: "ManSuppInvoice",
      KeyRef: `COMPANY=${company}^INVOICE_ID=${invoiceIdValue}^`,
      DocClass: "INVOICE",
      DocNo: null,
      DocSheet: null,
      DocRev: null,
      DocTitle: filename,
      FormatSize: null,
      CreateFileRef: "TRUE",
    });
    const { ContextDocClass, ContextDocNo, ContextDocSheet, ContextDocRev } = docKeys || {};
    if (!ContextDocClass || !ContextDocNo || !ContextDocSheet || !ContextDocRev) {
      throw new Error("CreateAndConnect no devolvió DocKeys completos.");
    }

    const pdfResp = await axios.get<ArrayBuffer>(fileUrl, { responseType: "arraybuffer", timeout: 120000 });
    await uploadOriginalFileData({
      docClass: ContextDocClass,
      docNo: ContextDocNo,
      docSheet: ContextDocSheet,
      docRev: ContextDocRev,
      filename,
      fileBuffer: Buffer.from(pdfResp.data),
    });
    logger.info({ ContextDocClass, ContextDocNo, ContextDocSheet, ContextDocRev }, "PERCEPTIONS+POSTING+PDF+CONTAB – STEP P5 - FileData PATCH OK");

    // Contabilización IFS
    const aux4 = String(inv?.imputations?.auxiliar4 ?? "").trim();
    const isCompIntLnm = norm(aux4) === "COMPINTLNM";
    const invoiceNoForContab = isCompIntLnm ? "" : (header.InvoiceNo ?? "");

    const contabRes = await contabilizarInvoice({
      Company: company,
      InvoiceId: Number(invoiceIdValue),
      Identity: String(header.Identity ?? "").trim(),
      SeriesId: header.SeriesId ?? null,
      InvoiceNo: invoiceNoForContab || "",
      VoucherDate: (header as any).InvoiceDate || (inv?.date ?? ""),
    });
    logger.info({ contabStatus: contabRes.status }, "PERCEPTIONS+POSTING+PDF+CONTAB – STEP P6 - Contabilización OK");

    // ───────────── Marcado Xtract (contrato NUEVO) ─────────────
    const isOk = contabRes.status >= 200 && contabRes.status < 300;

    if (isOk) {
      // SUCCESS → accounted: "completed"
      const successMsg = `Contabilizada en IFS (InvoiceId=${invoiceIdValue})`;
      const statusCode = await putXtract(input.invoiceId, {
        accounted: "completed",
        message: successMsg,
        integration_response: { message: successMsg },
      });
      if (statusCode < 200 || statusCode >= 300) {
        logger.warn({ invoiceId: input.invoiceId, statusCode }, "XTRACT PUT éxito devolvió no-2xx (se ignora)");
      }
    } else {
      // ERROR → accounted: "with_errors" + detalle
      const msg = extractIfsError(contabRes);
      await putXtract(input.invoiceId, {
        accounted: "with_errors",
        message: msg,
        integration_response: { message: msg },
      });
      throw new Error(msg || "Contabilización IFS fallida");
    }

    return {
      ok: true,
      invoiceId: input.invoiceId,
      invoiceNo: invoiceNoFromRules,
      identity: String(header.Identity ?? "").trim(),
      objkey,
      invoiceIdValue,
      contabStatus: contabRes.status,
      xtractAccounted: "completed",
    };
  } catch (err: any) {
    const msg = extractIfsError(err);
    logger.error({ invoiceId: input.invoiceId, objkey, err: msg }, "PERCEPTIONS+POSTING+PDF+CONTAB – ERROR");

    // En error general → cuerpo mínimo with_errors
    try {
      await putXtract(input.invoiceId, {
        accounted: "with_errors",
        message: msg,
        integration_response: { message: msg },
      });
    } catch (putErr: any) {
      logger.error({ invoiceId: input.invoiceId, putErr: putErr?.message }, "XTRACT PUT accounted=with_errors FAILED");
    }

    throw err;
  }
}
