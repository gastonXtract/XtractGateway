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

  orden_de_compra: string;    // OC normalizada (solo dígitos, sin ceros a la izquierda)
  remito?: string;            // Nº de remito (ej: "0005-00038512")

  number?: string;

  extras?: {
    type?: string | null;     // ej: "factura"
    subtype?: string | null;  // ej: "A"
    punto_de_venta?: string;  // "0037"
    subtotal_sin_iva?: string | null;
    tipo_de_cambio?: string | null;
    electronic_authorization_id_expiration_date?: string | null;

    // alias y datos adicionales que usamos en el mapper
    orden_de_compra?: string | null;
    purchase_order?: string | null;
    company?: string | null;
    numero_de_cliente?: string | null;

    remito?: string | null;   // remito en extras (si viene por ahí)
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
    auxiliar3?: string;       // "PIB" / "LNM" / etc
    auxiliar4?: string;       // "FAP" / etc (SeriesId)
    auxiliar5?: string;
    auxiliar6?: string;       // Identity
    auxiliar8?: string;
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

  /**
   * Impuestos/percepciones tal como vienen de Xtract.
   * amount llega como string; lo convertimos luego en el mapper de tax items.
   */
  taxes?: Array<{
    key?: string;    // p.ej. "iva_27", "tasa_municipal_..."
    label?: string;  // descripción legible
    amount?: string; // "567471.98" (string)
  }>;

  supplier_id?: string;
  description?: string;
}
