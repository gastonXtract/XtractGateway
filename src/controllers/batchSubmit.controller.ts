// src/controllers/invoices/batchSubmit.controller.ts
import type { Request, Response } from "express";
import { logger } from "../utils/logger.js";
import { getInvoiceById } from "../services/xtract/xtractClient.js";
import { determineCompany } from "../mapping/rules.js";
import { submitInvoiceWithPerceptionsLinePostingAndPdfAndContabNoPO } from "../usecases/submitInvoiceWithPerceptionsLinePostingAndPdfAndContabNoPO.js";

type BatchItemResult = {
  invoiceId: number;         // ID Xtract (entrada)
  invoiceNo?: string;        // Nº factura (reglas)
  objkey?: string;           // Objkey del documento virtual IFS
  ifsInvoiceId?: number;     // InvoiceId (value) que devuelve finishInvoice
  company?: string;          // Compañía determinada
  identity?: string;         // Supplier Identity
  contabStatus?: number | null; // ← puede ser null en flujo CON OC (sin contab)
  xtractAccounted?: string;  // "completed" | "with_errors"
  status: "success" | "error";
  error?: string;
};

export async function batchSubmitWithPerceptionsPdfAndContab(
  req: Request,
  res: Response
) {
  const ids = req?.body?.Invoices;

  if (!Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({
      ok: false,
      error: 'Body debe ser { "Invoices": [number, ...] } (no vacío)',
    });
  }

  const results: BatchItemResult[] = [];

  // Procesamiento SECUENCIAL para no saturar IFS
  for (const rawId of ids) {
    const id = Number(rawId);
    if (!Number.isFinite(id)) {
      results.push({
        invoiceId: Number.isNaN(id) ? -1 : id,
        status: "error",
        error: "InvoiceId inválido (no numérico)",
      });
      continue;
    }

    try {
      // company para el resumen sin tocar el use-case
      const inv = await getInvoiceById(id);
      const company = determineCompany(inv, undefined, undefined);

      const r = await submitInvoiceWithPerceptionsLinePostingAndPdfAndContabNoPO({
        invoiceId: id,
      });

      const successResult: BatchItemResult = {
        invoiceId: id,
        company,
        contabStatus: r.contabStatus ?? null,
        status: "success",
      };

      if (typeof r.invoiceNo === "string") successResult.invoiceNo = r.invoiceNo;
      if (typeof r.objkey === "string") successResult.objkey = r.objkey;
      if (typeof r.identity === "string") successResult.identity = r.identity;
      if (typeof r.xtractAccounted === "string") {
        successResult.xtractAccounted = r.xtractAccounted;
      }

      const ifsInvoiceIdNum = Number(r.invoiceIdValue);
      if (Number.isFinite(ifsInvoiceIdNum)) {
        successResult.ifsInvoiceId = ifsInvoiceIdNum;
      }

      results.push(successResult);
    } catch (err: any) {
      const msg =
        err?.response?.data?.message ||
        err?.response?.data?.Message ||
        err?.message ||
        "Fallo desconocido";
      logger.error({ invoiceId: id, err: msg }, "BATCH SUBMIT - ERROR");
      results.push({
        invoiceId: id,
        status: "error",
        error: msg,
      });
    }
  }

  const succeeded = results.filter(r => r.status === "success").length;
  const failed = results.length - succeeded;

  // 207 si hay mezcla de éxitos/errores
  const statusCode = failed > 0 && succeeded > 0 ? 207 : 200;

  return res.status(statusCode).json({
    ok: failed === 0,
    total: results.length,
    succeeded,
    failed,
    results,
  });
}
