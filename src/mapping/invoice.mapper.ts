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
  return round(
    inv.products
      .filter(p => isTax(p.description))
      .reduce((a, p) => a + toNumber(p.amount ?? p.unit_amount), 0)
  );
}

function pickIva27Amount(inv: XtractInvoice): number {
  const taxes = (inv as any)?.taxes;
  if (!Array.isArray(taxes)) return 0;
  const iva = taxes.find((t: any) => String(t?.key ?? '').toLowerCase() === 'iva_27');
  return parseMoney(iva?.amount);
}

// IVA 21 para InvVatCurrAmt (cuando no hay percepciones)
function pickIva21Amount(inv: XtractInvoice): number {
  const taxes = (inv as any)?.taxes;
  if (!Array.isArray(taxes)) return 0;
  const iva = taxes.find((t: any) => String(t?.key ?? '').toLowerCase() === 'iva_21');
  return parseMoney(iva?.amount);
}

/** Suma de TODOS los IVA_* excepto iva_0 / iva_0_bucket (algebraica) */
function sumAllIvaExceptZero(inv: XtractInvoice): number {
  const taxes = (inv as any)?.taxes;
  if (!Array.isArray(taxes)) return 0;

  const total = taxes
    .filter((t: any) => {
      const k = String(t?.key ?? '').toLowerCase();
      return k.startsWith('iva_') && k !== 'iva_0' && k !== 'iva_0_bucket';
    })
    .reduce((acc: number, t: any) => acc + parseMoney(t?.amount), 0);

  return Number(total.toFixed(2));
}

/** Percepciones IIBB para header (sumamos SOLO estas dos en valor absoluto) */
function pickIibbAmounts(inv: XtractInvoice): { iibbBsAs: number; iibbCaba: number; sum: number } {
  const taxes = (inv as any)?.taxes;
  if (!Array.isArray(taxes)) return { iibbBsAs: 0, iibbCaba: 0, sum: 0 };

  const getAmtAbs = (key: string) => {
    const t = taxes.find((tt: any) => String(tt?.key ?? '').toLowerCase() === key);
    return Math.abs(parseMoney(t?.amount));
  };

  const iibbBsAs = getAmtAbs('percepciones_iibb_bs_as'); // PIB_BACOMPRAS
  const iibbCaba = getAmtAbs('percepciones_iibb_caba');  // PIB_CABACOMPRAS
  const sum = Number((iibbBsAs + iibbCaba).toFixed(2));
  return { iibbBsAs, iibbCaba, sum };
}

/** ¿La factura tiene percepciones IIBB (Bs.As. o CABA)? */
function hasIibbPerceptions(inv: XtractInvoice): boolean {
  const taxes = (inv as any)?.taxes;
  if (!Array.isArray(taxes)) return false;
  return taxes.some((t: any) => {
    const k = String(t?.key ?? '').toLowerCase();
    return k === 'percepciones_iibb_bs_as' || k === 'percepciones_iibb_caba';
  });
}

/** Suma algebraica del "bucket IVA 0": todos los no-IVA y no-percepciones (puede ser negativo) */
function sumIva0BucketOthers(inv: XtractInvoice): number {
  const taxes = (inv as any)?.taxes;
  if (!Array.isArray(taxes)) return 0;
  const total = taxes
    .filter((t: any) => {
      const k = String(t?.key ?? '').toLowerCase();
      return !k.startsWith('iva_') && !k.startsWith('percepciones_');
    })
    .reduce((acc: number, t: any) => acc + parseMoney(t?.amount), 0);
  return Number(total.toFixed(2));
}

/** Suma algebraica de todos los taxes NO-IVA (para ajustar el bruto) */
function sumNonVatTaxes(inv: XtractInvoice): number {
  const taxes = (inv as any)?.taxes;
  if (!Array.isArray(taxes)) return 0;
  const total = taxes
    .filter((t: any) => !String(t?.key ?? '').toLowerCase().startsWith('iva_'))
    .reduce((acc: number, t: any) => acc + parseMoney(t?.amount), 0);
  return Number(total.toFixed(2));
}

function computeAmounts(inv: XtractInvoice, ivaPct: number) {
  const totalDoc = inv.total_amount ?? 0;
  const subtotalFromExtras = inv.extras?.subtotal_sin_iva
    ? toNumber(inv.extras.subtotal_sin_iva)
    : undefined;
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
      inv.products
        .filter(p => !isTax(p.description))
        .reduce((a, p) => a + toNumber(p.amount ?? p.unit_amount), 0)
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

  // Series / Type / No desde rules (ya manejan "COMPINT LNM" y "" en InvoiceNo)
  const series = rules.SeriesId(inv).SeriesId;
  const invoiceType = rules.InvoiceType(inv).InvoiceType;
  const invNo = rules.InvoiceNo(inv).InvoiceNo;

  const identityFromAux = (inv.imputations?.auxiliar6 ?? '').toString().trim();

  const currency = rules.Currency(inv).Currency;
  const language = rules.LanguageCode().LanguageCode;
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

  // Totales desde Xtract
  const invTotalAmount = parseMoney(inv.total_amount ?? 0);

  // IVA explícito (para otros campos de header)
  const iva27Amt = pickIva27Amount(inv);
  const iva21Only = pickIva21Amount(inv);

  // Detectar percepciones IIBB (Bs.As./CABA)
  const hasIibb = hasIibbPerceptions(inv);
  const { sum: iibbSum } = pickIibbAmounts(inv);

  // Suma IVA no-0 + bucket iva_0 (otros conceptos)
  const ivaTotalExceptZero = sumAllIvaExceptZero(inv);
  const iva0Bucket = sumIva0BucketOthers(inv); // algebraica (puede ser negativa)

  // Ajuste de bruto: quitamos no-IVA cuando existan (para no duplicar con TaxItems)
  const nonVatTaxes = sumNonVatTaxes(inv);
  const grossWithoutPerceptions = Number((invTotalAmount - nonVatTaxes).toFixed(2));

  // Neto ↔ header
  const invActualNetSameAsActualNet = net;

  // Regla pedida SOLO para facturas con percepciones IIBB:
  //   InvVatCurrAmt = (IVA_* excepto 0) + (IIBB Bs.As. + IIBB CABA en ABS) + (bucket IVA 0 algebraico)
  //   Ejemplo: 4594.40 + 510.49 + 646.41 + 166.88 = 5918.18
  const invVatForHeader = hasIibb
    ? Number((ivaTotalExceptZero + iibbSum + iva0Bucket).toFixed(2))
    : iva21Only;

  const vendorNo = inv.provider_tax_id ?? inv.client_tax_id ?? '';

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

    // Montos del header
    InvActualNetCurrAmt: invActualNetSameAsActualNet,
    InvVatCurrAmt: invVatForHeader, // ← NUEVA REGLA
    VatCurrAmount: iva27Amt,
    TotalTaxCurrAmount: iva27Amt,
    ActualNetCurrAmount: net,
    NetCurrAmount: net,

    Currency: currency,
    NcfReference: ncfRef, // conservamos tu línea tal como la pasaste
    PayTermBaseDate: payTermBaseDate,
    InvoiceRecipient: invoiceRecipient,

    ParallelCurrRate: parallelRate,
    ParallelDivFactor: parallelDiv,

    OperationalKey: operationalKey,

    CCaeNo: caeNo,
    CCaeDueDate: caeDue,

    // Quitamos percepciones/otros del bruto si existen (para no duplicar TaxItems)
    InvGrossCurrAmt: (hasIibb || nonVatTaxes !== 0) ? grossWithoutPerceptions : invTotalAmount,
    GrossCurrAmount:  (hasIibb || nonVatTaxes !== 0) ? grossWithoutPerceptions : invTotalAmount,
    SumCurrAmount:    (hasIibb || nonVatTaxes !== 0) ? grossWithoutPerceptions : invTotalAmount,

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
