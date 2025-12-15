// src/services/ifs/cancelInvoiceClient.ts
import { ifsHttp } from "../../config/http.js";
import { logger } from "../../utils/logger.js";

export type CancelAndNewInvoicePayload = {
  Company: string;   // Compañía (ej: "LSM")
  Identity: string;  // Proveedor (ej: "302")
  SeriesId: string;  // Tipo factura (ej: "FAP")
  InvoiceNo: string; // Punto de venta + número factura (ej: "00019-00094347")
  InvoiceId: number; // Id factura en IFS
  Currency: string;  // Moneda (ej: "ARS")
  CopyMode: string;  // "FALSE"
  ShowVoucher: string; // "TRUE"
};

export type CancelAndNewInvoiceResponse = {
  Objkey?: string;
  [k: string]: any;
};

export async function cancelAndNewInvoiceVirtual(
  payload: CancelAndNewInvoicePayload
) {
  const url = "/ManualSupplierInvoiceHandling.svc/CancelAndNewInvoiceVirtualSet";

  const resp = await ifsHttp.post<CancelAndNewInvoiceResponse>(url, payload, {
    validateStatus: () => true,
  });

  logger.info(
    {
      url,
      status: resp.status,
      request: payload,
      responsePreview: resp.data,
    },
    "IFS – CancelAndNewInvoiceVirtual"
  );

  return resp;
}

export async function cancelInvoice(params: { Objkey: string }) {
  const url = "/ManualSupplierInvoiceHandling.svc/CancelInvoice";

  const resp = await ifsHttp.post(url, params, {
    validateStatus: () => true,
  });

  logger.info(
    {
      url,
      status: resp.status,
      objkey: params.Objkey,
      responsePreview: resp.data,
    },
    "IFS – CancelInvoice"
  );

  return resp;
}
