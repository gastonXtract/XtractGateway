// src/usecases/submitInvoiceWithLineNoPO.ts
import { getInvoiceById } from '../services/xtract/xtractClient.js';
import { getLatestCurrencyRate } from '../services/ifs/currencyRatesClient.js';
import { getInvoiceRecipient } from '../services/ifs/supplierAnalysisClient.js';
import { determineCompany, rules } from '../mapping/rules.js';
import { env } from '../config/env.js';
import { mapXtractToIFS } from '../mapping/invoice.mapper.js';
import { buildIfsInvoiceLine } from '../mapping/line.mapper.js';
import {
  createVirtualInvoice,
  updateVirtualInvoice,
  createVirtualInvoiceItem,
  finishInvoice,
} from '../services/ifs/manualSupplierInvoiceAssistantClient.js';
import { logger } from '../utils/logger.js';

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
  const identity = rules.Identity(inv).Identity;

  // 4) Tipo de cambio
  const rate = await getLatestCurrencyRate({
    company,
    currencyCode: inv.currency || 'ARS',
    date: inv.date,
  });

  // 5) Recipient / PayTerms
  const recipient = identity
    ? await getInvoiceRecipient({ company, supplierIdentity: identity })
    : null;

  // 6) IVA
  const ivaPct = typeof input.ivaPctOverride === 'number' ? input.ivaPctOverride : env.app.defaultIvaPct;
  const montoEsNeto = typeof input.montoEsNetoOverride === 'boolean' ? input.montoEsNetoOverride : true;

  // 7) Map a cabecera IFS
  const header = mapXtractToIFS({ inv, rate, recipient, ivaPct, montoEsNeto, company });

  // 8) POST cabecera → Objkey
  const { objkey, status: postStatus } = await createVirtualInvoice(header);
  logger.info({ postStatus, objkey }, 'IFS POST header OK');

  // 9) PATCH cabecera
  const { status: patchStatus } = await updateVirtualInvoice(objkey, header);
  logger.info({ patchStatus, objkey }, 'IFS PATCH header OK');

  // 10) Construir línea y POST línea
  const line = buildIfsInvoiceLine(objkey, header);
  const { status: lineStatus } = await createVirtualInvoiceItem(objkey, line);
  logger.info({ lineStatus, objkey }, 'IFS POST line OK');

  // 11) FinishInvoice
  const finishBody = {
    Objkey: objkey,
    Identity: header.Identity,
    UpdateHeader: false,
    IsZeroInv: false,
  };
  const { status: finishStatus } = await finishInvoice(finishBody);
  logger.info({ finishStatus, objkey }, 'IFS FinishInvoice OK');

  return { objkey, postStatus, patchStatus, lineStatus, finishStatus };
}
