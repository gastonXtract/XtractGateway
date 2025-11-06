import axios from "axios";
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

import { buildAccountingPostingBody, computePostingTaxTotals } from "../mapping/posting.mapper.js";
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

import { createAndConnectDocument, type CreateAndConnectBody } from "../services/ifs/documentHomeClient.js";
import { uploadOriginalFileData } from "../services/ifs/documentRevisionHandlingClient.js";

type Input = {
  invoiceId: number;
  companyOverride?: string;
  ivaPctOverride?: number;
  montoEsNetoOverride?: boolean;
};

const toNumber = (n: any): number => {
  if (n === null || n === undefined || n === "") return 0;
  const s = typeof n === "string" ? n.replace(",", ".") : String(n);
  const v = Number(s);
  return Number.isFinite(v) ? v : 0;
};

export async function submitInvoiceWithPerceptionsLinePostingAndPdfNoPO(
  input: Input
) {
  // 1) Traer factura desde Xtract
  const inv = await getInvoiceById(input.invoiceId);
  const invoiceNo = rules.InvoiceNo(inv).InvoiceNo;

  // 2) Determinar company
  const company = determineCompany(inv, undefined, input.companyOverride);

  // 3) Identity (preferir auxiliar6)
  const identityFromAux = (inv.imputations?.auxiliar6 ?? "").toString().trim();
  const identityForLookup =
    identityFromAux !== "" ? identityFromAux : rules.Identity(inv).Identity;

  // 4) Rate
  const rate = await getLatestCurrencyRate({
    company,
    currencyCode: inv.currency || "ARS",
    date: inv.date,
  });

  // 5) Recipient
  const recipient = identityForLookup
    ? await getInvoiceRecipient({
        company,
        supplierIdentity: identityForLookup,
      })
    : null;

  // 6) IVA flags
  const ivaPct =
    typeof input.ivaPctOverride === "number"
      ? input.ivaPctOverride
      : env.app.defaultIvaPct;
  const montoEsNeto =
    typeof input.montoEsNetoOverride === "boolean"
      ? input.montoEsNetoOverride
      : true;

  // 7) Header mapeado
  const header: IfsMappedInvoice = mapXtractToIFS({
    inv,
    rate,
    recipient,
    ivaPct,
    montoEsNeto,
    company,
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
      headerFull: header,
    },
    "PERCEPTIONS+POSTING+PDF – STEP P1A - Header listo"
  );

  // 8) POST + PATCH header
  const { objkey, status: postStatus } = await createVirtualInvoice(header);
  logger.info(
    { postStatus, objkey },
    "PERCEPTIONS+POSTING+PDF – STEP P1B - POST header OK"
  );

  const { status: patchStatus } = await updateVirtualInvoice(objkey, header);
  logger.info(
    { patchStatus, objkey },
    "PERCEPTIONS+POSTING+PDF – STEP P1C - PATCH header OK"
  );

  // 9) Línea base (IVA detectado o IVA 0). Detectar IVA en taxes.
  const taxesArr = Array.isArray((inv as any).taxes) ? (inv as any).taxes : [];
  const vat = taxesArr.find((t: any) =>
    String(t?.key ?? "")
      .toLowerCase()
      .startsWith("iva_")
  );
  const vatPct = (() => {
    const k = String(vat?.key ?? "").toLowerCase();
    if (k === "iva_27") return 27;
    if (k === "iva_21") return 21;
    if (k.includes("10")) return 10.5;
    return 0;
  })();

  const baseVatCode =
    vatPct === 27
      ? "IVA_CF27"
      : vatPct === 21
        ? "IVA_CF21"
        : vatPct === 10.5
          ? "IVA_CF10_5"
          : "IVA_CF0";

  const baseVatAmount = toNumber(vat?.amount ?? 0);

  const baseLinePayload: IfsInvoiceLine = buildIfsInvoiceLine(objkey, header, {
    vatCode: baseVatCode,
    vatPercentage: vatPct,
    vatAmountOverride: baseVatAmount,
    totalTaxAmountOverride: baseVatAmount,
    description: vatPct
      ? `Línea base percepciones (IVA ${vatPct}%)`
      : "Línea base percepciones (IVA 0%)",
  });

  const rLine = await createVirtualInvoiceItem(objkey, baseLinePayload);
  const lineObjkey = rLine?.lineObjkey ?? null;

  logger.info(
    {
      objkey,
      lineStatus: rLine.status,
      lineObjkey,
      baseVatCode,
      baseVatPct: vatPct,
      baseVatAmount,
    },
    "PERCEPTIONS+POSTING+PDF – STEP P2A - Línea base OK"
  );

  if (!lineObjkey) {
    throw new Error(
      "No se obtuvo Objkey de la línea base (requerido para SourceLines)."
    );
  }

  // 10) Percepciones
  const perceptions: PerceptionItem[] = buildPerceptions(inv as XtractInvoice);
  const hasAnyPerception = perceptions.length > 0;

  if (hasAnyPerception) {
    // PASO 1 – SourceLine
    const srcResp = await createSourceLineForItem({
      SourceObjkey: lineObjkey,
      CalcBase: "NET_BASE",
      PackageName: "MAN_SUPP_INVOICE_API",
    });
    const srcLineObjkey = (srcResp as any)?.objkey ?? null;
    if (!srcLineObjkey) throw new Error("No se obtuvo Objkey del SourceLine.");

    // PASO 2 – TaxItems
    for (const p of perceptions) {
      const taxItem = buildRequiredTaxItemPayload({
        header,
        lineObjkey,
        srcLineObjkey,
        p,
      });
      await postTaxItemToSourceLine(srcLineObjkey, taxItem);
    }

    // PASO 3 – Guardar SourceLine
    await saveSourceLineTaxItems(srcLineObjkey);
    logger.info(
      { srcLineObjkey, count: perceptions.length },
      "PERCEPTIONS+POSTING+PDF – STEP P2C - Percepciones guardadas"
    );
  }

  // 11) POSTINGS (multipart/mixed)
  const optionalVatCode = baseVatCode || "IVA_CF0";
  const postingJson = buildAccountingPostingBody({
    objkey,
    header,
    inv,
    optionalVatCode,
  });

  // NUEVO: líneas contables adicionales cuando existan percepciones especiales
  const totals = computePostingTaxTotals(inv);
  const extraLines: any[] = [];

  if (totals.vat21_27 > 0) {
    // clonamos la base y ajustamos importes & texto
    const ivaLine = { ...postingJson };
    const v = totals.vat21_27.toFixed(4);
    ivaLine.Text = "IVA crédito fiscal (21/27)";
    ivaLine.CurrAmount = v;
    ivaLine.DomAmount = v;
    ivaLine.CurrAmountDebit = v;
    ivaLine.DomAmountDebit = v;
    // Tercera moneda: dejamos igual que la base
    extraLines.push(ivaLine);
  }

  if (totals.specialPerceptions > 0) {
    const percLine = { ...postingJson };
    const v = totals.specialPerceptions.toFixed(4);
    percLine.Text = "Percepciones no deducibles (IIBB/IVA 0)";
    percLine.CurrAmount = v;
    percLine.DomAmount = v;
    percLine.CurrAmountDebit = v;
    percLine.DomAmountDebit = v;
    // Tercera moneda: dejamos igual que la base
    extraLines.push(percLine);
  }

  const {
    status: postingsStatus,
    data: postingsResp,
    ok: batchOk,
    okDetails,
  } = await sendAccountingPostingsMultipart({ objkey, postingJson, extraLines });

  if (!batchOk) {
    const err = new Error(`Batch postings not OK (details=${okDetails})`);
    (err as any).status = postingsStatus;
    (err as any).batchDetails = okDetails;
    (err as any).batchRaw = postingsResp;
    throw err;
  }

  // 12) FINISH → OBTENER InvoiceId (value)
  const finishBody1 = {
    Objkey: objkey,
    Identity: String(header.Identity ?? "").trim(),
    UpdateHeader: false,
    IsZeroInv: false,
  };
  const rFinish1 = await finishInvoice(finishBody1);
  const invoiceIdValue = String(rFinish1?.data?.value ?? "").trim();

  logger.info(
    { postingsStatus, finishStatus: rFinish1.status, invoiceIdValue },
    "PERCEPTIONS+POSTING+PDF – STEP P3 - Finish OK (InvoiceId obtenido)"
  );

  if (!invoiceIdValue) {
    throw new Error(
      "No se obtuvo el InvoiceId (value) del finishInvoice."
    );
  }

  // 13) OBTENER url y filename del PDF desde Xtract
  const { url: fileUrl, filename } = await getInvoiceFileUrl(input.invoiceId);
  if (!fileUrl || !filename) {
    throw new Error("No se obtuvo url/filename desde Xtract file_url.");
  }

  // 14) CreateAndConnect → DocKeys
  const createPayload: CreateAndConnectBody = {
    LuName: "ManSuppInvoice",
    KeyRef: `COMPANY=${company}^INVOICE_ID=${invoiceIdValue}^`,
    DocClass: "INVOICE",
    DocNo: null,
    DocSheet: null,
    DocRev: null,
    DocTitle: filename,
    FormatSize: null,
    CreateFileRef: "TRUE",
  };

  const docKeys = await createAndConnectDocument(createPayload);
  const { ContextDocClass, ContextDocNo, ContextDocSheet, ContextDocRev } =
    docKeys || {};

  logger.info(
    { ContextDocClass, ContextDocNo, ContextDocSheet, ContextDocRev },
    "PERCEPTIONS+POSTING+PDF – STEP P4 - CreateAndConnect OK (DocKeys)"
  );

  if (!ContextDocClass || !ContextDocNo || !ContextDocSheet || !ContextDocRev) {
    throw new Error("CreateAndConnect no devolvió DocKeys completos.");
  }

  // 15) Descargar PDF como binario
  const pdfResp = await axios.get<ArrayBuffer>(fileUrl, {
    responseType: "arraybuffer",
    timeout: 120000,
  });
  const fileBuffer = Buffer.from(pdfResp.data);

  // 16) Subir binario vía PATCH FileData
  await uploadOriginalFileData({
    docClass: ContextDocClass,
    docNo: ContextDocNo,
    docSheet: ContextDocSheet,
    docRev: ContextDocRev,
    filename, // en claro; en el client se transforma a base64 para header
    fileBuffer,
  });

  logger.info(
    {
      docClass: ContextDocClass,
      docNo: ContextDocNo,
      docSheet: ContextDocSheet,
      docRev: ContextDocRev,
    },
    "PERCEPTIONS+POSTING+PDF – STEP P5 - FileData PATCH OK"
  );

  // ❌ Sin segundo Finish

  return {
    invoiceNo,
    objkey,
    postStatus,
    patchStatus,
    lineStatus: rLine.status,
    postingsStatus,
    finishStatus: rFinish1.status,
    invoiceIdValue,
    createAndConnect: {
      DocClass: ContextDocClass,
      DocNo: ContextDocNo,
      DocSheet: ContextDocSheet,
      DocRev: ContextDocRev,
    },
    uploadStatus: 200,
  };
}
