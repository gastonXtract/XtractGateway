// src/usecases/submitInvoiceWithLineNoPO.ts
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
import type { IfsInvoiceLine } from "../domain/ifs.type.js";
import {
  pickIvaInfo,
  sumOtherTaxesAmount,
} from "../mapping/taxitems.mapper.js";

type Input = {
  invoiceId: number;
  companyOverride?: string;
  ivaPctOverride?: number;
  montoEsNetoOverride?: boolean;
};

export async function submitInvoiceWithLineNoPO(input: Input) {
  // 1) Xtract
  const inv = await getInvoiceById(input.invoiceId);

  // 2) Company
  const company = determineCompany(inv, undefined, input.companyOverride);

  // 3) Identity IFS
  const identityFromAux = inv.imputations?.auxiliar6
    ? String(inv.imputations.auxiliar6).trim()
    : undefined;
  const effectiveIdentity =
    identityFromAux && identityFromAux.length > 0
      ? identityFromAux
      : rules.Identity(inv).Identity;

  // 4) Tipo de cambio
  const rate = await getLatestCurrencyRate({
    company,
    currencyCode: inv.currency || "ARS",
    date: inv.date,
  });

  // 5) Recipient / PayTerms
  const recipient = effectiveIdentity
    ? await getInvoiceRecipient({
        company,
        supplierIdentity: effectiveIdentity,
      })
    : null;

  // 6) IVA / flags (mantiene compat)
  const ivaPct =
    typeof input.ivaPctOverride === "number"
      ? input.ivaPctOverride
      : env.app.defaultIvaPct;
  const montoEsNeto =
    typeof input.montoEsNetoOverride === "boolean"
      ? input.montoEsNetoOverride
      : true;

  // 7) Header mapeado
  const header = mapXtractToIFS({
    inv,
    rate,
    recipient,
    ivaPct,
    montoEsNeto,
    company,
  });

  // 8) POST header
  const { objkey, status: postStatus } = await createVirtualInvoice(header);
  logger.info({ postStatus, objkey }, "IFS POST header OK");

  // 9) PATCH header
  const { status: patchStatus } = await updateVirtualInvoice(objkey, header);
  logger.info({ patchStatus, objkey }, "IFS PATCH header OK");

  // ========= LÓGICA DE LÍNEAS =========
  const taxesArr = Array.isArray((inv as any).taxes) ? (inv as any).taxes : [];

  const iva = pickIvaInfo(taxesArr); // {code, pct, amount} | null
  const othersAmt = sumOtherTaxesAmount(taxesArr); // puede ser negativo/positivo/0

  let ivaLinePayload: IfsInvoiceLine | undefined;
  let lineStatus1: number | undefined;

  let iva0LinePayload: IfsInvoiceLine | undefined;
  let lineStatus2: number | undefined;

  // A) Si hay IVA (21/24/27) => crear línea IVA_CFxx con su monto
  if (iva) {
    ivaLinePayload = buildIfsInvoiceLine(objkey, header, {
      vatCode: iva.code,
      vatPercentage: iva.pct,
      vatAmountOverride: iva.amount,
      totalTaxAmountOverride: iva.amount, // espejo de tu planilla
      description: `IVA ${iva.pct}%`,
    });
    const r1 = await createVirtualInvoiceItem(objkey, ivaLinePayload);
    lineStatus1 = r1.status;
    logger.info({ lineStatus1, objkey, iva }, `IFS POST line ${iva.code} OK`);
  }

  // B) Línea IVA_CF0:
  //    - Si hay "otros" taxes (≠ IVA), crear con suma (incluye negativos) y netOverride igual a esa suma.
  //    - Si NO hay IVA ni otros taxes => una sola línea IVA_CF0 con net = base de la factura (header.NetCurrAmount) y 0 impuestos.
  const mustCreateOnlyIva0 = !iva && othersAmt === 0;

  if (othersAmt !== 0) {
    iva0LinePayload = buildIfsInvoiceLine(objkey, header, {
      vatCode: "IVA_CF0",
      vatPercentage: 0,
      vatAmountOverride: 0,
      totalTaxAmountOverride: othersAmt,
      netAmountOverride: Math.abs(othersAmt), // Net para esta línea: base = magnitud de percepciones
      description: "Percepciones/Impuestos",
    });
    const r2 = await createVirtualInvoiceItem(objkey, iva0LinePayload);
    lineStatus2 = r2.status;
    logger.info(
      { lineStatus2, objkey, othersAmt },
      "IFS POST line IVA_CF0 (percepciones) OK"
    );
  } else if (mustCreateOnlyIva0) {
    // sin IVA y sin otros => única línea IVA_CF0 con neto de la factura
    iva0LinePayload = buildIfsInvoiceLine(objkey, header, {
      vatCode: "IVA_CF0",
      vatPercentage: 0,
      vatAmountOverride: 0,
      totalTaxAmountOverride: 0,
      netAmountOverride: header.NetCurrAmount, // base de la factura
      description: "Sin IVA / Sin percepciones",
    });
    const r2 = await createVirtualInvoiceItem(objkey, iva0LinePayload);
    lineStatus2 = r2.status;
    logger.info(
      { lineStatus2, objkey },
      "IFS POST line IVA_CF0 (sin IVA ni percepciones) OK"
    );
  }

  // 12) Finish
  const finishBody = {
    Objkey: objkey,
    Identity: header.Identity,
    UpdateHeader: false,
    IsZeroInv: false,
  };
  const { status: finishStatus } = await finishInvoice(finishBody);
  logger.info({ finishStatus, objkey }, "IFS FinishInvoice OK");

  return {
    objkey,
    postStatus,
    patchStatus,
    lineStatus1,
    lineStatus2,
    finishStatus,
    ivaLinePayload,
    iva0LinePayload,
    debug: {
      ivaFound: iva,
      othersAmt,
    },
  };
}
