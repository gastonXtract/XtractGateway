import axios from 'axios';
import { logger } from '../utils/logger.js';

import { getInvoiceById, getInvoiceFileUrl } from '../services/xtract/xtractClient.js';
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
import type { IfsInvoiceLine, IfsMappedInvoice } from '../domain/ifs.type.js';
import type { XtractInvoice } from '../domain/xtract.types.js';

// Solo el builder. SIN computePostingTaxTotals.
import { buildAccountingPostingBody } from '../mapping/posting.mapper.js';
import { sendAccountingPostingsMultipart } from '../services/ifs/accountingPostingsClient.js';

import {
  buildPerceptions,
  buildRequiredTaxItemPayload,
  type PerceptionItem,
} from '../mapping/perceptions.mapper.js';
import {
  createSourceLineForItem,
  postTaxItemToSourceLine,
  saveSourceLineTaxItems,
} from '../services/ifs/sourceLinesClient.js';

import {
  createAndConnectDocument,
  type CreateAndConnectBody,
} from '../services/ifs/documentHomeClient.js';
import { uploadOriginalFileData } from '../services/ifs/documentRevisionHandlingClient.js';

type Input = {
  invoiceId: number;
  companyOverride?: string;
  ivaPctOverride?: number;
  montoEsNetoOverride?: boolean;
};

const toNumber = (n: any): number => {
  if (n === null || n === undefined || n === '') return 0;
  const s = typeof n === 'string' ? n.replace(',', '.') : String(n);
  const v = Number(s);
  return Number.isFinite(v) ? v : 0;
};

const ISO = 'YYYY-MM-DD';
const norm = (s?: string | null) => String(s ?? '').replace(/[\s_]+/g, '').toUpperCase();

function computeInvoiceNoForReport(inv: any): string {
  const aux4 = String(inv?.imputations?.auxiliar4 ?? '').trim();
  if (norm(aux4) === 'COMPINTLNM') return '';
  return rules.InvoiceNo(inv).InvoiceNo ?? '';
}

// ────────────────────────────────────────────────
// HTTP clients locales (para Xtract e IFS directos)
// ────────────────────────────────────────────────
const xtract = axios.create({
  baseURL: env.xtract.apiBase, // e.g. https://api.xtract.app/api/v1
  timeout: 60000,
  headers: env.xtract.apiKey ? { 'X-Api-Key': env.xtract.apiKey } : undefined,
});

const ifs = axios.create({
  baseURL: env.ifs.base, // e.g. https://metropol.../projection/v1
  timeout: 120000,
  auth: env.ifs.user && env.ifs.pass ? { username: env.ifs.user, password: env.ifs.pass } : undefined,
});

// ────────────────────────────────────────────────
// Helpers Xtract status
// ────────────────────────────────────────────────
async function markXtractWithError(invoiceId: number, message: string) {
  try {
    await xtract.put(`/invoices/${invoiceId}`, { accounted: 'with_errors', message });
  } catch (e) {
    logger.error({ invoiceId, err: (e as any)?.message }, 'No se pudo marcar with_errors en Xtract');
  }
}

async function markXtractAsAccounted(invoiceId: number) {
  try {
    await xtract.put(`/invoices/${invoiceId}`, { accounted: 'Factura Contabilizada' });
  } catch (e) {
    logger.error({ invoiceId, err: (e as any)?.message }, 'Se contabilizó en IFS pero no se pudo marcar accounted en Xtract');
  }
}

// ────────────────────────────────────────────────
// Main usecase
// ────────────────────────────────────────────────
export async function submitInvoiceWithPerceptionsLinePostingAndPdfAndContabNoPO(
  input: Input
) {
  // 1) Traer factura desde Xtract
  const inv = await getInvoiceById(input.invoiceId);
  const invoiceNoFromRules = rules.InvoiceNo(inv).InvoiceNo;

  // 2) Determinar company
  const company = determineCompany(inv, undefined, input.companyOverride);

  // 3) Identity (preferir auxiliar6)
  const identityFromAux = (inv.imputations?.auxiliar6 ?? '').toString().trim();
  const identityForLookup = identityFromAux !== '' ? identityFromAux : rules.Identity(inv).Identity;

  // 4) Rate
  const rate = await getLatestCurrencyRate({
    company,
    currencyCode: inv.currency || 'ARS',
    date: inv.date,
  });

  // 5) Recipient
  const recipient = identityForLookup
    ? await getInvoiceRecipient({ company, supplierIdentity: identityForLookup })
    : null;

  // 6) IVA flags
  const ivaPct =
    typeof input.ivaPctOverride === 'number' ? input.ivaPctOverride : env.app.defaultIvaPct;
  const montoEsNeto =
    typeof input.montoEsNetoOverride === 'boolean' ? input.montoEsNetoOverride : true;

  // 7) Header mapeado
  const header: IfsMappedInvoice = mapXtractToIFS({
    inv,
    rate,
    recipient,
    ivaPct,
    montoEsNeto,
    company,
  });

  if (!header.PayTermId || String(header.PayTermId).trim() === '') {
    const pt = (recipient?.PayTermId ?? '').toString().trim();
    if (pt) header.PayTermId = pt;
  }

  logger.info(
    {
      step: 'P1A',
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
    'P1A - Header listo'
  );

  // 8) POST + PATCH header
  const { objkey, status: postStatus } = await createVirtualInvoice(header);
  logger.info({ postStatus, objkey }, 'P1B - POST header OK');

  const { status: patchStatus } = await updateVirtualInvoice(objkey, header);
  logger.info({ patchStatus, objkey }, 'P1C - PATCH header OK');

  // 9) Línea base (IVA detectado o IVA 0). Detectar IVA en taxes.
  const taxesArr = Array.isArray((inv as any).taxes) ? (inv as any).taxes : [];
  const vat = taxesArr.find((t: any) => String(t?.key ?? '').toLowerCase().startsWith('iva_'));
  const vatPct = (() => {
    const k = String(vat?.key ?? '').toLowerCase();
    if (k === 'iva_27') return 27;
    if (k === 'iva_21') return 21;
    if (k.includes('10')) return 10.5;
    return 0;
  })();

  const baseVatCode =
    vatPct === 27 ? 'IVA_CF27' : vatPct === 21 ? 'IVA_CF21' : vatPct === 10.5 ? 'IVA_CF10_5' : 'IVA_CF0';

  const baseVatAmount = toNumber(vat?.amount ?? 0);

  const baseLinePayload: IfsInvoiceLine = buildIfsInvoiceLine(objkey, header, {
    vatCode: baseVatCode,
    vatPercentage: vatPct,
    vatAmountOverride: baseVatAmount,
    totalTaxAmountOverride: baseVatAmount,
    description: vatPct ? `Línea base percepciones (IVA ${vatPct}%)` : 'Línea base percepciones (IVA 0%)',
  });

  const rLine = await createVirtualInvoiceItem(objkey, baseLinePayload);
  const lineObjkey = (rLine as any)?.lineObjkey ?? null;

  logger.info(
    { objkey, lineStatus: rLine.status, lineObjkey, baseVatCode, baseVatPct: vatPct, baseVatAmount },
    'P2A - Línea base OK'
  );

  if (!lineObjkey) throw new Error('No se obtuvo Objkey de la línea base (requerido para SourceLines).');

  // 10) Percepciones
  const perceptions: PerceptionItem[] = buildPerceptions(inv as XtractInvoice);
  if (perceptions.length > 0) {
    const srcResp = await createSourceLineForItem({
      SourceObjkey: lineObjkey,
      CalcBase: 'NET_BASE',
      PackageName: 'MAN_SUPP_INVOICE_API',
    });
    const srcLineObjkey = (srcResp as any)?.objkey ?? null;
    if (!srcLineObjkey) throw new Error('No se obtuvo Objkey del SourceLine.');

    for (const p of perceptions) {
      const taxItem = buildRequiredTaxItemPayload({ header, lineObjkey, srcLineObjkey, p });
      await postTaxItemToSourceLine(srcLineObjkey, taxItem);
    }

    await saveSourceLineTaxItems(srcLineObjkey);
    logger.info({ srcLineObjkey, count: perceptions.length }, 'P2C - Percepciones guardadas');
  }

  // 11) POSTINGS (multipart/mixed) — **UNA sola línea contable**
  const optionalVatCode = baseVatCode || 'IVA_CF0';
  const postingJson = buildAccountingPostingBody({ objkey, header, inv, optionalVatCode });

  const { status: postingsStatus, data: postingsResp, ok: batchOk, okDetails } =
    await sendAccountingPostingsMultipart({ objkey, postingJson, extraLines: [] });

  if (!batchOk) {
    const err = new Error(`Batch postings not OK (details=${okDetails})`) as any;
    (err.status = postingsStatus), (err.batchDetails = okDetails), (err.batchRaw = postingsResp), (err.objkey = objkey);
    throw err;
  }

  // 12) FINISH → OBTENER InvoiceId (value)
  const finishBody1 = {
    Objkey: objkey,
    Identity: String(header.Identity ?? '').trim(),
    UpdateHeader: false,
    IsZeroInv: false,
  };
  const rFinish1 = await finishInvoice(finishBody1);
  const invoiceIdValue = String((rFinish1 as any)?.data?.value ?? '').trim();

  logger.info({ postingsStatus, finishStatus: rFinish1.status, invoiceIdValue }, 'P3 - Finish OK');

  if (!invoiceIdValue) throw new Error('No se obtuvo el InvoiceId (value) del finishInvoice.');

  // 13) PDF desde Xtract
  const { url: fileUrl, filename } = await getInvoiceFileUrl(input.invoiceId);
  if (!fileUrl || !filename) throw new Error('No se obtuvo url/filename desde Xtract file_url.');

  // 14) CreateAndConnect → DocKeys
  const createPayload: CreateAndConnectBody = {
    LuName: 'ManSuppInvoice',
    KeyRef: `COMPANY=${company}^INVOICE_ID=${invoiceIdValue}^`,
    DocClass: 'INVOICE',
    DocNo: null,
    DocSheet: null,
    DocRev: null,
    DocTitle: filename,
    FormatSize: null,
    CreateFileRef: 'TRUE',
  };

  const docKeys = await createAndConnectDocument(createPayload);
  const { ContextDocClass, ContextDocNo, ContextDocSheet, ContextDocRev } = (docKeys as any) || {};

  logger.info({ ContextDocClass, ContextDocNo, ContextDocSheet, ContextDocRev }, 'P4 - CreateAndConnect OK');

  if (!ContextDocClass || !ContextDocNo || !ContextDocSheet || !ContextDocRev)
    throw new Error('CreateAndConnect no devolvió DocKeys completos.');

  // 15) Subir PDF
  const pdfResp = await axios.get<ArrayBuffer>(fileUrl, { responseType: 'arraybuffer', timeout: 120000 });
  const fileBuffer = Buffer.from(pdfResp.data);

  await uploadOriginalFileData({
    docClass: ContextDocClass,
    docNo: ContextDocNo,
    docSheet: ContextDocSheet,
    docRev: ContextDocRev,
    filename,
    fileBuffer,
  });

  logger.info({ ContextDocClass, ContextDocNo, ContextDocSheet, ContextDocRev }, 'P5 - FileData PATCH OK');

  // 16) CONTABILIZAR (PostInvoices)
  const year = Number(String(header.InvoiceDate ?? '').slice(0, 4)) || new Date().getFullYear();
  const seriesId = header.SeriesId;
  const invoiceNoForReport = computeInvoiceNoForReport(inv);

  const postInvoicesPayload = {
    Company: header.Company,
    InvoiceId: invoiceIdValue,
    Identity: header.Identity,
    SeriesId: seriesId,
    InvoiceNo: invoiceNoForReport, // "" si COMPINT LNM
    VoucherDate: header.InvoiceDate,
    UserGroup: 'CONTABILIDAD',
    VoucherType: 'I',
    VoucherNo: null,
    AccountingYear: year,
    AdvInv: 'false',
    AuthorizeForPay: 'No',
    Objstate: 'Preliminary',
  };

  logger.info({ payload: postInvoicesPayload }, 'P6 - Llamando PostInvoices…');

  try {
    const postResp = await ifs.post('/ManualSupplierInvoiceHandling.svc/PostInvoices', postInvoicesPayload);
    logger.info({ status: postResp.status, data: postResp.data }, 'P6 - PostInvoices OK');

    // 17) Marcar en Xtract como contabilizada
    await markXtractAsAccounted(input.invoiceId);
  } catch (e: any) {
    const msg =
      (e?.response?.data && (typeof e.response.data === 'string' ? e.response.data : JSON.stringify(e.response.data))) ||
      e?.message ||
      'Error en PostInvoices';

    logger.error({ error: msg }, 'P6 - PostInvoices FAILED');

    // Marcar with_errors en Xtract
    await markXtractWithError(input.invoiceId, msg);

    // Rethrow para que la capa superior vea el error si hace falta
    throw new Error(msg);
  }

  // OK final
  return {
    invoiceNo: invoiceNoFromRules,
    objkey,
    identity: String(header.Identity ?? '').trim(),
    postStatus,
    patchStatus,
    lineStatus: (rLine as any)?.status,
    postingsStatus,
    finishStatus: (rFinish1 as any)?.status,
    invoiceIdValue,
    contab: 'posted', // bandera de que se contabilizó
  };
}
