// src/usecases/submitInvoiceNoPO.ts
import { getInvoiceById } from "../services/xtract/xtractClient.js";
import { getLatestCurrencyRate } from "../services/ifs/currencyRatesClient.js";
import { getInvoiceRecipient } from "../services/ifs/supplierAnalysisClient.js";
import { mapXtractToIFS } from "../mapping/invoice.mapper.js";
import { determineCompany, rules } from "../mapping/rules.js";
import { env } from "../config/env.js";
import {
  createVirtualInvoice,
  updateVirtualInvoice,
} from "../services/ifs/manualSupplierInvoiceAssistantClient.js";
import { logger } from "../utils/logger.js";

type Input = {
  invoiceId: number;
  companyOverride?: string;
  ivaPctOverride?: number;
  montoEsNetoOverride?: boolean;
};

export async function submitInvoiceNoPO(input: Input) {
  // 1) Traemos factura Xtract
  const inv = await getInvoiceById(input.invoiceId);

  // 2) Company desde Xtract (imputations.auxiliar3) / override / env
  const company = determineCompany(
    inv,
    /* sheetCompany */ undefined,
    input.companyOverride
  );

  // 3) Identity IFS (numérico, p.ej. "1640") para SupplierAnalysis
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

  // 5) Recipient / PayTerms (por Identity IFS)
  const recipient = effectiveIdentity
    ? await getInvoiceRecipient({
        company,
        supplierIdentity: effectiveIdentity,
      })
    : null;

  // 6) IVA / monto neto flags
  const ivaPct =
    typeof input.ivaPctOverride === "number"
      ? input.ivaPctOverride
      : env.app.defaultIvaPct;

  const montoEsNeto =
    typeof input.montoEsNetoOverride === "boolean"
      ? input.montoEsNetoOverride
      : true;

  // 7) Mapeo a payload IFS
  const payload = mapXtractToIFS({
    inv,
    rate,
    recipient,
    ivaPct,
    montoEsNeto,
    company,
  });

  // 8) POST -> obtener Objkey
  const { objkey, status: postStatus } = await createVirtualInvoice(payload);
  logger.info({ postStatus, objkey }, "IFS POST ManSuppInvoiceVirtualSet OK");

  // 9) PATCH con el mismo payload
  const { status: patchStatus } = await updateVirtualInvoice(objkey, payload);
  logger.info({ patchStatus, objkey }, "IFS PATCH ManSuppInvoiceVirtualSet OK");

  // 10) Devolvemos datos útiles al caller
  return {
    objkey,
    postStatus,
    patchStatus,
  };
}
