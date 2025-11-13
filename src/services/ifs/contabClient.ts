// src/services/ifs/contabClient.ts
import { ifsHttp } from '../../config/http.js';

export type ContabPayload = {
  Company: string;
  InvoiceId: number | string; // Id que devuelve el finish (value)
  Identity: string;
  SeriesId: string | null;
  InvoiceNo: string;          // Puede ir "" si COMPINT LNM
  VoucherDate: string;        // ISO: YYYY-MM-DD (InvoiceDate)
  UserGroup?: 'CTAS A PAGAR';
  VoucherType?: 'I';
  VoucherNo?: number | null;
  AccountingYear?: number;
  AdvInv?: 'false' | 'true';
  AuthorizeForPay?: 'No' | 'Yes';
  Objstate?: 'Preliminary' | string;
};

export async function contabilizarInvoice(body: ContabPayload): Promise<{ status: number; data: any }> {
  const url = `/ManualSupplierInvoiceHandling.svc/PostInvoices`;
  const payload: ContabPayload = {
    UserGroup: 'CTAS A PAGAR',
    VoucherType: 'I',
    VoucherNo: null,
    AccountingYear: 2025,
    AdvInv: 'false',
    AuthorizeForPay: 'No',
    Objstate: 'Preliminary',
    ...body,
  };

  const resp = await ifsHttp.post(url, payload, {
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    validateStatus: () => true,
  });

  if (resp.status < 200 || resp.status >= 300) {
    const err: any = new Error(`IFS PostInvoices failed: ${resp.status}`);
    err.status = resp.status;
    err.data = resp.data;
    throw err;
  }
  return { status: resp.status, data: resp.data };
}
