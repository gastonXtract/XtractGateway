// src/domain/ifs.type.ts
export interface IfsCurrencyRate {
  CurrRate: number;
  DivFactor: number;
  ParallelCurrRate?: number | undefined;
  ParallelDivFactor?: number | undefined;
}

export interface IfsInvoiceRecipient {
  InvoiceRecipient?: string | undefined;
  PayTermId?: string | undefined;
}

export interface IfsMappedInvoice {
  ObjCreatedBy: 'XTRACT';
  Company: string;
  Identity: string;
  PartyType: 'Supplier';
  SeriesId: string;
  InvoiceNo: string;
  InvoiceDate: string;
  DueDate: string;
  Creator: string;
  ArrivalDate: string;
  CurrRate: number;
  DivFactor: number;
  InvoiceType: string;
  PayTermId: string;
  LanguageCode: string;
  InvActualNetCurrAmt: number;
  InvVatCurrAmt: number;
  ActualNetCurrAmount: number;
  NetCurrAmount: number;
  VatCurrAmount: number;
  TotalTaxCurrAmount: number;
  Currency: string;
  NcfReference: string;
  PayTermBaseDate: string;
  InvoiceRecipient: string;
  ParallelCurrRate: number;
  ParallelDivFactor: number;
  OperationalKey: string;
  CCaeNo: string;
  CCaeDueDate: string;
  InvGrossCurrAmt: number;
  GrossCurrAmount: number;
  AuthId: string;
  AmountMethod: string;
  AccountingYear: number;
  AccountingPeriod: number;
  UserId: string;
  SumCurrAmount: number;
  VendorNo: string;
  TaxCurrRate: number;
  PoRefNumber?: string; // número de OC normalizado (solo si hay OC)
}

// 🔹 NUEVO: payload de línea (según planilla)
export interface IfsInvoiceLine {
  ParentObjkey: string;
  Company: string;
  Creator: string;
  VatCode: string;
  NetCurrAmount: number;
  VatCurrAmount: number;
  Identity: string;
  PartyType: 'Supplier';
  GrossAmount: number;
  CurrCode: string;
  CurrRate: number;
  DivFactor: number;
  NetDomAmount: number;
  VatDomAmount: number;
  InvoiceDate: string;
  PartDescription: string;
  MultipleTax: boolean;
  VatPercentage: number;
  ChargeLine: boolean;
  VatParallelAmount: number;
  TotalTaxCurrAmount: number;
  NonDeductTaxCurrAmount: number;
  ActualNetCurrAmount: number;
  NonDeductTaxDomAmount: number;
  NonDedTaxParallelAmt: number;
  TaxTypeDb: string;
  TaxReceivedDb: string;
  PostPropLineAuthorized: string;
  EditableInvoice: string;

  // ⬇️ Ajustados para permitir null cuando ReportAndWithhold = "Blocked"
  Irs1099TypeId: string | null;
  InternalIncomeType: number | null;

  CPurchaseType: string; // ⬅️ NUEVO
}
