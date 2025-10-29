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
  const amount = toNumber(data.amount) ?? 0; // ✅ siempre número

  return {
    id: data.id,
    currency: data.currency,
    date: data.date, // "DD/MM/YYYY"
    total_amount,
    amount,          // ✅ no puede ser undefined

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
          id: p.id,
          description: p.description,
          amount: p.amount,
          unit_amount: p.unit_amount,
          quantity: p.quantity,
          imputations: p.imputations ?? null,
        }))
      : [],

    taxes: Array.isArray(data.taxes)
      ? data.taxes.map((t: any) => ({
          key: t.key,
          label: t.label,
          amount: String(t.amount),
        }))
      : [],

    electronic_authorization_id: data.electronic_authorization_id, // ✅ para CCaeNo

    supplier_id: data.client_tax_id || data.supplier_id,
    description: data.description,

    due_date: data.expiration_date || data.due_date,
    created_at: data.created_at,
  };
}
