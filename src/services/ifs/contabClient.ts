// src/services/ifs/contabClient.ts
import { ifsHttp } from '../../config/http.js';

export type ContabPayload = {
  Company: string;
  InvoiceId: number | string;     // Id que devuelve el finish (value)
  Identity: string;
  SeriesId: string | null;
  InvoiceNo: string;              // Puede ir "" si COMPINT
  VoucherDate: string;            // Ahora SIEMPRE fecha actual (YYYY-MM-DD)
  UserGroup?: 'CTAS A PAGAR';
  VoucherType?: 'I';
  VoucherNo?: number | null;
  AccountingYear?: number;
  AdvInv?: 'false' | 'true';
  AuthorizeForPay?: 'No' | 'Yes';
  Objstate?: 'Preliminary' | string;
};

/**
 * Devuelve la fecha del día en formato YYYY-MM-DD (zona local Argentina)
 */
function today(): string {
  const d = new Date();
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

export async function contabilizarInvoice(
  body: ContabPayload
): Promise<{ status: number; data: any }> {
  const url = `/ManualSupplierInvoiceHandling.svc/PostInvoices`;

  // 🔥 Siempre sobreescribir VoucherDate con fecha actual
  const payload: ContabPayload = {
    UserGroup: 'CTAS A PAGAR',
    VoucherType: 'I',
    VoucherNo: null,
    AccountingYear: 2025,
    AdvInv: 'false',
    AuthorizeForPay: 'No',
    Objstate: 'Preliminary',

    ...body,

    // Así vos le pases otra fecha, siempre la reemplazamos
    VoucherDate: today(),
  };

  const resp = await ifsHttp.post(url, payload, {
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    validateStatus: () => true,
  });

  if (resp.status < 200 || resp.status >= 300) {
    const err: any = new Error(`IFS PostInvoices failed El grupo de la factura esta cerrado en IFS: ${resp.status}`);
    err.status = resp.status;
    err.data = resp.data;
    throw err;
  }

  return { status: resp.status, data: resp.data };
}
