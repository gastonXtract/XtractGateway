// src/services/ifs/purchaseOrdersClient.ts
import { ifsHttp } from "../../config/http.js";
import { logger } from "../../utils/logger.js";

export type PurchaseOrderRef = {
  luname?: string;
  keyref?: string;
  OrderNo: string;
  Company: string;
  Contract?: string | null;
  VendorNo: string;
  VendorName?: string | null;
  WantedReceiptDate?: string | null;
  BuyerCode?: string | null;
  CurrencyCode?: string | null;
  DeliveryTerms?: string | null;
  ShipViaCode?: string | null;
  PayTermId?: string | null;
  Objstate?: string | null;
};

function normalizeOcNumber(raw: string): string {
  const digits = String(raw || "").replace(/\D+/g, "");
  return digits.replace(/^0+/, "") || digits;
}

// Proyección IFS (no tocar a menos que cambie el endpoint)
const PATH =
  "/ManualSupplierInvoiceAssistantHandling.svc/Reference_PurchaseOrderMcLov";

/**
 * Busca datos de la OC en IFS y devuelve Company, VendorNo, PayTermId, etc.
 * - Normaliza la OC (remueve no-dígitos y ceros a la izquierda).
 * - Devuelve null si no hay dato o la respuesta no es 2xx o no trae OrderNo.
 */
export async function getPurchaseOrderRefByOrderNo(
  ocRaw: string
): Promise<PurchaseOrderRef | null> {
  const oc = normalizeOcNumber(ocRaw);
  if (!oc) {
    logger.warn({ ocRaw }, "IFS PO lookup: OC vacía tras normalizar");
    return null;
  }

  const url = `${PATH}(OrderNo='${encodeURIComponent(oc)}')`;

  try {
    const resp = await ifsHttp.get<PurchaseOrderRef>(url, {
      validateStatus: () => true,
      headers: { Accept: "application/json" },
    });

    logger.info(
      { url, oc, status: resp.status },
      "IFS PO lookup - response status"
    );

    // A veces IFS puede envolver en objeto simple o devolver vacíos con 2xx.
    const data: any = resp.data;

    if (resp.status >= 200 && resp.status < 300 && data && data.OrderNo) {
      return data as PurchaseOrderRef;
    }

    logger.warn(
      { url, oc, status: resp.status, data },
      "IFS PO lookup devolvió no-2xx o sin OrderNo"
    );
    return null;
  } catch (err: any) {
    logger.error(
      { url, oc, err: err?.message },
      "IFS PO lookup error (Reference_PurchaseOrderMcLov)"
    );
    return null;
  }
}
