// src/mapping/line.mapper.ts
import type { IfsMappedInvoice, IfsInvoiceLine } from '../domain/ifs.type.js';

export function buildIfsInvoiceLine(objkey: string, hdr: IfsMappedInvoice): IfsInvoiceLine {
  return {
    ParentObjkey: objkey,                      // Objkey de la cabecera
    Company: hdr.Company,                      // igual al POST
    Creator: 'MAN_SUPP_INVOICE_API',           // fijo
    VatCode: 'IVA_CF21',                       // fijo

    NetCurrAmount: hdr.NetCurrAmount,          // del POST
    VatCurrAmount: hdr.VatCurrAmount,          // del POST
    Identity: hdr.Identity,                    // del POST
    PartyType: 'Supplier',                     // fijo

    GrossAmount: hdr.NetCurrAmount,            // = NetCurrAmount (según planilla)
    CurrCode: hdr.Currency,                    // = Currency
    CurrRate: 1,                               // valor fijo "1"
    DivFactor: 1,                              // valor fijo "1"

    NetDomAmount: hdr.NetCurrAmount,           // = NetCurrAmount
    VatDomAmount: hdr.VatCurrAmount,           // = VatCurrAmount
    InvoiceDate: hdr.CCaeDueDate,              // = CCaeDueDate (mismo que POST)
    PartDescription: 'description',            // fijo literal

    MultipleTax: false,                        // fijo
    VatPercentage: 21,                         // fijo
    ChargeLine: false,                         // fijo

    VatParallelAmount: hdr.ParallelCurrRate ?? 0, // = ParallelCurrRate del POST
    TotalTaxCurrAmount: hdr.VatCurrAmount,     // = VatCurrAmount (según planilla)

    NonDeductTaxCurrAmount: 0,                 // fijo
    ActualNetCurrAmount: hdr.NetCurrAmount,    // = NetCurrAmount
    NonDeductTaxDomAmount: 0,                  // fijo
    NonDedTaxParallelAmt: 0,                   // fijo

    TaxTypeDb: 'TAX',                          // fijo
    TaxReceivedDb: '1',                        // fijo
    PostPropLineAuthorized: "FALSE",             // fijo
    EditableInvoice: "TRUE",                     // fijo
    Irs1099TypeId: '78',                       // fijo
    InternalIncomeType: 24,                   // fijo
  };
}
