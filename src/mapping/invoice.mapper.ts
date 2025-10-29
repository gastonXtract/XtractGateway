import dayjs from 'dayjs';
import customParseFormat from 'dayjs/plugin/customParseFormat.js';
dayjs.extend(customParseFormat);

import type { XtractInvoice } from '../domain/xtract.types.js';
import type { IfsMappedInvoice, IfsCurrencyRate, IfsInvoiceRecipient } from '../domain/ifs.type.js';
import { rules } from './rules.js';
import { calcIVAFromBase, calcIVADesdeTotalConIVA, round } from '../utils/math.js';

const ISO = 'YYYY-MM-DD';

function parseToIso(d?: string | Date | null): string | undefined {
  if (!d) return undefined;
  if (typeof d === 'string') {
    const a = dayjs(d, 'DD/MM/YYYY', true);
    if (a.isValid()) return a.format(ISO);
    const b = dayjs(d);
    return b.isValid() ? b.format(ISO) : undefined;
  }
  const c = dayjs(d);
  return c.isValid() ? c.format(ISO) : undefined;
}
const parseIsoOrToday = (d?: string | Date | null) => parseToIso(d) ?? dayjs().format(ISO);

const toNumber = (n: any): number => {
  if (n === null || n === undefined || n === '') return 0;
  const s = typeof n === 'string' ? n.replace(',', '.') : String(n);
  const v = Number(s);
  return Number.isFinite(v) ? v : 0;
};

// Parser robusto de montos (soporta signos y formatos locales)
function parseMoney(raw: unknown): number {
  if (raw === null || raw === undefined) return 0;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : 0;

  let s = String(raw).trim();
  if (!s) return 0;

  // EU/AR: -1.234.567,89
  const euLike = /^-?\d{1,3}(\.\d{3})+(,\d+)?$/;
  if (euLike.test(s)) {
    s = s.replace(/\./g, '').replace(',', '.');
    const n = Number(s);
    return Number.isFinite(n) ? n : 0;
  }

  // US: -1,234,567.89
  const usThousands = /^-?\d{1,3}(,\d{3})+(\.\d+)?$/;
  if (usThousands.test(s)) {
    s = s.replace(/,/g, '');
    const n = Number(s);
    return Number.isFinite(n) ? n : 0;
  }

  if (s.includes(',') && !s.includes('.')) s = s.replace(',', '.');
  s = s.replace(/\s/g, '');

  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
}

function sumTaxLines(inv: XtractInvoice): number {
  if (!Array.isArray(inv.products)) return 0;
  const isTax = (d?: string) => !!d && /IMPUEST|TASA|PERCEP|RETENC|IVA/i.test(d);
  return round(inv.products.filter(p => isTax(p.description)).reduce((a, p) => a + toNumber(p.amount ?? p.unit_amount), 0));
}

function pickIva27Amount(inv: XtractInvoice): number {
  const taxes = (inv as any)?.taxes;
  if (!Array.isArray(taxes)) return 0;
  const iva = taxes.find((t: any) => String(t?.key ?? '').toLowerCase() === 'iva_27');
  return parseMoney(iva?.amount);
}

// NUEVO: IVA 21 para InvVatCurrAmt
function pickIva21Amount(inv: XtractInvoice): number {
  const taxes = (inv as any)?.taxes;
  if (!Array.isArray(taxes)) return 0;
  const iva = taxes.find((t: any) => String(t?.key ?? '').toLowerCase() === 'iva_21');
  return parseMoney(iva?.amount);
}

function computeAmounts(inv: XtractInvoice, ivaPct: number) {
  const totalDoc = inv.total_amount ?? 0;
  const subtotalFromExtras = inv.extras?.subtotal_sin_iva ? toNumber(inv.extras.subtotal_sin_iva) : undefined;
  const taxLines = sumTaxLines(inv);

  if (subtotalFromExtras !== undefined && Number.isFinite(subtotalFromExtras)) {
    const net = subtotalFromExtras!;
    const iva = calcIVAFromBase(net, ivaPct);
    const tot = round(taxLines > 0 ? net + taxLines : net + iva);
    return { net, iva, taxLines, tot };
  }

  if (Array.isArray(inv.products) && inv.products.length > 0) {
    const isTax = (d?: string) => !!d && /IMPUEST|TASA|PERCEP|RETENC|IVA/i.test(d);
    const net = round(inv.products.filter(p => !isTax(p.description)).reduce((a, p) => a + toNumber(p.amount ?? p.unit_amount), 0));
    if (net > 0) {
      const iva = calcIVAFromBase(net, ivaPct);
      const tot = round(taxLines > 0 ? net + taxLines : net + iva);
      return { net, iva, taxLines, tot };
    }
  }

  if (typeof inv.amount === 'number' && inv.amount > 0) {
    const net = inv.amount;
    const iva = calcIVAFromBase(net, ivaPct);
    const tot = round(taxLines > 0 ? net + taxLines : net + iva);
    return { net, iva, taxLines, tot };
  }

  const iva = calcIVADesdeTotalConIVA(totalDoc, ivaPct);
  const net = round((Number(totalDoc) || 0) - iva);
  return { net, iva, taxLines, tot: Number(totalDoc) || 0 };
}

export function mapXtractToIFS(params: {
  inv: XtractInvoice;
  rate: IfsCurrencyRate | null;
  recipient: IfsInvoiceRecipient | null;
  ivaPct: number;
  montoEsNeto: boolean; // compat
  company: string;
}): IfsMappedInvoice {
  const { inv, rate, recipient, ivaPct, company } = params;

  const invoiceDate = parseIsoOrToday(inv.date);
  const dueDate = parseIsoOrToday(inv.due_date);

  // ArrivalDate = hoy (fecha de llegada/carga)
  const arrivalDate = dayjs().format(ISO);

  // PayTermBaseDate = invoiceDate (como antes)
  const payTermBaseDate = invoiceDate;

  const { net } = computeAmounts(inv, ivaPct);

  // ⚙️ Nuevos mapeos desde imputations
  const seriesFromAux = inv.imputations?.auxiliar4?.toString().trim();

  // ⛳ Identity: **sólo** desde auxiliar6 como string (sin fallback a rules)
  const identityFromAux = (inv.imputations?.auxiliar6 ?? '').toString().trim();

  const series = seriesFromAux || rules.SeriesId(inv).SeriesId;
  const invNo = rules.InvoiceNo(inv).InvoiceNo;

  // Currency / language
  const currency = rules.Currency(inv).Currency;
  const language = rules.LanguageCode().LanguageCode;

  // InvoiceType también sale de auxiliar4 (mismo valor que SeriesId)
  const invoiceType = seriesFromAux || rules.InvoiceType(inv).InvoiceType;

  const ncfRef = rules.NcfReference(inv).NcfReference;

  const creator = 'MAN_SUPP_INVOICE_API';
  const userId = 'XTRACT';

  // Tipos de cambio desde IFS
  const currRate = rate?.CurrRate ?? 1;
  const divFactor = rate?.DivFactor ?? 1;
  const parallelRate = rate?.ParallelCurrRate ?? 0;
  const parallelDiv = rate?.ParallelDivFactor ?? 1;

  // CAE (número) y vencimiento desde Xtract
  const authIdRaw =
    inv.electronic_authorization_id ??
    (inv as any)?.extras?.electronic_authorization_id ??
    '';
  const caeNo = String(authIdRaw ?? '').trim();
  const caeDue = parseIsoOrToday(inv.extras?.electronic_authorization_id_expiration_date);

  const operationalKey = inv.extras?.subtype ?? 'A';

  // SupplierAnalysis
  const payTermId = (recipient?.PayTermId ?? '').toString().trim();

  // InvoiceRecipient (misma estrategia de siempre)
  const invoiceRecipient = (
    recipient?.InvoiceRecipient ??
    inv.provider_tax_id ??
    inv.client_tax_id ??
    ''
  ).toString().trim();

  const accountingYear = Number(invoiceDate.slice(0, 4));
  const accountingPeriod = Number(invoiceDate.slice(5, 7));

  // Totales desde Xtract — ⚠️ AHORA ASEGURAMOS NUMBER
  const invTotalAmount = parseMoney(inv.total_amount ?? 0);

  // IVA 27 para (VatCurrAmount / TotalTaxCurrAmount)
  const iva27Amt = pickIva27Amount(inv);

  // IVA 21 para InvVatCurrAmt (si existe)
  const iva21Amt = pickIva21Amount(inv);

  // InvActualNetCurrAmt = ActualNetCurrAmount (net)
  const invActualNetSameAsActualNet = net;

  // CUIT del proveedor
  const vendorNo = inv.provider_tax_id ?? inv.client_tax_id ?? '';

  // Armado del header
  const base: any = {
    ObjCreatedBy: 'XTRACT',
    Company: company,
    Identity: identityFromAux,
    PartyType: 'Supplier',

    SeriesId: series,
    InvoiceNo: invNo,
    InvoiceDate: invoiceDate,
    DueDate: dueDate,
    Creator: creator,
    ArrivalDate: arrivalDate,

    CurrRate: currRate,
    DivFactor: divFactor,

    InvoiceType: invoiceType,
    LanguageCode: language,

    // Montos
    InvActualNetCurrAmt: invActualNetSameAsActualNet,
    InvVatCurrAmt: iva21Amt,
    VatCurrAmount: iva27Amt,
    TotalTaxCurrAmount: iva27Amt,
    ActualNetCurrAmount: net,
    NetCurrAmount: net,

    Currency: currency,
    NcfReference: ncfRef,

    PayTermBaseDate: payTermBaseDate,
    InvoiceRecipient: invoiceRecipient,

    ParallelCurrRate: parallelRate,
    ParallelDivFactor: parallelDiv,

    OperationalKey: operationalKey,

    CCaeNo: caeNo,
    CCaeDueDate: caeDue,

    InvGrossCurrAmt: invTotalAmount,
    GrossCurrAmount: invTotalAmount,
    SumCurrAmount: invTotalAmount,

    AuthId: '*',
    AmountMethod: '2',

    AccountingYear: accountingYear,
    AccountingPeriod: accountingPeriod,

    VendorNo: vendorNo,
    TaxCurrRate: 1,
    UserId: userId,
  };

  // Solo setear PayTermId si tiene valor
  if (payTermId) base.PayTermId = payTermId;

  return base as IfsMappedInvoice;
}
