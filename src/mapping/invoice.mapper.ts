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

// IVA 21 para InvVatCurrAmt (si existe)
function pickIva21Amount(inv: XtractInvoice): number {
  const taxes = (inv as any)?.taxes;
  if (!Array.isArray(taxes)) return 0;
  const iva = taxes.find((t: any) => String(t?.key ?? '').toLowerCase() === 'iva_21');
  return parseMoney(iva?.amount);
}

/** Suma algebraica de todos los taxes NO-IVA (percepciones IIBB + bucket IVA0 + otros conceptos) */
function sumNonVatTaxes(inv: XtractInvoice): number {
  const taxes = (inv as any)?.taxes;
  if (!Array.isArray(taxes)) return 0;
  const total = taxes
    .filter((t: any) => !String(t?.key ?? '').toLowerCase().startsWith('iva_'))
    .reduce((acc: number, t: any) => acc + parseMoney(t?.amount), 0);
  // redondeo a 2 para evitar creep por FP
  return Number(total.toFixed(2));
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

  const arrivalDate = dayjs().format(ISO);
  const payTermBaseDate = invoiceDate;

  const { net } = computeAmounts(inv, ivaPct);

  // Aux
  const seriesFromAux = inv.imputations?.auxiliar4?.toString().trim();
  const identityFromAux = (inv.imputations?.auxiliar6 ?? '').toString().trim();

  const series = seriesFromAux || rules.SeriesId(inv).SeriesId;
  const invNo = rules.InvoiceNo(inv).InvoiceNo;

  const currency = rules.Currency(inv).Currency;
  const language = rules.LanguageCode().LanguageCode;

  const invoiceType = seriesFromAux || rules.InvoiceType(inv).InvoiceType;
  const ncfRef = rules.NcfReference(inv).NcfReference;

  const creator = 'MAN_SUPP_INVOICE_API';
  const userId = 'XTRACT';

  const currRate = rate?.CurrRate ?? 1;
  const divFactor = rate?.DivFactor ?? 1;
  const parallelRate = rate?.ParallelCurrRate ?? 0;
  const parallelDiv = rate?.ParallelDivFactor ?? 1;

  const authIdRaw =
    inv.electronic_authorization_id ??
    (inv as any)?.extras?.electronic_authorization_id ??
    '';
  const caeNo = String(authIdRaw ?? '').trim();
  const caeDue = parseIsoOrToday(inv.extras?.electronic_authorization_id_expiration_date);

  const operationalKey = inv.extras?.subtype ?? 'A';

  const payTermId = (recipient?.PayTermId ?? '').toString().trim();

  const invoiceRecipient = (
    recipient?.InvoiceRecipient ??
    inv.provider_tax_id ??
    inv.client_tax_id ??
    ''
  ).toString().trim();

  const accountingYear = Number(invoiceDate.slice(0, 4));
  const accountingPeriod = Number(invoiceDate.slice(5, 7));

  // Totales del doc de Xtract
  const invTotalAmount = parseMoney(inv.total_amount ?? 0);

  // IVA explícito
  const iva27Amt = pickIva27Amount(inv);
  const iva21Amt = pickIva21Amount(inv);

  // Si hay percepciones/otros no-IVA, ajustamos Gross para NO incluirlas (evitamos duplicar al crear TaxItems)
  const nonVatTaxes = sumNonVatTaxes(inv); // IIBB + otros conceptos con signo
  const hasPerceptions = Math.abs(nonVatTaxes) > 0;

  // Gross “según header”:
  // - sin percepciones: total tal cual Xtract
  // - con percepciones: net + IVA (= total - no-IVA), así cuando agregamos TaxItems, el total queda correcto
  const grossWithoutPerceptions = Number((invTotalAmount - nonVatTaxes).toFixed(2));

  // InvActualNetCurrAmt = ActualNetCurrAmount (net)
  const invActualNetSameAsActualNet = net;

  const vendorNo = inv.provider_tax_id ?? inv.client_tax_id ?? '';

  const base: any = {
    ObjCreatedBy: 'XTRACT',
    Company: company,
    Identity: identityFromAux,
    PartyType: 'Supplier',

    // ⚠️ tus overrides locales (si aplican):
    SeriesId: 'COMPINT LNM', //series,'        // si querés forzar "COMPINT LNM", cambialo aquí
    InvoiceNo: "", //invNo, //"", //invNo, // ""            // idem
    InvoiceDate: invoiceDate,
    DueDate: dueDate,
    Creator: creator,
    ArrivalDate: arrivalDate,

    CurrRate: currRate,
    DivFactor: divFactor,

    InvoiceType: 'COMPINT LNM', //invoiceType, //'COMPINT LNM', //, '
    LanguageCode: language,

    // Montos (IVA sí, percepciones NO cuando existan)
    InvActualNetCurrAmt: invActualNetSameAsActualNet,
    InvVatCurrAmt: iva21Amt,               // si corresponde
    VatCurrAmount: iva27Amt,               // IVA 27 al header (mantener)
    TotalTaxCurrAmount: iva27Amt,          // total taxes del header = IVA (las percepciones van como TaxItems)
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

    // 👇 Ajuste clave:
    InvGrossCurrAmt: hasPerceptions ? grossWithoutPerceptions : invTotalAmount,
    GrossCurrAmount:  hasPerceptions ? grossWithoutPerceptions : invTotalAmount,
    SumCurrAmount:    hasPerceptions ? grossWithoutPerceptions : invTotalAmount,

    AuthId: '*',
    AmountMethod: '2',

    AccountingYear: accountingYear,
    AccountingPeriod: accountingPeriod,

    VendorNo: vendorNo,
    TaxCurrRate: 1,
    UserId: userId,
  };

  if (payTermId) base.PayTermId = payTermId;

  return base as IfsMappedInvoice;
}
