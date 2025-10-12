// src/mapping/invoice.mapper.ts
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

function sumTaxLines(inv: XtractInvoice): number {
  if (!Array.isArray(inv.products)) return 0;
  const isTax = (d?: string) => !!d && /IMPUEST|TASA|PERCEP|RETENC|IVA/i.test(d);
  return round(
    inv.products.filter(p => isTax(p.description)).reduce((a, p) => a + toNumber(p.amount ?? p.unit_amount), 0)
  );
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
    const net = round(
      inv.products.filter(p => !isTax(p.description)).reduce((a, p) => a + toNumber(p.amount ?? p.unit_amount), 0)
    );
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
  const net = round(totalDoc - iva);
  return { net, iva, taxLines, tot: totalDoc };
}

export function mapXtractToIFS(params: {
  inv: XtractInvoice;
  rate: IfsCurrencyRate | null;
  recipient: IfsInvoiceRecipient | null;
  ivaPct: number;
  montoEsNeto: boolean; // no se usa; queda por compatibilidad
  company: string;
}): IfsMappedInvoice {
  const { inv, rate, recipient, ivaPct, company } = params;

  const invoiceDate = parseIsoOrToday(inv.date);
  const dueDate = parseIsoOrToday(inv.due_date);
  const arrivalDate = invoiceDate;
  const payTermBaseDate = invoiceDate;

  const { net, iva, taxLines, tot } = computeAmounts(inv, ivaPct);

  const series = rules.SeriesId(inv).SeriesId;
  const invNo = rules.InvoiceNo(inv).InvoiceNo;
  const identity = rules.Identity(inv).Identity;
  const currency = rules.Currency(inv).Currency;
  const language = rules.LanguageCode().LanguageCode;
  const invoiceType = rules.InvoiceType(inv).InvoiceType;
  const ncfRef = rules.NcfReference(inv).NcfReference;

  const creator = 'MAN_SUPP_INVOICE_API';
  const userId = 'XTRACT';

  // Tasas desde IFS
  const currRate = rate?.CurrRate ?? 1;
  const divFactor = rate?.DivFactor ?? 1;
  const parallelRate = rate?.ParallelCurrRate ?? 0;
  const parallelDiv = rate?.ParallelDivFactor ?? 1;

  // CAE (número) y vencimiento desde Xtract
  const authId = inv.electronic_authorization_id ?? '';
  const caeNo = authId;
  const caeDue = parseIsoOrToday(inv.extras?.electronic_authorization_id_expiration_date);

  const operationalKey = inv.extras?.subtype ?? 'A';

  // Desde SupplierAnalysis
  const payTermId = recipient?.PayTermId ?? '';
  const invoiceRecipient = recipient?.InvoiceRecipient ?? '';

  const accountingYear = Number(invoiceDate.slice(0, 4));
  const accountingPeriod = Number(invoiceDate.slice(5, 7));

  const invVat = iva;
  const totalTax = taxLines > 0 ? taxLines : iva;

  // CUIT del proveedor como VendorNo
  const vendorNo = inv.provider_tax_id ?? inv.client_tax_id ?? '';

  return {
    ObjCreatedBy: 'XTRACT',
    Company: company,
    Identity: identity,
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
    PayTermId: payTermId,
    LanguageCode: language,

    InvActualNetCurrAmt: net,
    InvVatCurrAmt: invVat,
    ActualNetCurrAmount: net,
    NetCurrAmount: net,
    VatCurrAmount: invVat,
    TotalTaxCurrAmount: totalTax,

    Currency: currency,
    NcfReference: ncfRef,

    PayTermBaseDate: payTermBaseDate,
    InvoiceRecipient: invoiceRecipient,

    ParallelCurrRate: parallelRate,
    ParallelDivFactor: parallelDiv,

    OperationalKey: operationalKey,

    CCaeNo: caeNo,
    CCaeDueDate: caeDue,

    InvGrossCurrAmt: tot,
    GrossCurrAmount: tot,

    AuthId: '*',        // según tu ejemplo
    AmountMethod: '2',  // según tu ajuste

    AccountingYear: accountingYear,
    AccountingPeriod: accountingPeriod,
    
    SumCurrAmount: tot,
    VendorNo: vendorNo,
    TaxCurrRate: 1,
    UserId: userId,
  };
}
