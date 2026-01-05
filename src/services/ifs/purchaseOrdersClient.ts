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

const PATH =
  "/ManualSupplierInvoiceAssistantHandling.svc/Reference_PurchaseOrderMcLov";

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

    logger.info({ url, oc, status: resp.status }, "IFS PO lookup - response status");

    // ✅ NUEVO: si IFS devuelve 404, lo tratamos como error controlado
    if (resp.status === 404) {
      const err: any = new Error(`OC no encontrada en IFS (OrderNo=${oc})`);
      err.code = "PO_NOT_FOUND";
      err.status = 404;
      err.oc = oc;
      err.url = url;
      err.data = resp.data;
      throw err;
    }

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
    // ✅ IMPORTANTE: si es PO_NOT_FOUND lo re-lanzamos para que lo maneje el usecase
    if (err?.code === "PO_NOT_FOUND") throw err;

    logger.error(
      { url, oc, err: err?.message },
      "IFS PO lookup error (Reference_PurchaseOrderMcLov)"
    );
    return null;
  }
}
