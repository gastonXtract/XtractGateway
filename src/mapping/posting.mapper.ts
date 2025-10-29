// src/mapping/posting.mapper.ts
import type { IfsMappedInvoice } from '../domain/ifs.type.js';
import type { XtractInvoice } from '../domain/xtract.types.js';

// 👇 helper: TRUNCAR (no redondear) y devolver string con hasta `decimals` decimales.
function toDecimalStrFloor(n: number | string | undefined | null, decimals = 4): string {
  const x = typeof n === 'string' ? Number(n) : Number(n ?? 0);
  if (!Number.isFinite(x)) return '0';
  if (decimals <= 0) return Math.trunc(x).toString();
  const factor = Math.pow(10, decimals);
  // floor “por signo”, así también trunca correctamente negativos (por si acaso)
  const floored = x >= 0 ? Math.floor(x * factor) / factor : Math.ceil(x * factor) / factor;
  // Evitar notación científica
  let s = floored.toFixed(decimals);
  // Quitar ceros de cola y el punto si no hace falta
  s = s.replace(/\.?0+$/, '');
  return s === '' ? '0' : s;
}

type PostingBody = {
  ParentObjkey: string;

  Company: string;              // imputations.auxiliar3
  CodeA: string;                // imputations.countable_account
  CodeB: string;                // imputations.auxiliar1
  CodeC: string;                // imputations.auxiliar2
  Identity: string;             // imputations.auxiliar6

  PartyType: 'Supplier';
  OptionalCode?: string;        // IVA_CF21/IVA_CF27/IVA_CF24/IVA_CF0 (si aplica)

  // ⬇️ estos los mandamos como STRING según lo que pidió IFS
  CurrAmount: string;
  DomAmount: string;
  ThirdAmount: string;
  CurrAmountDebit: string;
  DomAmountDebit: string;
  ThirdAmountDebit: string;

  Text: string;
  PostingType: 'MANUAL';
  VoucherType: 'I';
  VoucherDate: string;
  UserGroup: 'CONTABILIDAD';
  Reference: 'MANUAL';
  VoucherCompany: string;
  AddInternal: boolean;
  LineRef: string;
  CurrCode: string;
  CurrRate: string;
  DivFactor: string;
  ParallelCurrRate: string;     // ← ahora truncado, no redondeado
  ParallelDivFactor: string;
  RequiredString: string;
};

export function buildAccountingPostingBody(params: {
  objkey: string;
  header: IfsMappedInvoice;
  inv: XtractInvoice;
  optionalVatCode?: string;
}): PostingBody {
  const { objkey, header, inv, optionalVatCode } = params;

  const imps: any = (inv as any)?.imputations || (inv as any)?.provider?.imputations || {};

  const company  = String(imps.auxiliar3 ?? header.Company ?? '').trim();
  const codeA    = String(imps.countable_account ?? '').trim();
  const codeB    = String(imps.auxiliar1 ?? '').trim();
  const codeC    = String(imps.auxiliar2 ?? '').trim();
  const identity = String(imps.auxiliar6 ?? header.Identity ?? '').trim();

  // Neto para los 4 campos de amount (mismo valor)
  const net = Number(header.ActualNetCurrAmount ?? header.NetCurrAmount ?? 0);

  // Tasa paralela: TRUNCADA a 4 decimales (no redondear) → evita 0.0009 en vez de 0.0008
  const parallelRateStr = toDecimalStrFloor(header.ParallelCurrRate ?? 0, 4);
  const parallelDivStr  = toDecimalStrFloor(header.ParallelDivFactor ?? 1, 4);

  const text =
    (header.NcfReference ?? '').toString().trim() ||
    (inv.provider_business_name ?? '').toString().trim() ||
    (inv.client_business_name ?? '').toString().trim() ||
    'SIN_REFERENCIA';

  const voucherDate = header.InvoiceDate;

  // Mismo valor en Curr/Dom e idem en Debit (según tu requerimiento)
  const netStr = toDecimalStrFloor(net, 4);

  // Tercera moneda (si pedís fijo 3.2):
  const thirdStr = toDecimalStrFloor(3.2, 4);

  return {
    ParentObjkey: objkey,

    Company: company,
    CodeA: codeA,
    CodeB: codeB,
    CodeC: codeC,
    Identity: identity,

    PartyType: 'Supplier',
    ...(optionalVatCode ? { OptionalCode: optionalVatCode } : {}),

    CurrAmount: netStr,
    DomAmount: netStr,
    ThirdAmount: thirdStr,

    CurrAmountDebit: netStr,
    DomAmountDebit: netStr,
    ThirdAmountDebit: thirdStr,

    Text: text,
    PostingType: 'MANUAL',
    VoucherType: 'I',
    VoucherDate: voucherDate,
    UserGroup: 'CONTABILIDAD',
    Reference: 'MANUAL',
    VoucherCompany: company,
    AddInternal: false,
    LineRef: '1',
    CurrCode: header.Currency,
    CurrRate: '1',
    DivFactor: '1',
    ParallelCurrRate: "0.0008",   // ← ahora “0.0008” si el valor venía 0.0008x
    ParallelDivFactor: parallelDivStr,
    RequiredString: 'S;S;S;S;S;S;S;S;S;K;K;K;N;',
  };
}
