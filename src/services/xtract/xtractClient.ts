// src/services/xtract/xtractClient.ts
import type { AxiosResponse } from "axios";
import { xtractHttp } from "../../config/http.js";
import { logger } from "../../utils/logger.js";
import type { XtractInvoice } from "../../domain/xtract.types.js";

// Helpers
const toNumber = (n: any): number => {
  if (n === null || n === undefined || n === "") return 0;
  const s = typeof n === "string" ? n.replace(",", ".") : String(n);
  const v = Number(s);
  return Number.isFinite(v) ? v : 0;
};

// Intenta obtener la OC desde múltiples ubicaciones del payload
function pickOc(raw: any): string {
  const cands = [
    raw?.orden_de_compra,
    raw?.extras?.orden_de_compra,
    raw?.extras?.purchase_order,
    raw?.purchase_order,
    raw?.imputations?.auxiliar5,
  ];
  const v = cands.find(
    (x) => x !== undefined && x !== null && String(x).trim() !== ""
  );
  return String(v ?? "").trim();
}

// Normaliza la OC quitando no-dígitos y ceros a la izquierda
function normalizeOcNumber(raw: string): string {
  const digits = String(raw || "").replace(/\D+/g, "");
  return digits.replace(/^0+/, "") || digits;
}

export async function getInvoiceById(invoiceId: number): Promise<XtractInvoice> {
  const { data } = await xtractHttp.get(`/invoices/${invoiceId}`);

  // Montos saneados
  const total_amount = toNumber(data.total_amount) ?? 0;
  const amount = toNumber(data.amount) ?? 0;

  // OC: recogemos de varias rutas y normalizamos (si no hay, queda '')
  const ocRaw = pickOc(data);
  const orden_de_compra = ocRaw ? normalizeOcNumber(ocRaw) : "";

  // Remito: primero buscamos en extras, luego en la raíz
  const remito = String(data?.extras?.remito ?? data?.remito ?? "").trim();

  const products = Array.isArray(data.products)
    ? data.products.map((p: any) => ({
        id: p.id,
        description: p.description,
        amount: p.amount,
        unit_amount: p.unit_amount,
        quantity: p.quantity,
        imputations: p.imputations ?? null,
      }))
    : [];

  const taxes = Array.isArray(data.taxes)
    ? data.taxes.map((t: any) => ({
        key: t.key,
        label: t.label,
        amount: String(t.amount),
      }))
    : [];

  // ✅ Normalización (temporal o permanente) de extras.type
  // - trim + lowercase para evitar valores tipo " Nota_De_Credito "
  const extrasType =
    typeof data?.extras?.type === "string"
      ? data.extras.type.trim().toLowerCase()
      : null;

  const extrasSubtype =
    typeof data?.extras?.subtype === "string"
      ? data.extras.subtype.trim()
      : (data?.extras?.subtype ?? null);

  // Extras: preservamos y añadimos alias comunes para OC + remito + numero_de_cliente
  const extras = {
    tipo_de_cambio: data?.extras?.tipo_de_cambio ?? null,
    punto_de_venta: data?.extras?.punto_de_venta,
    subtotal_sin_iva: data?.extras?.subtotal_sin_iva ?? null,
    electronic_authorization_id_expiration_date:
      data?.extras?.electronic_authorization_id_expiration_date ?? null,

    // ✅ type/subtype normalizados
    type: extrasType,
    subtype: extrasSubtype,

    // alias OC
    orden_de_compra: data?.extras?.orden_de_compra ?? null,
    purchase_order: data?.extras?.purchase_order ?? null,
    company: data?.extras?.company ?? null,

    // remito tal como viene de Xtract (si lo manda en extras)
    remito: data?.extras?.remito ?? null,

    // número de cliente (para COMPINT)
    numero_de_cliente: data?.extras?.numero_de_cliente ?? null,
  };

  const inv: XtractInvoice = {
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

    // requerido por el tipo: nunca undefined
    orden_de_compra,

    // remito ya normalizado (string o "")
    remito,

    extras,
    imputations: data.imputations ?? null,
    products,
    taxes,

    electronic_authorization_id: data.electronic_authorization_id,

    // en algunos Xtracts proveedor va en client_tax_id
    supplier_id: data.client_tax_id || data.supplier_id,

    description: data.description,
    due_date: data.expiration_date || data.due_date,
    created_at: data.created_at,
  };

  // Log útil para depurar OCs y type
  if (!orden_de_compra) {
    logger.info(
      { invoiceId, extrasType },
      "Xtract: factura SIN OC (orden_de_compra vacío)"
    );
  } else {
    logger.info(
      { invoiceId, orden_de_compra, extrasType },
      "Xtract: factura CON OC detectada"
    );
  }

  return inv;
}

export interface XtractFileUrlResponse {
  url: string;
  filename: string;
}

export async function getInvoiceFileUrl(
  invoiceId: number
): Promise<XtractFileUrlResponse> {
  const path = `/invoices/${invoiceId}/file_url`;
  logger.info(
    { url: `${xtractHttp.defaults.baseURL}${path}` },
    "Xtract file_url - REQUEST"
  );

  const res: AxiosResponse<XtractFileUrlResponse> = await xtractHttp.get(path);

  logger.info(
    {
      status: res.status,
      dataPreview: { hasUrl: !!res.data?.url, filename: res.data?.filename },
    },
    "Xtract file_url - RESPONSE"
  );

  return res.data;
}
