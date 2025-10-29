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
import { pickIvaInfo, sumOtherTaxesAmount } from "../mapping/taxitems.mapper.js";
import { buildAccountingPostingBody } from "../mapping/posting.mapper.js";
import { sendAccountingPostingsMultipart } from "../services/ifs/accountingPostingsClient.js";

type Input = {
  invoiceId: number;
  companyOverride?: string;
  ivaPctOverride?: number;
  montoEsNetoOverride?: boolean;
};

export async function submitInvoiceWithLineAndPostingNoPO(input: Input) {
  // 1) Xtract
  const inv = await getInvoiceById(input.invoiceId);

  const invoiceNo = rules.InvoiceNo(inv).InvoiceNo;
  
   // 2) Company
  const company = determineCompany(inv, undefined, input.companyOverride);

  // 3) Identity para SupplierAnalysis:
  //    Preferimos la misma identidad que irá en el header (auxiliar6).
  const identityFromAux = (inv.imputations?.auxiliar6 ?? "").toString().trim();
  const identityForLookup =
    identityFromAux !== "" ? identityFromAux : rules.Identity(inv).Identity;

  // 4) Rate
  const rate = await getLatestCurrencyRate({
    company,
    currencyCode: inv.currency || "ARS",
    date: inv.date,
  });

  // 5) Recipient (para PayTermId / InvoiceRecipient)
  const recipient = identityForLookup
    ? await getInvoiceRecipient({
        company,
        supplierIdentity: identityForLookup,
      })
    : null;

  // 6) IVA flags (compat)
  const ivaPct =
    typeof input.ivaPctOverride === "number"
      ? input.ivaPctOverride
      : env.app.defaultIvaPct;
  const montoEsNeto =
    typeof input.montoEsNetoOverride === "boolean"
      ? input.montoEsNetoOverride
      : true;

  // 7) Header (Identity sale de auxiliar6)
  const header: IfsMappedInvoice = mapXtractToIFS({
    inv,
    rate,
    recipient,
    ivaPct,
    montoEsNeto,
    company,
  });

  // ⛳️ Ajuste puntual: si el header quedó sin PayTermId pero SupplierAnalysis lo trajo,
  // lo colocamos para no “vaciar” lo que IFS espera.
  if (!header.PayTermId || String(header.PayTermId).trim() === "") {
    const pt = (recipient?.PayTermId ?? "").toString().trim();
    if (pt) header.PayTermId = pt;
  }

  logger.info(
    {
      step: "1A",
      company,
      identityFromHeader: header.Identity,
      identityForLookup,
      ivaPct,
      montoEsNeto,
      headerPreview: {
        Company: header.Company,
        Identity: header.Identity,
        InvoiceNo: header.InvoiceNo,
        SeriesId: header.SeriesId,
        InvoiceRecipient: header.InvoiceRecipient,
        PayTermId: header.PayTermId,
      },
      supplierAnalysisPreview: recipient
        ? {
            PayTermId: recipient.PayTermId,
            InvoiceRecipient: recipient.InvoiceRecipient,
          }
        : null,
      headerFull: header,
    },
    "STEP 1A - Building header payload (READY TO SEND)"
  );
  console.log("====== HEADER ABOUT TO SEND (FULL) ======");
  console.log(JSON.stringify(header, null, 2));
  console.log("=========================================");

  // 8) POST header
  const { objkey, status: postStatus } = await createVirtualInvoice(header);
  logger.info({ postStatus, objkey }, "STEP 1B - IFS POST header OK");

  // 9) PATCH header
  const { status: patchStatus } = await updateVirtualInvoice(objkey, header);
  logger.info({ patchStatus, objkey }, "STEP 1C - IFS PATCH header OK");

  // ========= LÍNEAS =========
  const taxesArr = Array.isArray((inv as any).taxes) ? (inv as any).taxes : [];
  const iva = pickIvaInfo(taxesArr); // { code, pct, amount } | null
  const othersAmt = sumOtherTaxesAmount(taxesArr); // suma con signo

  logger.info({ objkey, iva, othersAmt }, "STEP 2A - About to create lines");

  let ivaLinePayload: IfsInvoiceLine | undefined;
  let lineStatus1: number | undefined;

  let iva0LinePayload: IfsInvoiceLine | undefined;
  let lineStatus2: number | undefined;

  // A) Línea de IVA si corresponde (21/24/27)
  if (iva) {
    ivaLinePayload = buildIfsInvoiceLine(objkey, header, {
      vatCode: iva.code,
      vatPercentage: iva.pct,
      vatAmountOverride: iva.amount,
      totalTaxAmountOverride: iva.amount,
      description: `IVA ${iva.pct}%`,
    });
    const r1 = await createVirtualInvoiceItem(objkey, ivaLinePayload);
    lineStatus1 = r1.status;
    logger.info(
      { lineStatus1, objkey, iva },
      `STEP 2B - IFS POST line ${iva.code} OK`
    );
  }

  // B) Línea IVA_CF0 para “otros taxes” (si ≠ 0) o única línea cuando no hay IVA ni otros
  const mustCreateOnlyIva0 = !iva && othersAmt === 0;

  if (othersAmt !== 0) {
    iva0LinePayload = buildIfsInvoiceLine(objkey, header, {
      vatCode: "IVA_CF0",
      vatPercentage: 0,
      vatAmountOverride: 0,
      totalTaxAmountOverride: othersAmt,
      netAmountOverride: Math.abs(othersAmt),
      description: "Percepciones/Impuestos",
    });
    const r2 = await createVirtualInvoiceItem(objkey, iva0LinePayload);
    lineStatus2 = r2.status;
    logger.info(
      { lineStatus2, objkey, othersAmt },
      "STEP 2C - IFS POST line IVA_CF0 (percepciones) OK"
    );
  } else if (mustCreateOnlyIva0) {
    iva0LinePayload = buildIfsInvoiceLine(objkey, header, {
      vatCode: "IVA_CF0",
      vatPercentage: 0,
      vatAmountOverride: 0,
      totalTaxAmountOverride: 0,
      netAmountOverride: header.NetCurrAmount,
      description: "Sin IVA / Sin percepciones",
    });
    const r2 = await createVirtualInvoiceItem(objkey, iva0LinePayload);
    lineStatus2 = r2.status;
    logger.info(
      { lineStatus2, objkey },
      "STEP 2D - IFS POST line IVA_CF0 (sin IVA ni percepciones) OK"
    );
  }

  // ========= POSTINGS (multipart/mixed) =========
  const optionalVatCode = iva?.code ?? (othersAmt !== 0 ? "IVA_CF0" : undefined);

  const postingArgs: {
    objkey: string;
    header: IfsMappedInvoice;
    inv: XtractInvoice;
    optionalVatCode?: string;
  } = {
    objkey,
    header,
    inv,
    ...(optionalVatCode ? { optionalVatCode } : {}),
  };

  const postingJson = buildAccountingPostingBody(postingArgs);

  logger.info({ objkey, optionalVatCode }, "STEP 3A - Building postings payload");

  const {
    status: postingsStatus,
    data: postingsResp,
    ok: batchOk,
    okDetails,
  } = await sendAccountingPostingsMultipart({ objkey, postingJson });

  logger.info({ postingsStatus, objkey }, "STEP 3B - IFS POST accounting postings OK");

  if (!batchOk) {
    const err = new Error(`Batch postings not OK (details=${okDetails})`);
    (err as any).status = postingsStatus;
    (err as any).batchDetails = okDetails;
    (err as any).batchRaw = postingsResp;
    throw err;
  }

  // ========= FINISH =========
  const finishBody = {
    Objkey: objkey,
    Identity: String(header.Identity ?? "").trim(),
    UpdateHeader: false,
    IsZeroInv: false,
  };

  logger.info({ finishBody }, "STEP 4A - About to call IFS FinishInvoice");

  const r = await finishInvoice(finishBody);
  const finishStatus = r.status;
  const finishData = r.data;

  logger.info({ finishStatus, objkey }, "STEP 4B - IFS FinishInvoice OK");

    return {
    // NEW: devolvemos invoiceNo
    invoiceNo,
    objkey,
    postStatus,
    patchStatus,
    lineStatus1,
    lineStatus2,
    postingsStatus,
    finishStatus,
    ivaLinePayload,
    iva0LinePayload,
    postingJson,
    postingsResp,
    debug: {
      ivaFound: iva,
      othersAmt,
      okDetails,
      finishData,
    },
  };
}
