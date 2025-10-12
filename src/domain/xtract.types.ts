// src/domain/xtract.types.ts

export interface XtractInvoice {
  id: number;
  currency: string;           // "ARS"
  date: string;               // "DD/MM/YYYY"
  total_amount: number;
  amount?: number;

  client_business_name?: string;
  client_tax_id?: string;
  provider_business_name?: string;
  provider_tax_id?: string;

  number?: string;

  extras?: {
    type?: string | null;     // ej: "factura"
    subtype?: string | null;  // ej: "A"
    punto_de_venta?: string;  // "0037"
    subtotal_sin_iva?: string | null;
    tipo_de_cambio?: string | null;
    electronic_authorization_id_expiration_date?: string | null;
  } | null;

  electronic_authorization_id?: string;

  due_date?: string;          // "DD/MM/YYYY"
  created_at?: string;        // ISO

  origin?: {
    uploader?: string | null;
  } | null;

  imputations?: {
    auxiliar1?: string;
    auxiliar2?: string;
    auxiliar3?: string;       // "PIB"
    auxiliar4?: string;
    auxiliar5?: string;
    countable_account?: string;
  } | null;

  products?: Array<{
    id: number;
    description?: string;
    amount?: string;
    unit_amount?: string;
    quantity?: number;
    imputations?: XtractInvoice['imputations'] | null;
  }>;

  supplier_id?: string;
  description?: string;
}
