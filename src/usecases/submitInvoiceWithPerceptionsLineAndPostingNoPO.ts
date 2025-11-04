// src/usecases/submitInvoiceWithPerceptionsLineAndPostingNoPO.ts
import { getInvoiceById } from "../services/xtract/xtractClient.js";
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
import { logger } from "../utils/logger.js";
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

type Input = {
  invoiceId: number;
  companyOverride?: string;
  ivaPctOverride?: number;
  montoEsNetoOverride?: boolean;
};

export async function submitInvoiceWithPerceptionsLineAndPostingNoPO(input: Input) {
  // 1) Xtract
  const inv = await getInvoiceById(input.invoiceId);
  const invoiceNo = rules.InvoiceNo(inv).InvoiceNo;

  // 2) Company
  const company = determineCompany(inv, undefined, input.companyOverride);

  // 3) Identity para SupplierAnalysis (preferimos la de header: auxiliar6)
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

  // 7) Header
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
      },
      headerFull: header,
    },
    "PERCEPTIONS+POSTING – STEP P1A - Header listo"
  );

  // 8) POST + PATCH header
  const { objkey, status: postStatus } = await createVirtualInvoice(header);
  logger.info({ postStatus, objkey }, "PERCEPTIONS+POSTING – STEP P1B - POST header OK");

  const { status: patchStatus } = await updateVirtualInvoice(objkey, header);
  logger.info({ patchStatus, objkey }, "PERCEPTIONS+POSTING – STEP P1C - PATCH header OK");

  // 9) Crear línea base (IVA si existe, sino IVA0)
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

  const baseVatAmount = Number(vat?.amount ?? 0) || 0;

  const baseLinePayload: IfsInvoiceLine = buildIfsInvoiceLine(objkey, header, {
    vatCode: baseVatCode,
    vatPercentage: vatPct,
    vatAmountOverride: baseVatAmount,
    totalTaxAmountOverride: baseVatAmount,
    description: vatPct ? `Línea base percepciones (IVA ${vatPct}%)` : "Línea base percepciones (IVA 0%)",
  });

  const rLine = await createVirtualInvoiceItem(objkey, baseLinePayload);
  const lineObjkey = rLine?.lineObjkey ?? null;

  logger.info(
    { objkey, lineStatus: rLine.status, lineObjkey, baseVatCode, baseVatPct: vatPct, baseVatAmount },
    "PERCEPTIONS+POSTING – STEP P2A - Línea base OK"
  );

  if (!lineObjkey) {
    throw new Error("No se obtuvo Objkey de la línea base (requerido para SourceLines).");
  }

  // 10) Percepciones detectadas
  const perceptions: PerceptionItem[] = buildPerceptions(inv as XtractInvoice);
  const hasAnyPerception = perceptions.length > 0;

  // Si no hay percepciones, seguimos el flujo normal (postings + finish)
  if (!hasAnyPerception) {
    const postingJson = buildAccountingPostingBody({
      objkey,
      header,
      inv,
      optionalVatCode: baseVatCode,
    });

    const { status: postingsStatus, data: postingsResp, ok: batchOk, okDetails } =
      await sendAccountingPostingsMultipart({ objkey, postingJson });

    if (!batchOk) {
      const err = new Error(`Batch postings not OK (details=${okDetails})`);
      (err as any).status = postingsStatus;
      (err as any).batchDetails = okDetails;
      (err as any).batchRaw = postingsResp;
      throw err;
    }

    const finishBody = {
      Objkey: objkey,
      Identity: String(header.Identity ?? "").trim(),
      UpdateHeader: false,
      IsZeroInv: false,
    };
    const rFinish = await finishInvoice(finishBody);

    return {
      invoiceNo,
      objkey,
      postStatus,
      patchStatus,
      lineStatus: rLine.status,
      postingsStatus,
      finishStatus: rFinish.status,
      debug: { perceptionsCount: 0, message: "Sin percepciones → flujo clásico" },
    };
  }

  // 11) PASO 1 – Crear SourceLine (para la línea base)
  const srcResp = await createSourceLineForItem({
    SourceObjkey: lineObjkey,            // Objkey de la línea (NO el header)
    CalcBase: "NET_BASE",
    PackageName: "MAN_SUPP_INVOICE_API",
  });

  // 👇 CORRECCIÓN: el client retorna { status, objkey, data }
  const srcLineObjkey =
    srcResp.objkey ||
    (srcResp as any)?.Objkey ||
    (srcResp as any)?.data?.Objkey ||
    (srcResp as any)?.data?.keyref ||
    null;

  if (!srcLineObjkey) {
    logger.error({ srcResp }, "IFS SourceLines - respuesta sin Objkey");
    throw new Error("No se obtuvo Objkey del SourceLine.");
  }

  // 12) PASO 2 – Agregar percepciones (TaxItems)
  for (const p of perceptions) {
    const taxItem = buildRequiredTaxItemPayload({
      header,
      lineObjkey,      // usamos la línea base para cifras base (si aplica)
      srcLineObjkey,   // el ParentObjkey DEBE ser éste
      p,
    });

    // 🔒 Aseguramos ParentObjkey = srcLineObjkey (igual a la URL del POST)
    (taxItem as any).ParentObjkey = srcLineObjkey;

    await postTaxItemToSourceLine(srcLineObjkey, taxItem);
  }

  // 13) PASO 3 – Guardar percepciones
  await saveSourceLineTaxItems(srcLineObjkey);

  logger.info({ srcLineObjkey, count: perceptions.length }, "PERCEPTIONS+POSTING – STEP P2C - Percepciones guardadas");

  // 14) POSTINGS (multipart/mixed) ANTES de finish
  //    Si hay percepciones, usamos como optionalVatCode la baseVatCode (o IVA_CF0 si no hay IVA)
  const optionalVatCode = baseVatCode || "IVA_CF0";
  const postingJson = buildAccountingPostingBody({
    objkey,
    header,
    inv,
    optionalVatCode,
  });

  const {
    status: postingsStatus,
    data: postingsResp,
    ok: batchOk,
    okDetails,
  } = await sendAccountingPostingsMultipart({ objkey, postingJson });

  if (!batchOk) {
    const err = new Error(`Batch postings not OK (details=${okDetails})`);
    (err as any).status = postingsStatus;
    (err as any).batchDetails = okDetails;
    (err as any).batchRaw = postingsResp;
    throw err;
  }

  // 15) FINISH
  const finishBody = {
    Objkey: objkey,
    Identity: String(header.Identity ?? "").trim(),
    UpdateHeader: false,
    IsZeroInv: false,
  };
  const rFinish = await finishInvoice(finishBody);

  logger.info(
    { postingsStatus, finishStatus: rFinish.status, objkey },
    "PERCEPTIONS+POSTING – STEP P3/P4 - Postings & Finish OK"
  );

  return {
    invoiceNo,
    objkey,
    postStatus,
    patchStatus,
    lineStatus: rLine.status,
    postingsStatus,
    finishStatus: rFinish.status,
    debug: {
      perceptionsCount: perceptions.length,
      srcLineObjkey,
      baseVatCode,
      baseVatPct: vatPct,
      baseVatAmount,
    },
  };
}
