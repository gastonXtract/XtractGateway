// src/usecases/processInvoiceNoPO.ts
import { getInvoiceById } from "../services/xtract/xtractClient.js";
import { getLatestCurrencyRate } from "../services/ifs/currencyRatesClient.js";
import { getInvoiceRecipient } from "../services/ifs/supplierAnalysisClient.js";
import { mapXtractToIFS } from "../mapping/invoice.mapper.js";
import { determineCompany, rules } from "../mapping/rules.js";
import { env } from "../config/env.js";

type Input = {
  invoiceId: number;
  companyOverride?: string;
  ivaPctOverride?: number;
  montoEsNetoOverride?: boolean;
};

export async function processInvoiceNoPO(input: Input) {
  const inv = await getInvoiceById(input.invoiceId);

  // 1) Company según reglas/sheet/override
  const company = determineCompany(
    inv,
    /* sheetCompany */ undefined,
    input.companyOverride
  );

  // 2) Identity IFS (numérico, ej "1640") para llamar SupplierAnalysis
  const identityFromAux = inv.imputations?.auxiliar6
    ? String(inv.imputations.auxiliar6).trim()
    : undefined;
  const effectiveIdentity =
    identityFromAux && identityFromAux.length > 0
      ? identityFromAux
      : rules.Identity(inv).Identity;

  // 3) Tipo de cambio (usar currency y fecha de la factura)
  const rate = await getLatestCurrencyRate({
    company,
    currencyCode: inv.currency || "ARS",
    date: inv.date,
  });

  // 4) Invoice recipient / pay terms (filtra por Identity IFS)
  const recipient = effectiveIdentity
    ? await getInvoiceRecipient({
        company,
        supplierIdentity: effectiveIdentity,
      })
    : null;
  
    // 5) IVA por defecto o override
  const ivaPct =
    typeof input.ivaPctOverride === "number"
      ? input.ivaPctOverride
      : env.app.defaultIvaPct;

  const montoEsNeto =
    typeof input.montoEsNetoOverride === "boolean"
      ? input.montoEsNetoOverride
      : true;

  // 6) Map a IFS
  const mapped = mapXtractToIFS({
    inv,
    rate,
    recipient,
    ivaPct,
    montoEsNeto,
    company,
  });

  return mapped;
}
