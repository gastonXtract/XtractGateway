import type { Request, Response } from "express";
import dayjs from "dayjs";
import customParseFormat from "dayjs/plugin/customParseFormat.js";
dayjs.extend(customParseFormat);

import { logger } from "../utils/logger.js";
import { getInvoiceById } from "../services/xtract/xtractClient.js";
import { rules } from "../mapping/rules.js";
import { submitInvoiceWithPerceptionsLinePostingAndPdfNoPO } from "../usecases/submitInvoiceWithPerceptionsLinePostingAndPdfNoPO.js";
import { submitInvoiceWithPerceptionsLinePostingAndPdfAndContabNoPO } from "../usecases/submitInvoiceWithPerceptionsLinePostingAndPdfAndContabNoPO.js";

// -------- helpers --------
const ISO = "YYYY-MM-DD";
const norm = (s?: string | null) =>
  String(s ?? "")
    .replace(/[\s_]+/g, "")
    .toUpperCase();

function parseIsoOrToday(d?: string | Date | null): string {
  if (!d) return dayjs().format(ISO);
  if (typeof d === "string") {
    const a = dayjs(d, "DD/MM/YYYY", true);
    if (a.isValid()) return a.format(ISO);
    const b = dayjs(d);
    return b.isValid() ? b.format(ISO) : dayjs().format(ISO);
  }
  const c = dayjs(d);
  return c.isValid() ? c.format(ISO) : dayjs().format(ISO);
}

function parseMoney(raw: unknown): number {
  if (raw === null || raw === undefined) return 0;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : 0;

  let s = String(raw).trim();
  if (!s) return 0;

  // EU/AR: -1.234.567,89
  const euLike = /^-?\d{1,3}(\.\d{3})+(,\d+)?$/;
  if (euLike.test(s)) {
    s = s.replace(/\./g, "").replace(",", ".");
    const n = Number(s);
    return Number.isFinite(n) ? n : 0;
  }

  // US: -1,234,567.89
  const usThousands = /^-?\d{1,3}(,\d{3})+(\.\d+)?$/;
  if (usThousands.test(s)) {
    s = s.replace(/,/g, "");
    const n = Number(s);
    return Number.isFinite(n) ? n : 0;
  }

  if (s.includes(",") && !s.includes(".")) s = s.replace(",", ".");
  s = s.replace(/\s/g, "");
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
}

// Si auxiliar4 = "COMPINTLNM" (sin espacio), reportamos InvoiceNo vacío
function computeInvoiceNoForReport(inv: any): string {
  const aux4 = String(inv?.imputations?.auxiliar4 ?? "").trim();
  if (norm(aux4) === "COMPINTLNM") return "";
  return rules.InvoiceNo(inv).InvoiceNo ?? "";
}

function getVendorNo(inv: any): string {
  return String(inv?.provider_tax_id ?? inv?.client_tax_id ?? "").trim();
}

function extractIfsError(err: any): string {
  const d = err?.response?.data;
  if (typeof d === "string") return d;

  if (d && typeof d === "object") {
    if (typeof d.message === "string") return d.message;
    if (d.error?.message) return String(d.error.message);
    if (d.ErrorMessage) return String(d.ErrorMessage);
    if (d.Message) return String(d.Message);
    const asStr = JSON.stringify(d);
    const m = asStr.match(/HTTP\/1\.1\s+\d{3}\s+[^\r\n]+/i);
    if (m) return m[0];
    return asStr;
  }

  return err?.message || "Error desconocido de IFS";
}

// -------- controller --------
export async function bulkSubmitWithPerceptionsAndPdf(
  req: Request,
  res: Response
) {
  const payload = req.body ?? {};
  const ids: unknown = payload.Invoices ?? payload.invoices;

  if (!Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({
      error: "BAD_REQUEST",
      message: 'Debes enviar un body con { "Invoices": [ids...] }',
    });
  }

  const results: Array<{
    id: number;
    ok: boolean;
    invoiceNo?: string;
    invoiceDate?: string;
    identity?: string;
    vendorNo?: string;
    totalAmount?: number;
    objkey?: string;
    finishStatus?: number;
    ifsStatus?: number;
    ifsError?: string;
    error?: string;
  }> = [];

  let okCount = 0;
  let failCount = 0;

  for (const rawId of ids) {
    const id = Number(rawId);
    if (!Number.isFinite(id) || id <= 0) {
      failCount++;
      results.push({
        id: Number(rawId) || 0,
        ok: false,
        invoiceNo: "",
        vendorNo: "",
        ifsError: "id inválido",
        error: "id inválido",
      });
      continue;
    }

    // Traemos Xtract antes de intentar enviar, para poder devolver datos aun si falla
    let inv: any = null;
    try {
      inv = await getInvoiceById(id);
    } catch (preErr: any) {
      failCount++;
      results.push({
        id,
        ok: false,
        invoiceNo: "",
        vendorNo: "",
        ifsError: "No se pudo obtener la factura desde Xtract",
        error: preErr?.message || "Xtract error",
      });
      continue;
    }

    // Datos para el reporte (éxito o error)
    const identityFromAux = (inv?.imputations?.auxiliar6 ?? "")
      .toString()
      .trim();
    const identityFromRules = rules.Identity(inv).Identity;
    const identityXtract = identityFromAux || identityFromRules;

    const invoiceDate = parseIsoOrToday(inv?.date);
    const totalAmount = parseMoney(inv?.total_amount ?? 0);
    const invoiceNo = computeInvoiceNoForReport(inv);
    const vendorNo = getVendorNo(inv);

    try {
      // Ejecutar flujo (percepciones + postings + PDF adjunto)
      const submitRes = await submitInvoiceWithPerceptionsLinePostingAndPdfNoPO(
        {
          invoiceId: id,
        }
      );

      okCount++;
      results.push({
        id,
        ok: true,
        invoiceNo,
        invoiceDate,
        identity: submitRes.identity || identityXtract, // ← Identity desde el usecase (fallback Xtract)
        vendorNo,
        totalAmount,
        objkey: submitRes.objkey, // ← Objkey del usecase
        finishStatus: submitRes.finishStatus,
      });
    } catch (err: any) {
      failCount++;

      const ifsStatus = err?.status ?? err?.response?.status;
      const ifsError = extractIfsError(err);

      logger.error(
        { id, ifsStatus, ifsError, stack: err?.stack },
        "BULK submit-with-perceptions-and-pdf - ERROR procesando id"
      );

      results.push({
        id,
        ok: false,
        invoiceNo,
        invoiceDate,
        identity: identityXtract, // en error devolvemos la de Xtract
        vendorNo,
        totalAmount,
        ifsStatus,
        ifsError,
        error: err?.message || "Fallo desconocido al procesar la factura",
      });
    }
  }

  return res.status(207).json({
    message: "Proceso bulk finalizado",
    total: results.length,
    okCount,
    failCount,
    results,
  });
}

export async function submitInvoiceToIFSWithPerceptionsPdf_AndContab(req: Request, res: Response) {
  const id = Number(req.params.id);
  if (!Number.isFinite(id) || id <= 0) {
    return res.status(400).json({ error: 'BAD_REQUEST', message: 'id inválido' });
  }

  try {
    // ÚNICA llamada: corre tu flujo "final" (percepciones + PDF + contab + marcado Xtract).
    const result = await submitInvoiceWithPerceptionsLinePostingAndPdfAndContabNoPO({ invoiceId: id });

    // Si el use-case no devuelve nada explícito, respondé 204. Si devuelve algo, lo pasás tal cual.
    if (result === undefined || result === null) {
      return res.status(204).end();
    }

    return res.status(200).json(result);
  } catch (err: any) {
    const status = err?.status ?? err?.response?.status ?? 500;
    const message =
      err?.message ||
      (typeof err?.response?.data === 'string' ? err.response.data : 'Error procesando la factura');

    logger.error({ id, status, message }, 'submit-with-perceptions-pdf-and-contab - ERROR');
    return res.status(status).json({ error: 'PROCESS_ERROR', message });
  }
}