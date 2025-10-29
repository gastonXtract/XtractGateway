// src/usecases/submitInvoiceWithLineAndTaxesNoPO.ts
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
import {
  createSourceLineFromLineObj,
  createTaxItem,
  saveToSrcTaxItemTable,
} from "../services/ifs/perceptionsClient.js";
import {
  buildTaxItemPayload,
  pickIvaInfo,
  sumOtherTaxesAmount,
} from "../mapping/taxitems.mapper.js";
import { logger } from "../utils/logger.js";

type Input = {
  invoiceId: number;
  companyOverride?: string;
  ivaPctOverride?: number;
  montoEsNetoOverride?: boolean;
};

export async function submitInvoiceWithLineAndTaxesNoPO(input: Input) {
  // 1) Traer invoice Xtract
  const inv = await getInvoiceById(input.invoiceId);

  // 2) Company
  const company = determineCompany(inv, undefined, input.companyOverride);

  // 3) Identity IFS
  const identity = rules.Identity(inv).Identity;

  // 4) TC
  const rate = await getLatestCurrencyRate({
    company,
    currencyCode: inv.currency || "ARS",
    date: inv.date,
  });

  // 5) Recipient
  const recipient = identity
    ? await getInvoiceRecipient({ company, supplierIdentity: identity })
    : null;

  // 6) IVA config
  const ivaPct =
    typeof input.ivaPctOverride === "number"
      ? input.ivaPctOverride
      : env.app.defaultIvaPct;
  const montoEsNeto =
    typeof input.montoEsNetoOverride === "boolean"
      ? input.montoEsNetoOverride
      : true;

  // 7) Header
  const header = mapXtractToIFS({
    inv,
    rate,
    recipient,
    ivaPct,
    montoEsNeto,
    company,
  });

  // 8) POST header
  const { objkey: headerObjkey, status: postStatus } =
    await createVirtualInvoice(header);
  logger.info({ postStatus, headerObjkey }, "IFS POST header OK");

  // 9) PATCH header
  const { status: patchStatus } = await updateVirtualInvoice(
    headerObjkey,
    header
  );
  logger.info({ patchStatus, headerObjkey }, "IFS PATCH header OK");

  // 10) Línea
  const linePayload = buildIfsInvoiceLine(headerObjkey, header);
  const { status: lineStatus, lineObjkey } = await createVirtualInvoiceItem(
    headerObjkey,
    linePayload
  );
  logger.info({ lineStatus, lineObjkey }, "IFS POST line OK");

  if (!lineObjkey) {
    throw new Error(
      "IFS line creation did not return Objkey (needed for SourceLines)"
    );
  }

  // 11) SourceLine (para impuestos/percepciones)
  const { sourceLineObjkey, status: srcStatus } =
    await createSourceLineFromLineObj(lineObjkey);
  logger.info({ srcStatus, sourceLineObjkey }, "IFS POST SourceLines OK");

  // 12) TaxItems (dos veces)
  const taxesArr = Array.isArray((inv as any).taxes) ? (inv as any).taxes : [];

  // 12.1) IVA 27 (toma amount de iva_27)
  const iva27Amt = pickIvaInfo(taxesArr);
  const ivaItemPayload = buildTaxItemPayload({
    header,
    company,
    transactionCompany: (inv as any)?.transaction_company ?? null,
    baseAmount: header.NetCurrAmount,
    taxAmount: 1,
    taxCode: "IVA_CF27",
    taxType: "Tax",
    taxPercentage: 27,
    deductiblePct: 100,
    parentObjkey: sourceLineObjkey,
    refs: { r2: header.SeriesId, r3: header.InvoiceNo },
  });
  const { status: tax1Status } = await createTaxItem(
    sourceLineObjkey,
    ivaItemPayload
  );
  logger.info({ tax1Status, iva27Amt }, "IFS POST TaxItems IVA 27 OK");

  // 12.2) Percepciones: suma de todos los taxes menos iva_27
  const othersAmt = sumOtherTaxesAmount(taxesArr);
  const percItemPayload = buildTaxItemPayload({
    header,
    company,
    transactionCompany: (inv as any)?.transaction_company ?? null,
    baseAmount: header.NetCurrAmount,
    taxAmount: othersAmt,
    taxCode: "PIB_BACOMPRAS",  // <- corregido
    taxType: "Tax",
    taxPercentage: 7.0,
    deductiblePct: 0,
    parentObjkey: sourceLineObjkey,
    refs: { r2: header.SeriesId, r3: header.InvoiceNo },
  });
  const { status: tax2Status } = await createTaxItem(
    sourceLineObjkey,
    percItemPayload
  );
  logger.info({ tax2Status, othersAmt }, "IFS POST TaxItems PERCEPCIONES OK");

  // 13) Guardar impuestos en tabla
  const { status: saveTaxStatus } =
    await saveToSrcTaxItemTable(sourceLineObjkey);
  logger.info({ saveTaxStatus }, "IFS SaveToSrcTaxItemTable OK");

  // 14) FinishInvoice (según tu requerimiento para este endpoint)
  const { status: finishStatus } = await finishInvoice({
    Objkey: headerObjkey,
    Identity: header.Identity,
    UpdateHeader: true,
    IsZeroInv: true,
  });
  logger.info({ finishStatus }, "IFS FinishInvoice OK");

  return {
    headerObjkey,
    lineObjkey,
    sourceLineObjkey,
    postStatus,
    patchStatus,
    lineStatus,
    srcStatus,
    tax1Status,
    tax2Status,
    saveTaxStatus,
    finishStatus,
    linePayload,
    ivaItemPayload,
    percItemPayload,
  };
}
