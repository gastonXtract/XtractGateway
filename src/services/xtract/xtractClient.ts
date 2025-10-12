// src/services/xtract/xtractClient.ts
import { xtractHttp } from '../../config/http.js';
import type { XtractInvoice } from '../../domain/xtract.types.js';

function toNumber(n: any): number | undefined {
  if (n === null || n === undefined || n === '') return undefined;
  const s = typeof n === 'string' ? n.replace(',', '.') : String(n);
  const v = Number(s);
  return Number.isFinite(v) ? v : undefined;
}

export async function getInvoiceById(invoiceId: number): Promise<XtractInvoice> {
  const { data } = await xtractHttp.get(`/invoices/${invoiceId}`);

  const total_amount = toNumber(data.total_amount) ?? 0;
  const maybeAmount = toNumber(data.amount); // puede ser undefined

  return {
    id: data.id,
    currency: data.currency,
    date: data.date, // "DD/MM/YYYY"
    total_amount,

    ...(maybeAmount !== undefined ? { amount: maybeAmount } : {}),

    client_business_name: data.client_business_name,
    client_tax_id: data.client_tax_id,
    provider_business_name: data.provider_business_name,
    provider_tax_id: data.provider_tax_id,

    number: data.number, // "00002428"

    // ⬇️ traemos también la fecha de vencimiento del CAE dentro de extras
    extras: {
      type: data?.extras?.type ?? null,
      subtype: data?.extras?.subtype ?? null,
      punto_de_venta: data?.extras?.punto_de_venta,
      subtotal_sin_iva: data?.extras?.subtotal_sin_iva ?? null,
      tipo_de_cambio: data?.extras?.tipo_de_cambio ?? null,
      electronic_authorization_id_expiration_date:
        data?.extras?.electronic_authorization_id_expiration_date ?? null,
    },

    // ⬇️ CAE (número de autorización)
    electronic_authorization_id: data.electronic_authorization_id ?? '',

    imputations: data.imputations ?? null,

    products: Array.isArray(data.products)
      ? data.products.map((p: any) => ({
          id: p.id,
          description: p.description,
          amount: p.amount,
          unit_amount: p.unit_amount,
          quantity: p.quantity,
          imputations: p.imputations ?? null,
        }))
      : [],

    supplier_id: data.client_tax_id || data.supplier_id,
    description: data.description,

    due_date: data.expiration_date || data.due_date,
    created_at: data.created_at,
  };
}
