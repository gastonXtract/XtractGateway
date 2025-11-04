import { ifsHttp } from "../../config/http.js";
import { logger } from "../../utils/logger.js";

const BASE = "/ManualSupplierInvoiceAssistantHandling.svc";

/**
 * PASO 1: Crear SourceLine para una línea (Objkey de ManSuppInvoiceItems)
 */
export async function createSourceLineForItem(args: {
  SourceObjkey: string; // Objkey de la LÍNEA creada en ManSuppInvoiceItems
  CalcBase?: "NET_BASE" | "GROSS_BASE";
  PackageName?: "MAN_SUPP_INVOICE_API";
}) {
  const payload = {
    CalcBase: args.CalcBase ?? "NET_BASE",
    PackageName: args.PackageName ?? "MAN_SUPP_INVOICE_API",
    SourceObjkey: args.SourceObjkey,
  };

  logger.info({ url: `${BASE}/SourceLines`, payload }, "IFS SourceLines - POST (crear)");

  const r = await ifsHttp.post(`${BASE}/SourceLines`, payload);

  // OData a veces pone Objkey con mayúscula, o keyref; cubrimos variantes
  const raw = r.data ?? {};
  const objkey: string | undefined =
    raw.Objkey || raw.objkey || raw.keyref || raw.KeyRef || raw.keyRef;

  logger.info({ status: r.status, Objkey: objkey }, "IFS SourceLines - creado");

  return { status: r.status, objkey, data: r.data };
}

/**
 * PASO 2: agregar 1 TaxItem a un SourceLine (usar objkey DEL SOURCE LINE)
 */
export async function postTaxItemToSourceLine(srcLineObjkey: string, taxItemPayload: Record<string, any>) {
  const url = `${BASE}/SourceLines(Objkey='${srcLineObjkey}')/TaxItems`;
  logger.info({ url, taxItemPayload }, "IFS SourceLines - POST TaxItem");

  try {
    const r = await ifsHttp.post(url, taxItemPayload);
    logger.info({ status: r.status }, "IFS SourceLines - TaxItem OK");
    return { status: r.status, data: r.data };
  } catch (err: any) {
    logger.error(
      { status: err?.response?.status, data: err?.response?.data, url, sent: taxItemPayload },
      "IFS SourceLines - ERROR TaxItem"
    );
    const e: any = new Error(`IFS SourceLines TaxItem failed: ${err?.response?.status ?? "?"}`);
    e.status = err?.response?.status;
    e.data = err?.response?.data;
    e.sentBody = taxItemPayload;
    throw e;
  }
}

/**
 * PASO 3: guardar TaxItems del SourceLine
 */
export async function saveSourceLineTaxItems(srcLineObjkey: string) {
  const url = `${BASE}/SourceLines(Objkey='${srcLineObjkey}')/IfsApp.ManualSupplierInvoiceAssistantHandling.SourceLineVirtual.SaveToSrcTaxItemTable`;
  logger.info({ url }, "IFS SourceLines - SaveToSrcTaxItemTable");

  const r = await ifsHttp.post(url, {}); // sin body
  logger.info({ status: r.status, data: r.data }, "IFS SourceLines - saved");
  return { status: r.status, data: r.data };
}
