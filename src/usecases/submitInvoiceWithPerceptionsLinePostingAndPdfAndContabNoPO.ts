// src/usecases/submitInvoiceWithPerceptionsLinePostingAndPdfAndContabNoPO.ts 
import axios, { type AxiosRequestConfig, type AxiosRequestHeaders } from "axios";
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
import { buildIfsInvoiceLine, resolveVatFromXtractTaxes } from "../mapping/line.mapper.js";
import {
  createVirtualInvoice,
  updateVirtualInvoice,
  createVirtualInvoiceItem,
  finishInvoice,
} from "../services/ifs/manualSupplierInvoiceAssistantClient.js";
import type { IfsInvoiceLine, IfsMappedInvoice, IfsInvoiceRecipient } from "../domain/ifs.type.js";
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
} from "../services/ifs/documentHomeClient.js";
import { uploadOriginalFileData } from "../services/ifs/documentRevisionHandlingClient.js";

import { contabilizarInvoice } from "../services/ifs/contabClient.js";
import { xtractHttp, ifsHttp } from "../config/http.js";

// Flujo de conciliación por OC
import { runOcMatchingFlow } from "../usecases/ocMatchingFlow.js";

// Lookup de OC en IFS
import {
  getPurchaseOrderRefByOrderNo,
  type PurchaseOrderRef,
} from "../services/ifs/purchaseOrdersClient.js";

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

// Fecha actual en formato YYYY-MM-DD para VoucherDate
function todayIsoDate(): string {
  return new Date().toISOString().slice(0, 10);
}

// Detectar OC en Xtract (con varios campos candidatos)
function getOcRaw(inv: XtractInvoice): string {
  const cands = [
    (inv as any)?.orden_de_compra,
    (inv as any)?.extras?.orden_de_compra,
    (inv as any)?.extras?.oc,
    (inv as any)?.purchase_order,
    (inv as any)?.extras?.purchase_order,
    (inv as any)?.imputations?.auxiliar5,
  ];
  const v = cands.find(x => x !== undefined && x !== null && String(x).trim() !== "");
  return String(v ?? "").trim();
}

function normalizeOcNumber(raw: string): string {
  const digits = String(raw || "").replace(/\D+/g, "");
  return digits.replace(/^0+/, "") || digits;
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

xtractPutClient.interceptors.request.use((config) => {
  config.headers = config.headers ?? {};
  (config.headers as any).Authorization = `Bearer ${xtractToken}`;
  return config;
});

async function putXtract(invoiceId: number, body: Record<string, any>) {
  const url = `/invoices/${invoiceId}`;
  const headers: AxiosRequestHeaders = {
    "Content-Type": "application/json",
    ...(xtractHttp.defaults?.headers as any),
  };

  const config: AxiosRequestConfig = {
    headers,
    validateStatus: () => true,
    timeout: (xtractHttp.defaults?.timeout as number | undefined) ?? 30000,
  };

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
          baseURL: xtractPutBase,
          attempt: i + 1,
          putDataPreview: resp.data,
        },
        "XTRACT PUT - RESPONSE"
      );
      if (resp.status < 500) break;
    } catch (e: any) {
      logger.info(
        { invoiceId, attempt: i + 1, baseURL: xtractPutBase, error: e?.message },
        "XTRACT PUT - NETWORK/CLIENT ERROR"
      );
    }
  }
  return lastStatus;
}

// ─────────────────────────────────────────────
// CheckBalanceForPost – validar balance antes de contabilizar
// ─────────────────────────────────────────────
type CheckBalanceParams = {
  company: string;
  invoiceId: number;
  grossCurrAmount: number;
  netCurrAmount: number;
};

/**
 * Llama a ManualSupplierInvoiceHandling.svc/CheckBalanceForPost.
 * Devuelve true si la factura está balanceada, false si no lo está.
 * Lanza error si la llamada HTTP no es 2xx.
 */
async function checkBalanceForPost(params: CheckBalanceParams): Promise<boolean> {
  const { company, invoiceId, grossCurrAmount, netCurrAmount } = params;

  // Se asume que ifsHttp tiene baseURL en .../projection/v1
  const path =
    `/ManualSupplierInvoiceHandling.svc/CheckBalanceForPost(` +
    `Company='${encodeURIComponent(company)}',` +
    `InvoiceId=${invoiceId},` +
    `AdvInv='FALSE',` +
    `GrossCurrAmount=${grossCurrAmount},` +
    `NetCurrAmount=${netCurrAmount}` +
    `)`;

  const resp = await ifsHttp.get(path, {
    validateStatus: () => true,
  });

  logger.info(
    {
      company,
      invoiceId,
      grossCurrAmount,
      netCurrAmount,
      status: resp.status,
      data: resp.data,
    },
    "CHECK_BALANCE_FOR_POST – response"
  );

  if (resp.status < 200 || resp.status >= 300) {
    throw new Error(
      `CheckBalanceForPost devolvió status ${resp.status} (body=${JSON.stringify(resp.data)})`
    );
  }

  const value = Boolean(resp.data?.value);
  return value;
}

// ─────────────────────────────────────────────
// IdentityInvoiceInfoSet – ReportAndWithhold
// ─────────────────────────────────────────────
type IdentityInvoiceInfoParams = {
  company: string;
  identity: string;
};

/**
 * Consulta TaxWithholdingReportingHandling.svc/IdentityInvoiceInfoSet
 * y devuelve el valor de ReportAndWithhold (o null si no se encuentra / error).
 *
 * Debe llamarse EXACTAMENTE así (con %20 y %27 en el $filter):
 *
 * GET IdentityInvoiceInfoSet?$filter=
 *   Company%20eq%20%27{company}%27%20and%20Identity%20eq%20%27{identity}%27%20and%20cast(PartyType,Edm.String)%20eq%20%27SUPPLIER%27
 */
async function getReportAndWithholdFromIFS(
  params: IdentityInvoiceInfoParams
): Promise<string | null> {
  const company = params.company.trim();
  const identity = params.identity.trim();

  if (!company || !identity) {
    logger.warn(
      { company, identity },
      "IdentityInvoiceInfoSet – company/identity vacíos, se devuelve null"
    );
    return null;
  }

  // IMPORTANTE: armar el $filter ya URL-encoded, sin usar `params` de Axios
  const url =
    `/TaxWithholdingReportingHandling.svc/IdentityInvoiceInfoSet` +
    `?$filter=Company%20eq%20%27${company}%27` +
    `%20and%20Identity%20eq%20%27${identity}%27` +
    `%20and%20cast(PartyType,Edm.String)%20eq%20%27SUPPLIER%27`;

  const resp = await ifsHttp.get(url, {
    validateStatus: () => true,
  });

  logger.info(
    {
      url,
      status: resp.status,
      dataPreview: Array.isArray(resp.data?.value)
        ? { length: resp.data.value.length }
        : resp.data,
    },
    "IdentityInvoiceInfoSet – respuesta"
  );

  if (resp.status < 200 || resp.status >= 300) {
    logger.warn(
      {
        company,
        identity,
        status: resp.status,
        data: resp.data,
      },
      "IdentityInvoiceInfoSet – status no 2xx, se asume null"
    );
    return null;
  }

  const arr = Array.isArray(resp.data?.value) ? resp.data.value : [];
  const first = arr[0];
  const reportAndWithhold: string | null =
    typeof first?.ReportAndWithhold === "string"
      ? first.ReportAndWithhold
      : null;

  logger.info(
    {
      company,
      identity,
      reportAndWithhold,
    },
    "IdentityInvoiceInfoSet – ReportAndWithhold obtenido"
  );

  return reportAndWithhold;
}


// ───────────── main use-case ─────────────
export async function submitInvoiceWithPerceptionsLinePostingAndPdfAndContabNoPO(
  input: Input
) {
  const inv = await getInvoiceById(input.invoiceId);
  const invoiceNoFromRules = rules.InvoiceNo(inv).InvoiceNo;

  // company base (puede ser pisado por OC)
  const companyBase = determineCompany(inv, undefined, input.companyOverride);

  // Identity lookup preferente desde auxiliar6
  const identityFromAux = (inv.imputations?.auxiliar6 ?? "").toString().trim();
  const identityForLookup =
    identityFromAux !== "" ? identityFromAux : rules.Identity(inv).Identity;

  // ───────── OC: detectar, normalizar y lookupear en IFS ─────────
  const ocRaw = getOcRaw(inv);
  const ocNormalized = normalizeOcNumber(ocRaw);
  const hasOC = Boolean(ocNormalized);

  let poRef: PurchaseOrderRef | null = null;
  if (hasOC) {
    logger.info(
      { invoiceId: input.invoiceId, orden_de_compra: ocNormalized },
      "Xtract: factura CON OC detectada"
    );
    poRef = await getPurchaseOrderRefByOrderNo(ocNormalized);
    logger.info(
      { invoiceId: input.invoiceId, ocNormalized, poRef },
      "IFS: Reference_PurchaseOrderMcLov result"
    );
  } else {
    logger.info({ invoiceId: input.invoiceId }, "Xtract: factura SIN OC (no se realizará lookup)");
  }

  // Company/Currency efectivos (si hay OC usamos los de la OC)
  const effectiveCompany =
    (poRef?.Company && String(poRef.Company).trim()) || companyBase;

  const effectiveCurrency =
    (poRef?.CurrencyCode && String(poRef.CurrencyCode).trim()) ||
    (inv.currency || "ARS");

  // Tasa
  const rate = await getLatestCurrencyRate({
    company: effectiveCompany,
    currencyCode: effectiveCurrency,
    date: inv.date,
  });

  logger.info(
    {
      rateCompany: effectiveCompany,
      rateCurrency: effectiveCurrency,
      rateCurr: rate?.CurrRate,
      rateDiv: rate?.DivFactor,
      rateParallel: rate?.ParallelCurrRate,
      rateParallelDiv: rate?.ParallelDivFactor,
    },
    "IFS Currency Rate – valores aplicados"
  );

  // ───────── Recipient estricto para InvoiceRecipient ─────────
  // SIN OC: companyBase + identityForLookup
  // CON OC: Company + VendorNo de la OC (Identity IFS)
  let recipient: IfsInvoiceRecipient | null = null;

  if (hasOC && poRef?.Company && poRef?.VendorNo) {
    try {
      recipient = await getInvoiceRecipient({
        company: String(poRef.Company).trim(),
        supplierIdentity: String(poRef.VendorNo).trim(),
      });
      logger.info(
        {
          source: "SupplierAnalysis (OC)",
          company: poRef.Company,
          identity: poRef.VendorNo,
          invoiceRecipient: recipient?.InvoiceRecipient ?? "",
          payTermId: recipient?.PayTermId ?? "",
        },
        "IFS Recipient – obtenido desde OC"
      );
    } catch (e: any) {
      logger.warn(
        {
          source: "SupplierAnalysis (OC)",
          company: poRef.Company,
          identity: poRef.VendorNo,
          err: e?.message,
        },
        "IFS Recipient – fallo, se enviará InvoiceRecipient vacío"
      );
      recipient = null; // el mapper enviará "" (vacío) en InvoiceRecipient
    }
  } else {
    if (identityForLookup) {
      try {
        recipient = await getInvoiceRecipient({
          company: companyBase,
          supplierIdentity: identityForLookup,
        });
        logger.info(
          {
            source: "SupplierAnalysis (NO OC)",
            company: companyBase,
            identity: identityForLookup,
            invoiceRecipient: recipient?.InvoiceRecipient ?? "",
            payTermId: recipient?.PayTermId ?? "",
          },
          "IFS Recipient – obtenido sin OC"
        );
      } catch (e: any) {
        logger.warn(
          {
            source: "SupplierAnalysis (NO OC)",
            company: companyBase,
            identity: identityForLookup,
            err: e?.message,
          },
          "IFS Recipient – fallo, se enviará InvoiceRecipient vacío"
        );
        recipient = null;
      }
    } else {
      recipient = null;
    }
  }

  const ivaPct =
    typeof input.ivaPctOverride === "number" ? input.ivaPctOverride : env.app.defaultIvaPct;
  const montoEsNeto =
    typeof input.montoEsNetoOverride === "boolean" ? input.montoEsNetoOverride : true;

  // Header mapeado (pasa poRef para que pise Company/Identity/PayTermId).
  // El mapper usa SOLO recipient.InvoiceRecipient (o "") para el campo InvoiceRecipient.
  const header: IfsMappedInvoice = mapXtractToIFS({
    inv,
    rate,
    recipient,
    ivaPct,
    montoEsNeto,
    company: effectiveCompany,
    poRef: poRef as any,
  });

  // ─────────────────────────────────────────────
  // OVERRIDE NCF_REFERENCE con VendorNo del verifica OC
  //   Regla: OC_normalizada – Nº de Remito – VendorNo (de poRef.VendorNo)
  // ─────────────────────────────────────────────
  if (hasOC && poRef && poRef.OrderNo && poRef.VendorNo) {
    const remitoRaw =
      (inv as any)?.extras?.remito ??
      (inv as any)?.remito ??
      "";
    const remito = String(remitoRaw ?? "").trim();

    const ocNormForNcf = ocNormalized;
    const vendorNoForNcf = String(poRef.VendorNo).trim();

    if (ocNormForNcf && remito && vendorNoForNcf) {
      header.NcfReference = `${ocNormForNcf} - ${remito} - ${vendorNoForNcf}`.slice(0, 40);
    }

    logger.info(
      {
        step: "NCF_OVERRIDE",
        invoiceId: input.invoiceId,
        hasOC,
        ocNormForNcf,
        remito,
        vendorNoForNcf,
        finalNcfReference: header.NcfReference,
      },
      "DEBUG – NCF_REFERENCE override en submitInvoiceWithPerceptionsLinePostingAndPdfAndContabNoPO"
    );
  }

  // PayTermId: priorizar el de la OC si vino; luego recipient
  if (
    (!header.PayTermId || String(header.PayTermId).trim() === "") &&
    poRef?.PayTermId !== undefined &&
    poRef?.PayTermId !== null
  ) {
    header.PayTermId = String(poRef.PayTermId).trim();
  }
  if (!header.PayTermId || String(header.PayTermId).trim() === "") {
    const pt = (recipient?.PayTermId ?? "").toString().trim();
    if (pt) header.PayTermId = pt;
  }

  // ───────── Regla COMPINT*: COMPINTLNM / COMPINTCLI / COMPINTLSM, etc. ─────────
  const aux4Raw = String(inv?.imputations?.auxiliar4 ?? "").trim();
  const aux4Norm = norm(aux4Raw);
  const isCompInt = aux4Norm.startsWith("COMPINT");

  logger.info(
    {
      step: "P1A",
      company: header.Company || effectiveCompany,
      identityFromHeader: header.Identity,
      identityForLookup,
      aux4Raw,
      aux4Norm,
      isCompInt,
      hasOC,
      ocNormalized,
      headerPreview: {
        Company: header.Company,
        Identity: header.Identity,
        InvoiceNo: header.InvoiceNo,
        SeriesId: header.SeriesId,
        InvoiceRecipient: (header as any).InvoiceRecipient,
        PayTermId: header.PayTermId,
        InvActualNetCurrAmt: header.InvActualNetCurrAmt,
        InvVatCurrAmt: header.InvVatCurrAmt,
        InvGrossCurrAmt: (header as any).InvGrossCurrAmt ?? (header as any).GrossCurrAmount,
        Currency: header.Currency,
        ParallelCurrRate: (header as any).ParallelCurrRate,
        ParallelDivFactor: (header as any).ParallelDivFactor,
        PoRefNumber: (header as any).PoRefNumber,
        NcfReference: (header as any).NcfReference,
      },
    },
    "SUBMIT – STEP P1A - Header listo"
  );

  // ─────────────────────────────────────────────
  // NUEVO: consultar IdentityInvoiceInfoSet para ReportAndWithhold
  // antes de crear la línea
  // ─────────────────────────────────────────────
  let isWithholdBlocked = false;
  try {
    const rep = await getReportAndWithholdFromIFS({
      company: (header.Company || effectiveCompany || "").toString(),
      identity: (header.Identity || identityForLookup || "").toString(),
    });
    isWithholdBlocked = rep === "Blocked";
  } catch (e: any) {
    logger.warn(
      {
        company: header.Company || effectiveCompany,
        identity: header.Identity || identityForLookup,
        err: e?.message,
      },
      "IdentityInvoiceInfoSet – error consultando, se asume no bloqueado"
    );
    isWithholdBlocked = false;
  }

  logger.info(
    {
      company: header.Company || effectiveCompany,
      identity: header.Identity,
      isWithholdBlocked,
    },
    "SUBMIT – ReportAndWithhold evaluado (blocked / no blocked)"
  );

  let objkey = "";
  let lineObjkey: string | null = null;
  let invoiceIdValue = "";

  // Totales desde el header (fallback a neto+iva)
  const headerGross =
    (header as any).InvGrossCurrAmt ??
    (header as any).GrossCurrAmount ??
    (toNumber(header.InvActualNetCurrAmt) + toNumber(header.InvVatCurrAmt));

  try {
    // 1) POST & PATCH header
    const { objkey: ok, status: postStatus } = await createVirtualInvoice(header);
    objkey = ok;
    logger.info({ postStatus, objkey }, "SUBMIT – STEP P1B - POST header OK");

    const { status: patchStatus } = await updateVirtualInvoice(objkey, header);
    logger.info({ patchStatus, objkey }, "SUBMIT – STEP P1C - PATCH header OK");

    // ─────────────────────────────────────────────────────────────
    // FLUJO CON/SIN OC — preparar línea base y percepciones
    // (en OC también creamos la línea y percepciones ANTES de finalizar)
    // ─────────────────────────────────────────────────────────────

    // Resolver IVA desde taxes de Xtract (soporta iva_105 → IVACF_10.5)
    const taxesArr = Array.isArray((inv as any).taxes) ? (inv as any).taxes : [];
    const { code: resolvedVatCode, pct: resolvedVatPct, amount: resolvedVatAmount } =
      resolveVatFromXtractTaxes(taxesArr);

    // Base de línea por defecto
    let netForLine = toNumber(header.NetCurrAmount);
    let vatCodeForLine = resolvedVatCode;
    let vatPctForLine = resolvedVatPct;
    let vatAmountForLine = resolvedVatAmount;
    let totalTaxForLine = resolvedVatAmount;

    if (isCompInt) {
      // Línea única IMPTR (toma bruto)
      vatCodeForLine = "IMPTR";
      vatPctForLine = 0;
      vatAmountForLine = 0;
      totalTaxForLine = 0;
      netForLine = toNumber(headerGross);
    }

    // 2) Crear línea base (siempre, tanto con OC como sin OC)
    const compForDesc = String(header.Company || effectiveCompany || "").trim();
    const baseLinePayload: IfsInvoiceLine = buildIfsInvoiceLine(
      objkey,
      header,
      {
        vatCode: vatCodeForLine,                // p.ej. IVACF_10.5
        vatPercentage: vatPctForLine,          // p.ej. 10.5
        vatAmountOverride: vatAmountForLine,   // monto IVA
        totalTaxAmountOverride: totalTaxForLine, // otros impuestos (percepciones en IVA_CF0)
        netAmountOverride: netForLine,
        description: isCompInt
          ? `COMPINT ${compForDesc || ""} - línea única IMPTR (monto total)`
          : vatPctForLine
            ? `Línea base percepciones (IVA ${vatPctForLine}%)`
            : "Línea base percepciones (IVA 0%)",
        // ⇒ seteo de CPurchaseType: auxiliar8 si HAY OC, "02" si NO OC (el builder lo resuelve)
        hasOC,
        cpurchaseTypeFromAux8: String(inv?.imputations?.auxiliar8 ?? "").trim(),

        // NUEVO: si ReportAndWithhold = "Blocked", IRS/IncomeType se van en null
        withholdBlocked: isWithholdBlocked,
      }
    );

    const rLine = await createVirtualInvoiceItem(objkey, baseLinePayload);
    lineObjkey = (rLine as any)?.lineObjkey ?? null;

    logger.info(
      {
        objkey,
        lineStatus: rLine.status,
        lineObjkey,
        vatCodeForLine,
        vatPctForLine,
        vatAmountForLine,
        netForLine,
        isCompInt,
        withholdBlocked: isWithholdBlocked,
      },
      "SUBMIT – STEP P2A - Línea base OK"
    );

    if (!lineObjkey) throw new Error("No se obtuvo Objkey de la línea base (requerido para SourceLines).");

    // 3) PERCEPCIONES (omitidas si COMPINT*)
    if (!isCompInt) {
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
        logger.info(
          { srcLineObjkey, count: perceptions.length },
          "SUBMIT – STEP P2C - Percepciones guardadas"
        );
      }
    } else {
      logger.info(
        { objkey, aux4Raw, aux4Norm },
        "SUBMIT – STEP P2C - Percepciones OMITIDAS por regla COMPINT*"
      );
    }

    // ─────────────────────────────────────────────────────────────
    // BRANCHING
    // ─────────────────────────────────────────────────────────────
    if (hasOC) {
      // ========= FLUJO CON OC: línea + percepciones + finish + matching + PDF + CHECK BALANCE + CONTAB =========

      // 4) Finish para obtener InvoiceId (ya hay línea → no falla)
      const rFinish = await finishInvoice({
        Objkey: objkey,
        Identity: String(header.Identity ?? "").trim(),
        UpdateHeader: false,
        IsZeroInv: false,
      });
      invoiceIdValue = String(rFinish?.data?.value ?? "").trim();
      logger.info({ finishStatus: rFinish.status, invoiceIdValue }, "SUBMIT-OC – STEP F1 - Finish OK (InvoiceId)");

      if (!invoiceIdValue) throw new Error("No se obtuvo el InvoiceId (value) del finishInvoice.");

      // 5) Conciliación por OC (matching)
      try {
        const ocResult = await runOcMatchingFlow({
          header,
          inv,
          invoiceIdValue: Number(invoiceIdValue),
        });
        logger.info({ ocResult }, "SUBMIT-OC – STEP M - Matching flow OK");
      } catch (e: any) {
        // Caso específico: sin líneas de OC para conciliar
        if (e?.code === "NO_MATCHING_LINES") {
          const msgNoLines =
            "IFS: la factura quedó en estado PRELIMINAR sin líneas de OC para conciliar. Verificar orden de compra.";

          logger.warn(
            {
              invoiceId: input.invoiceId,
              invoiceIdValue,
              objkey,
              errCode: e.code,
              errMsg: e.message,
            },
            "SUBMIT-OC – NO_MATCHING_LINES, se corta flujo antes de CONTAB"
          );

          try {
            await putXtract(input.invoiceId, {
              accounted: "with_errors",
              message: msgNoLines,
              integration_response: {
                message: msgNoLines,
                code: "NO_MATCHING_LINES",
              },
            });
          } catch (putErr: any) {
            logger.error(
              {
                invoiceId: input.invoiceId,
                putErr: putErr?.message,
              },
              "XTRACT PUT accounted=with_errors (NO_MATCHING_LINES) FAILED"
            );
          }

          // Re-lanzamos para que el caller sepa que esta factura falló por NO_MATCHING_LINES
          const errToThrow: any = new Error(msgNoLines);
          errToThrow.code = "NO_MATCHING_LINES";
          throw errToThrow;
        }

        // Otros errores de matching se manejan por el catch general
        throw e;
      }

      // 6) PDF → CreateAndConnect + upload
      const { url: fileUrl, filename } = await getInvoiceFileUrl(input.invoiceId);
      if (!fileUrl || !filename) throw new Error("No se obtuvo url/filename desde Xtract file_url.");

      const docKeys = await createAndConnectDocument({
        LuName: "ManSuppInvoice",
        KeyRef: `COMPANY=${header.Company || effectiveCompany}^INVOICE_ID=${invoiceIdValue}^`,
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
      logger.info(
        { ContextDocClass, ContextDocNo, ContextDocSheet, ContextDocRev },
        "SUBMIT-OC – STEP PDF - FileData PATCH OK"
      );

      // 7) CheckBalanceForPost – si devuelve false, NO se contabiliza
      const grossForCheckOC = toNumber(headerGross);
      const netForCheckOC = toNumber(header.NetCurrAmount);

      const isBalancedOC = await checkBalanceForPost({
        company: header.Company || effectiveCompany,
        invoiceId: Number(invoiceIdValue),
        grossCurrAmount: grossForCheckOC,
        netCurrAmount: netForCheckOC,
      });

      if (!isBalancedOC) {
        const msgBalance =
          "Factura mal balanceada - con saldo - estado preliminar";
        logger.warn(
          {
            invoiceId: input.invoiceId,
            invoiceIdValue,
            company: header.Company || effectiveCompany,
            grossForCheckOC,
            netForCheckOC,
          },
          "SUBMIT-OC – CheckBalanceForPost devolvió FALSE, se corta antes de CONTAB"
        );
        const err: any = new Error(msgBalance);
        err.code = "UNBALANCED_INVOICE";
        throw err;
      }

      // 8) Contabilización IFS (OC) → VoucherDate = hoy
      const invoiceNoForContabOC = isCompInt ? "" : (header.InvoiceNo ?? "");
      const contabPayloadOC = {
        Company: header.Company || effectiveCompany,
        InvoiceId: Number(invoiceIdValue),
        Identity: String(header.Identity ?? "").trim(),
        SeriesId: header.SeriesId ?? null,
        InvoiceNo: invoiceNoForContabOC || "",
        VoucherDate: todayIsoDate(),
      };
      logger.info({ step: "OC-CONTAB", contabPayloadOC }, "SUBMIT-OC – Datos enviados a contabilizarInvoice");

      const contabResOC = await contabilizarInvoice(contabPayloadOC);
      logger.info(
        { contabStatus: contabResOC.status, invoiceIdValue },
        "SUBMIT-OC – STEP CONTAB - Contabilización OK"
      );

      // 9) PUT Xtract según resultado
      const okOC = contabResOC.status >= 200 && contabResOC.status < 300;
      if (okOC) {
        const successMsg = `Contabilizada en IFS (OC) – InvoiceId=${invoiceIdValue}`;
        const statusCode = await putXtract(input.invoiceId, {
          accounted: "completed",
          message: successMsg,
          integration_response: { message: successMsg },
        });
        if (statusCode < 200 || statusCode >= 300) {
          logger.warn({ invoiceId: input.invoiceId, statusCode }, "XTRACT PUT éxito devolvió no-2xx (se ignora)");
        }
      } else {
        const msg = extractIfsError(contabResOC);
        await putXtract(input.invoiceId, {
          accounted: "with_errors",
          message: msg,
          integration_response: { message: msg },
        });
        throw new Error(msg || "Contabilización IFS fallida (OC)");
      }

      return {
        ok: true,
        invoiceId: input.invoiceId,
        invoiceNo: invoiceNoFromRules,
        identity: String(header.Identity ?? "").trim(),
        objkey,
        invoiceIdValue,
        contabStatus: contabResOC.status,
        xtractAccounted: "completed",
        flow: "OC",
      };
    }

    // ========= FLUJO SIN OC =========

    const optionalVatCode = isCompInt ? "IMPTR" : (resolvedVatCode || "IVA_CF0");

    // Tomamos las infos contables de productos si existen
    const productsArr: any[] = Array.isArray((inv as any).products)
      ? (inv as any).products
      : [];

    const postingsResults: Array<{
      index: number;
      status: number;
      ok: boolean;
      okDetails: string;
    }> = [];

    if (productsArr.length > 0) {
      // 🔁 Una llamada a sendAccountingPostingsMultipart por cada info contable (producto)
      for (let idx = 0; idx < productsArr.length; idx++) {
        const prod = productsArr[idx];
        const amountNum = toNumber(prod?.amount ?? prod?.unit_amount ?? 0);

        if (!amountNum) {
          logger.warn(
            { idx, productId: prod?.id, rawAmount: prod?.amount, unit_amount: prod?.unit_amount },
            "POSTINGS – Producto con amount 0 / inválido, se omite"
          );
          continue;
        }

        // Imputaciones del producto; si no tiene, caemos a imputations de factura/proveedor
        const impsForProd =
          (prod?.imputations && Object.keys(prod.imputations).length > 0)
            ? prod.imputations
            : ((inv as any).imputations ??
               (inv as any)?.provider?.imputations ??
               {});

        const postingJson = buildAccountingPostingBody({
          objkey,
          header,
          inv,
          optionalVatCode,
          itemAmount: amountNum,
          itemImputations: impsForProd,
          lineRef: String(idx + 1),
        });

        const res = await sendAccountingPostingsMultipart({
          objkey,
          postingJson,
          extraLines: [],
        });

        postingsResults.push({
          index: idx,
          status: res.status,
          ok: res.ok,
          okDetails: res.okDetails,
        });

        if (!res.ok) {
          const err: any = new Error(
            `Batch postings not OK for item #${idx + 1} (details=${res.okDetails})`
          );
          err.status = res.status;
          err.batchDetails = res.okDetails;
          err.batchRaw = res.data;
          err.objkey = objkey;
          err.itemIndex = idx;
          throw err;
        }
      }

      if (postingsResults.length === 0) {
        throw new Error("No se generó ninguna línea de postings a partir de los productos.");
      }
    } else {
      // Fallback: comportamiento anterior (1 sola info contable global)
      const postingJson = buildAccountingPostingBody({
        objkey,
        header,
        inv,
        optionalVatCode,
      });

      const res = await sendAccountingPostingsMultipart({
        objkey,
        postingJson,
        extraLines: [],
      });

      postingsResults.push({
        index: 0,
        status: res.status,
        ok: res.ok,
        okDetails: res.okDetails,
      });

      if (!res.ok) {
        const err: any = new Error(`Batch postings not OK (details=${res.okDetails})`);
        err.status = res.status;
        err.batchDetails = res.okDetails;
        err.batchRaw = res.data;
        err.objkey = objkey;
        throw err;
      }
    }

    const lastPosting = postingsResults[postingsResults.length - 1];
    const postingsStatus = lastPosting?.status ?? 0;

    // Finish → InvoiceId
    const rFinish1 = await finishInvoice({
      Objkey: objkey,
      Identity: String(header.Identity ?? "").trim(),
      UpdateHeader: false,
      IsZeroInv: false,
    });
    invoiceIdValue = String(rFinish1?.data?.value ?? "").trim();

    logger.info(
      {
        postingsStatus,
        postingsResults,
        finishStatus: rFinish1.status,
        invoiceIdValue,
      },
      "SUBMIT – STEP P3 - Finish OK (InvoiceId obtenido)"
    );
    if (!invoiceIdValue) throw new Error("No se obtuvo el InvoiceId (value) del finishInvoice.");

    // PDF → CreateAndConnect + upload
    const { url: fileUrl, filename } = await getInvoiceFileUrl(input.invoiceId);
    if (!fileUrl || !filename) throw new Error("No se obtuvo url/filename desde Xtract file_url.");

    const docKeys = await createAndConnectDocument({
      LuName: "ManSuppInvoice",
      KeyRef: `COMPANY=${header.Company || effectiveCompany}^INVOICE_ID=${invoiceIdValue}^`,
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
    logger.info(
      { ContextDocClass, ContextDocNo, ContextDocSheet, ContextDocRev },
      "SUBMIT – STEP P5 - FileData PATCH OK"
    );

    // CheckBalanceForPost – si devuelve false, NO se contabiliza
    const grossForCheck = toNumber(headerGross);
    const netForCheck = toNumber(header.NetCurrAmount);

    const isBalanced = await checkBalanceForPost({
      company: header.Company || effectiveCompany,
      invoiceId: Number(invoiceIdValue),
      grossCurrAmount: grossForCheck,
      netCurrAmount: netForCheck,
    });

    if (!isBalanced) {
      const msgBalance =
        "Factura mal balanceada - con saldo - estado preliminar";
      logger.warn(
        {
          invoiceId: input.invoiceId,
          invoiceIdValue,
          company: header.Company || effectiveCompany,
          grossForCheck,
          netForCheck,
        },
        "SUBMIT – CheckBalanceForPost devolvió FALSE, se corta antes de CONTAB"
      );
      const err: any = new Error(msgBalance);
      err.code = "UNBALANCED_INVOICE";
      throw err;
    }

    // Contabilización IFS (sin OC) → VoucherDate = hoy
    const invoiceNoForContab = isCompInt ? "" : (header.InvoiceNo ?? "");
    const contabRes = await contabilizarInvoice({
      Company: header.Company || effectiveCompany,
      InvoiceId: Number(invoiceIdValue),
      Identity: String(header.Identity ?? "").trim(),
      SeriesId: header.SeriesId ?? null,
      InvoiceNo: invoiceNoForContab || "",
      VoucherDate: todayIsoDate(),
    });
    logger.info({ contabStatus: contabRes.status }, "SUBMIT – STEP P6 - Contabilización OK");

    // Marcado Xtract
    const isOk = contabRes.status >= 200 && contabRes.status < 300;

    if (isOk) {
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
      flow: "NO_OC",
    };
  } catch (err: any) {
    // Mensaje específico si viene del caso NO_MATCHING_LINES
    let msg: string;
    if (err?.code === "NO_MATCHING_LINES") {
      msg =
        "IFS: la factura quedó en estado PRELIMINAR sin líneas de OC para conciliar. Verificar orden de compra.";
    } else if (err?.code === "UNBALANCED_INVOICE") {
      // Caso explícito de factura desbalanceada
      msg = err.message || "Factura mal balanceada - con saldo - estado preliminar";
    } else {
      msg = extractIfsError(err);
    }

    logger.error(
      {
        invoiceId: input.invoiceId,
        objkey,
        errMsg: msg,
        errCode: err?.code,
      },
      "SUBMIT – ERROR"
    );

    try {
      await putXtract(input.invoiceId, {
        accounted: "with_errors",
        message: msg,
        integration_response: {
          message: msg,
          code: err?.code ?? "GENERIC_ERROR",
        },
      });
    } catch (putErr: any) {
      logger.error({ invoiceId: input.invoiceId, putErr: putErr?.message }, "XTRACT PUT accounted=with_errors FAILED");
    }

    throw err;
  }
}
