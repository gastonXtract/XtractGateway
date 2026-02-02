// src/mapping/invoice.mapper.ts
import dayjs from 'dayjs';
import customParseFormat from 'dayjs/plugin/customParseFormat.js';
dayjs.extend(customParseFormat);

import type { XtractInvoice } from '../domain/xtract.types.js';
import type {
  IfsMappedInvoice,
  IfsCurrencyRate,
  IfsInvoiceRecipient,
} from '../domain/ifs.type.js';
import { rules } from './rules.js';
import { calcIVAFromBase, calcIVADesdeTotalConIVA, round } from '../utils/math.js';

const ISO = 'YYYY-MM-DD';

export type PurchaseOrderInfo = {
  OrderNo: string;
  Company: string;
  VendorNo: string; // ← VendorNo del verifica OC
  PayTermId: string;
  Objstate?: string | null;
  CurrencyCode?: string | null;
  VendorName?: string | null;
};

// ───────────────────────────────────────────────────────────────────────────────
// Utils
// ───────────────────────────────────────────────────────────────────────────────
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

function parseMoney(raw: unknown): number {
  if (raw === null || raw === undefined) return 0;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : 0;

  let s = String(raw).trim();
  if (!s) return 0;

  const euLike = /^-?\d{1,3}(\.\d{3})+(,\d+)?$/;
  if (euLike.test(s)) {
    s = s.replace(/\./g, '').replace(',', '.');
    const n = Number(s);
    return Number.isFinite(n) ? n : 0;
  }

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

function pickTaxAmount(inv: XtractInvoice, keys: string[]): number {
  const taxes = (inv as any)?.taxes;
  if (!Array.isArray(taxes)) return 0;
  const normKey = (k: any) => String(k ?? '').trim().toLowerCase().replace(/\s+/g, '');
  const hit = taxes.find((t: any) => keys.includes(normKey(t?.key)));
  return parseMoney(hit?.amount);
}

function pickIva27Amount(inv: XtractInvoice): number {
  return pickTaxAmount(inv, ['iva_27', 'iva27', 'iva%27']);
}

function pickIva21Amount(inv: XtractInvoice): number {
  return pickTaxAmount(inv, ['iva_21', 'iva21', 'iva%21']);
}

function pickIva0Amount(inv: XtractInvoice): number {
  return pickTaxAmount(inv, ['iva_0', 'iva0', 'ivacf0', 'iva_cf0', 'iva%0']);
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

  const iibbBsAs = getAmtAbs('percepciones_iibb_bs_as');
  const iibbCaba = getAmtAbs('percepciones_iibb_caba');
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

function norm(v?: string | null) {
  return String(v ?? '').replace(/[\s_]+/g, '').toUpperCase();
}

// Detectar OC en varias ubicaciones habituales
function getOcRaw(inv: XtractInvoice): string {
  const cands = [
    (inv as any)?.orden_de_compra,
    (inv as any)?.extras?.orden_de_compra,
    (inv as any)?.extras?.oc,
    (inv as any)?.purchase_order,
    (inv as any)?.extras?.purchase_order,
    // ✅ sacamos auxiliar5 de OC detection (ahora se usa para AuthId en NO_OC)
  ];
  const v = cands.find(x => x !== undefined && x !== null && String(x).trim() !== '');
  return String(v ?? '').trim();
}

/** Normaliza el número de OC: deja solo dígitos y remueve ceros a la izquierda */
function normalizeOcNumber(raw: string): string {
  const digits = String(raw || '').replace(/\D+/g, '');
  return digits.replace(/^0+/, '') || digits;
}

/** ✅ CAE: si viene alfanumérico o vacío → '0' */
function normalizeCae(raw?: string | null): string {
  const v = String(raw ?? '').trim();
  if (!v) return '0';
  return /^\d+$/.test(v) ? v : '0';
}

/** ✅ Punto de venta: si tiene 4 dígitos → agrega '0' adelante (5 dígitos total) */
function normalizePuntoDeVenta(pv?: string | null): string {
  const v = String(pv ?? '').trim();
  if (!v) return v;
  if (!/^\d+$/.test(v)) return v; // si no es numérico, no tocar
  return v.length === 4 ? `0${v}` : v; // si es 5 o más, no tocar
}

// ───────────────────────────────────────────────────────────────────────────────
// Mapper principal
// ───────────────────────────────────────────────────────────────────────────────
export function mapXtractToIFS(params: {
  inv: XtractInvoice;
  rate: IfsCurrencyRate | null;
  recipient: IfsInvoiceRecipient | null; // ← Debe venir del API correcto
  ivaPct: number;
  montoEsNeto: boolean;
  company: string;
  poRef?: PurchaseOrderInfo | null; // ← Datos de OC (Company/VendorNo/PayTerm)
}): IfsMappedInvoice {
  const { inv, rate, recipient, ivaPct, company, poRef } = params;

  const invoiceDate = parseIsoOrToday(inv.date);
  const dueDate = parseIsoOrToday(inv.due_date);

  const arrivalDate = dayjs().format(ISO);
  const payTermBaseDate = invoiceDate;

  const { net } = computeAmounts(inv, ivaPct);

  // ✅ Normalización de punto de venta para que rules.InvoiceNo lo arme bien
  const pvNorm = normalizePuntoDeVenta(inv.extras?.punto_de_venta ?? null);
  const invForRules: XtractInvoice = {
    ...(inv as any),
    extras: {
      ...((inv.extras ?? {}) as any),
      punto_de_venta: pvNorm || (inv.extras?.punto_de_venta ?? undefined),
    },
  };

  const series = rules.SeriesId(invForRules).SeriesId;
  const invoiceType = rules.InvoiceType(invForRules).InvoiceType;
  const invNo = rules.InvoiceNo(invForRules).InvoiceNo;

  const currency = rules.Currency(invForRules).Currency;
  const language = rules.LanguageCode().LanguageCode;

  // OC / flags básicos
  const ocRaw = getOcRaw(inv);
  const hasOC = !!ocRaw;
  const ocNormalized = hasOC ? normalizeOcNumber(ocRaw) : '';

  const creator = 'MAN_SUPP_INVOICE_API';
  const userId = 'XTRACT';

  // ───────────────────────── CurrRate (nuevo requerimiento) ───────────────────
  // 1) Si viene extras.tipo_de_cambio, usamos ese valor
  // 2) Si no viene / es 0, usamos rate?.ParallelCurrRate ?? 0
  const tipoCambioRaw = inv.extras?.tipo_de_cambio ?? null;
  const currRateFromXtract = tipoCambioRaw ? toNumber(tipoCambioRaw) : 0;
  const currRate =
    currRateFromXtract > 0
      ? currRateFromXtract
      : (rate?.ParallelCurrRate ?? 0);

  const divFactor = rate?.DivFactor ?? 1;

  const authIdRaw =
    inv.electronic_authorization_id ??
    (inv as any)?.extras?.electronic_authorization_id ??
    '';
  // ✅ CAE normalizado
  const caeNo = normalizeCae(String(authIdRaw ?? '').trim());

  const caeDue = parseIsoOrToday(inv.extras?.electronic_authorization_id_expiration_date);

  const invTotalAmount = parseMoney(inv.total_amount ?? 0);

  const iva27Amt = pickIva27Amount(inv);
  const iva21Amt = pickIva21Amount(inv);
  const iva0Amt = pickIva0Amount(inv);

  const hasIibb = hasIibbPerceptions(inv);
  const { sum: iibbSum } = pickIibbAmounts(inv);

  const ivaTotalExceptZero = sumAllIvaExceptZero(inv);
  const iva0Bucket = sumIva0BucketOthers(inv);
  const nonVatTaxes = sumNonVatTaxes(inv);

  const aux4 = String((inv as any)?.imputations?.auxiliar4 ?? '').trim();
  const aux4Norm = norm(aux4);
  const isCompIntLnm = aux4Norm === 'COMPINTLNM';
  const isCompIntAny = aux4Norm.startsWith('COMPINT'); // 👈 cualquier COMPINT* (LNM, EGS, etc.)

  let header_InvVatCurrAmt: number;
  let header_InvActualNetCurrAmt: number;
  let header_InvGrossCurrAmt: number;

  const invActualNetSameAsActualNet = net;
  const iva0Effective = iva0Amt !== 0 ? iva0Amt : iva0Bucket;
  const isMixedVat = (iva21Amt !== 0 || iva27Amt !== 0) && iva0Effective !== 0;

  if (isCompIntLnm) {
    header_InvVatCurrAmt = 0;
    header_InvActualNetCurrAmt = invTotalAmount;
    header_InvGrossCurrAmt = invTotalAmount;
  } else if (isMixedVat) {
    const ivaHigh = Number((iva21Amt + iva27Amt).toFixed(2));
    header_InvVatCurrAmt = Number((ivaHigh + iva0Effective).toFixed(2));
    const subtotalFromExtras = parseMoney(inv.extras?.subtotal_sin_iva ?? 0);
    header_InvActualNetCurrAmt = subtotalFromExtras || invActualNetSameAsActualNet;
    header_InvGrossCurrAmt = invTotalAmount;
  } else {
    header_InvVatCurrAmt = hasIibb
      ? Number((ivaTotalExceptZero + iibbSum + iva0Bucket).toFixed(2))
      : iva21Amt;

    header_InvActualNetCurrAmt = invActualNetSameAsActualNet;

    const grossWithoutPerceptions = Number((invTotalAmount - nonVatTaxes).toFixed(2));
    header_InvGrossCurrAmt = hasIibb || nonVatTaxes !== 0 ? grossWithoutPerceptions : invTotalAmount;
  }

  let headerCompany =
    String(company ?? '').trim() ||
    String((inv as any)?.extras?.company ?? '').trim() ||
    String((inv as any)?.company ?? '').trim();

  let headerVendorNo = (inv.provider_tax_id ?? inv.client_tax_id ?? '').toString().trim();
  let headerPayTermId = (recipient?.PayTermId ?? '').toString().trim();

  const identityByRules = (rules.Identity(invForRules).Identity ?? '').toString().trim();
  const identityFromRecipient = (recipient as any)?.SupplierId
    ? String((recipient as any).SupplierId).trim()
    : '';
  let identityForHeader =
    identityByRules ||
    identityFromRecipient ||
    (inv.imputations?.auxiliar6 ?? '').toString().trim();

  // Ajustes especiales cuando hay OC y tenemos poRef (verifica OC)
  if (hasOC && poRef && poRef.OrderNo) {
    const poCompany = String(poRef.Company ?? '').trim();
    const poVendorNo = String(poRef.VendorNo ?? '').trim(); // ← VendorNo del verifica OC
    const poPayTermId = String(poRef.PayTermId ?? '').trim();

    if (poCompany) headerCompany = poCompany;

    if (poVendorNo) {
      // Identity en header para facturas con OC = VendorNo del verifica OC
      identityForHeader = poVendorNo;
      headerVendorNo = poVendorNo;
    }

    if (poPayTermId !== '') headerPayTermId = poPayTermId;
  }

  if (!headerCompany) {
    headerCompany =
      String(company ?? '').trim() ||
      String((inv as any)?.extras?.company ?? '').trim() ||
      String((inv as any)?.company ?? '').trim();
  }
  if (!identityForHeader) {
    identityForHeader =
      identityByRules ||
      identityFromRecipient ||
      (inv.imputations?.auxiliar6 ?? '').toString().trim();
  }

  // ─────────────────────────────────────────────
  // NCF_REFERENCE para facturas CON OC:
  //   NCF_REFERENCE = OC_normalizada – Nº de Remito – VendorNo
  //   OC:       ocNormalized
  //   Remito:   inv.extras.remito o inv.remito
  //   VendorNo: poRef.VendorNo (si hay OC), sino headerVendorNo
  //
  // NUEVA REGLA COMPINT:
  //   Si es COMPINT* (auxiliar4 comienza con "COMPINT") y hay extras.numero_de_cliente,
  //   se concatena al final: " - numero_de_cliente".
  //
  // Siempre truncado a 40 caracteres.
  // ─────────────────────────────────────────────
  const remitoRaw = (inv as any)?.extras?.remito ?? (inv as any)?.remito ?? '';
  const remito = String(remitoRaw ?? '').trim();

  const vendorNoForNcf = hasOC && poRef?.VendorNo ? String(poRef.VendorNo).trim() : headerVendorNo;

  // número de cliente desde extras
  const numeroClienteRaw = (inv as any)?.extras?.numero_de_cliente ?? '';
  const numeroCliente = String(numeroClienteRaw ?? '').trim();

  let ncfRef: string;
  if (hasOC && ocNormalized && remito && vendorNoForNcf) {
    // Factura con OC → NCF_REFERENCE = OC - Remito - VendorNo
    ncfRef = `${ocNormalized} - ${remito} - ${vendorNoForNcf}`;
  } else {
    const rawNcfFromRules = rules.NcfReference(invForRules).NcfReference;
    ncfRef = String(rawNcfFromRules ?? '').trim();
  }

  // 🔹 Regla extra para COMPINT*: si hay numero_de_cliente lo agregamos
  if (isCompIntAny && numeroCliente) {
    ncfRef = ncfRef ? `${ncfRef} - ${numeroCliente}` : numeroCliente;
  }

  // límite IFS
  ncfRef = ncfRef.slice(0, 40);

  const vatCurrAmountCompat = isCompIntLnm ? 0 : pickIva27Amount(inv);
  const totalTaxCurrAmountCompat = isCompIntLnm ? 0 : pickIva27Amount(inv);

  // ✅ InvoiceRecipient: SOLO desde API (param `recipient`)
  const invoiceRecipientStrict = String(recipient?.InvoiceRecipient ?? '').trim();

  // ✅ AuthId para facturas SIN OC: usar auxiliar5, si no viene => '*'
  const authIdNoOC = String((inv as any)?.imputations?.auxiliar5 ?? '').trim() || '*';

  const base: any = {
    ObjCreatedBy: 'XTRACT',
    Company: headerCompany,
    Identity: identityForHeader,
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

    InvActualNetCurrAmt: header_InvActualNetCurrAmt,
    InvVatCurrAmt: header_InvVatCurrAmt,

    VatCurrAmount: vatCurrAmountCompat,
    TotalTaxCurrAmount: totalTaxCurrAmountCompat,

    ActualNetCurrAmount: header_InvActualNetCurrAmt,
    NetCurrAmount: header_InvActualNetCurrAmt,

    Currency: currency,
    NcfReference: ncfRef,
    PayTermBaseDate: payTermBaseDate,

    InvoiceRecipient: invoiceRecipientStrict,

    ParallelCurrRate: rate?.ParallelCurrRate ?? 0,
    ParallelDivFactor: rate?.ParallelDivFactor ?? 1,

    OperationalKey: 'A',

    // ✅ Reglas CAE:
    // - si alfanumérico o vacío → '0' (normalizeCae)
    // - si COMPINT* → forzamos '0'
    CCaeNo: isCompIntAny ? '0' : caeNo,
    CCaeDueDate: caeDue,

    InvGrossCurrAmt: header_InvGrossCurrAmt,
    GrossCurrAmount: header_InvGrossCurrAmt,
    SumCurrAmount: header_InvGrossCurrAmt,

    // ✅ NUEVO: AuthId SOLO en NO_OC viene de auxiliar5 (si no, '*')
    AuthId: hasOC ? '*' : authIdNoOC,
    AmountMethod: '2',

    AccountingYear: Number(invoiceDate.slice(0, 4)),
    AccountingPeriod: Number(invoiceDate.slice(5, 7)),

    VendorNo: headerVendorNo,
    TaxCurrRate: 1,
    UserId: userId,
  };

  if (
    headerPayTermId !== undefined &&
    headerPayTermId !== null &&
    String(headerPayTermId).trim() !== ''
  ) {
    base.PayTermId = headerPayTermId;
  }

  if (hasOC && ocNormalized) {
    base.PoRefNumber = ocNormalized;
  }

  return base as IfsMappedInvoice;
}
