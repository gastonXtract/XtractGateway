// src/services/xtract/xtractClient.ts
import type { AxiosResponse } from "axios";
import { xtractHttp } from "../../config/http.js";
import { logger } from "../../utils/logger.js";
import type { XtractInvoice } from "../../domain/xtract.types.js";

function toNumber(n: any): number | undefined {
  if (n === null || n === undefined || n === "") return undefined;
  const s = typeof n === "string" ? n.replace(",", ".") : String(n);
  const v = Number(s);
  return Number.isFinite(v) ? v : undefined;
}

export async function getInvoiceById(invoiceId: number): Promise<XtractInvoice> {
  const { data } = await xtractHttp.get(`/invoices/${invoiceId}`);
  const total_amount = toNumber(data.total_amount) ?? 0;
  const amount = toNumber(data.amount) ?? 0;
  return {
    id: data.id,
    currency: data.currency,
    date: data.date,
    total_amount,
    amount,
    client_business_name: data.client_business_name,
    client_tax_id: data.client_tax_id,
    provider_business_name: data.provider_business_name,
    provider_tax_id: data.provider_tax_id,
    number: data.number,
    extras: {
      tipo_de_cambio: data?.extras?.tipo_de_cambio ?? null,
      punto_de_venta: data?.extras?.punto_de_venta,
      subtotal_sin_iva: data?.extras?.subtotal_sin_iva ?? null,
      electronic_authorization_id_expiration_date:
        data?.extras?.electronic_authorization_id_expiration_date ?? null,
      type: data?.extras?.type ?? null,
      subtype: data?.extras?.subtype ?? null,
    },
    imputations: data.imputations ?? null,
    products: Array.isArray(data.products)
      ? data.products.map((p: any) => ({
          id: p.id, description: p.description, amount: p.amount,
          unit_amount: p.unit_amount, quantity: p.quantity, imputations: p.imputations ?? null,
        }))
      : [],
    taxes: Array.isArray(data.taxes)
      ? data.taxes.map((t: any) => ({ key: t.key, label: t.label, amount: String(t.amount) }))
      : [],
    electronic_authorization_id: data.electronic_authorization_id,
    supplier_id: data.client_tax_id || data.supplier_id,
    description: data.description,
    due_date: data.expiration_date || data.due_date,
    created_at: data.created_at,
  };
}

export interface XtractFileUrlResponse { url: string; filename: string; }

export async function getInvoiceFileUrl(invoiceId: number): Promise<XtractFileUrlResponse> {
  const path = `/invoices/${invoiceId}/file_url`;
  logger.info({ url: `${xtractHttp.defaults.baseURL}${path}` }, "Xtract file_url - REQUEST");
  const res: AxiosResponse<XtractFileUrlResponse> = await xtractHttp.get(path);
  logger.info({ status: res.status, dataPreview: { hasUrl: !!res.data?.url, filename: res.data?.filename } },
              "Xtract file_url - RESPONSE");
  return res.data;
}
