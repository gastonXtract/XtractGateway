// src/controllers/invoices.controller.ts
import type { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { processInvoiceNoPO } from '../usecases/processInvoiceNoPO.js';
import { submitInvoiceNoPO } from '../usecases/submitInvoiceNoPO.js';
import { submitInvoiceWithLineNoPO } from '../usecases/submitInvoiceWithLineNoPO.js';
import { logger } from '../utils/logger.js';
import { submitInvoiceWithLineAndTaxesNoPO } from '../usecases/submitInvoiceWithLineAndTaxesNoPO.js';
import { submitInvoiceWithLineAndPostingNoPO } from '../usecases/submitInvoiceWithLineAndPostingNoPO.js';
import { invoicesRouter } from '../routes/invoices.routes.js';
import { bulkSubmitProvidedFromFile } from '../usecases/bulkSubmitProvidedFromFile.js';
import { submitWithLineAndPostingById } from '../usecases/submitWithLineAndPostingById.js';

// 🔹 NUEVO: flujo con percepciones (SourceLines → TaxItems → Save) + postings + finish
import { submitInvoiceWithPerceptionsLineAndPostingNoPO } from '../usecases/submitInvoiceWithPerceptionsLineAndPostingNoPO.js';
import { submitInvoiceWithPerceptionsLinePostingAndPdfNoPO } from '../usecases/submitInvoiceWithPerceptionsLinePostingAndPdfNoPO.js';

const paramsSchema = z.object({ id: z.coerce.number().int().positive() });
const querySchema = z.object({
  company: z.string().trim().min(1).optional(),
  ivaPct: z.coerce.number().min(0).max(100).optional(),
  montoEsNeto: z.coerce.boolean().optional(),
});

export async function getInvoiceMappedForIFS(req: Request, res: Response) {
  try {
    const { id } = paramsSchema.parse(req.params);
    const { company, ivaPct, montoEsNeto } = querySchema.parse(req.query);

    const input = {
      invoiceId: id,
      ...(company ? { companyOverride: company } : {}),
      ...(typeof ivaPct === "number" ? { ivaPctOverride: ivaPct } : {}),
      ...(typeof montoEsNeto === "boolean" ? { montoEsNetoOverride: montoEsNeto } : {}),
    };

    const result = await processInvoiceNoPO(input as any);
    return res.status(200).json(result);
  } catch (err: any) {
    logger.error({ err: err?.message, stack: err?.stack }, "Error in GET /invoices/:id/ifs");
    return res.status(400).json({
      error: "BAD_REQUEST",
      message: err?.message ?? "Invalid input or processing error",
    });
  }
}

export async function submitInvoiceToIFS(req: Request, res: Response) {
  try {
    const { id } = paramsSchema.parse(req.params);
    const { company, ivaPct, montoEsNeto } = querySchema.parse(req.query);

    const input = {
      invoiceId: id,
      ...(company ? { companyOverride: company } : {}),
      ...(typeof ivaPct === 'number' ? { ivaPctOverride: ivaPct } : {}),
      ...(typeof montoEsNeto === 'boolean' ? { montoEsNetoOverride: montoEsNeto } : {}),
    };

    const result = await submitInvoiceNoPO(input as any);
    return res.status(201).json({
      objkey: result.objkey,
      postStatus: result.postStatus,
      patchStatus: result.patchStatus,
    });
  } catch (err: any) {
    logger.error({ err }, 'Error in POST /invoices/:id/ifs/submit');
    return res.status(400).json({
      error: 'BAD_REQUEST',
      message: err?.message ?? 'Submit failed',
    });
  }
}

// 🔹 Mantengo tu handler existente
export async function submitInvoiceToIFSWithLine(req: Request, res: Response) {
  try {
    const { id } = paramsSchema.parse(req.params);
    const { company, ivaPct, montoEsNeto } = querySchema.parse(req.query);

    const input = {
      invoiceId: id,
      ...(company ? { companyOverride: company } : {}),
      ...(typeof ivaPct === 'number' ? { ivaPctOverride: ivaPct } : {}),
      ...(typeof montoEsNeto === 'boolean' ? { montoEsNetoOverride: montoEsNeto } : {}),
    };

    const result = await submitInvoiceWithLineNoPO(input as any);

    return res.status(201).json({
      objkey: result.objkey,
      postStatus: result.postStatus,
      patchStatus: result.patchStatus,
      lineStatus1: result.lineStatus1,
      lineStatus2: result.lineStatus2 ?? null,
      finishStatus: result.finishStatus,
      ivaLinePayload: result.ivaLinePayload,
      iva0LinePayload: result.iva0LinePayload ?? null,
    });
  } catch (err: any) {
    logger.error({ err }, 'Error in POST /invoices/:id/ifs/submit-with-line');
    return res.status(400).json({
      error: 'BAD_REQUEST',
      message: err?.message ?? 'Submit with line failed',
    });
  }
}

export async function submitInvoiceToIFSWithLineAndTaxes(req: Request, res: Response) {
  try {
    const { id } = paramsSchema.parse(req.params);
    const { company, ivaPct, montoEsNeto } = querySchema.parse(req.query);

    const input = {
      invoiceId: id,
      ...(company ? { companyOverride: company } : {}),
      ...(typeof ivaPct === 'number' ? { ivaPctOverride: ivaPct } : {}),
      ...(typeof montoEsNeto === 'boolean' ? { montoEsNetoOverride: montoEsNeto } : {}),
    };

    const result = await submitInvoiceWithLineAndTaxesNoPO(input as any);
    return res.status(201).json(result);
  } catch (err: any) {
    logger.error({ err }, 'Error in POST /invoices/:id/ifs/submit-with-line-and-taxes');
    return res.status(400).json({
      error: 'BAD_REQUEST',
      message: err?.message ?? 'Submit with line and taxes failed',
    });
  }
}

export async function submitInvoiceToIFSWithLineAndPosting(req: Request, res: Response) {
  try {
    const { id } = paramsSchema.parse(req.params);
    const { company, ivaPct, montoEsNeto } = querySchema.parse(req.query);

    const input = {
      invoiceId: id,
      ...(company ? { companyOverride: company } : {}),
      ...(typeof ivaPct === 'number' ? { ivaPctOverride: ivaPct } : {}),
      ...(typeof montoEsNeto === 'boolean' ? { montoEsNetoOverride: montoEsNeto } : {}),
    };

    const result = await submitInvoiceWithLineAndPostingNoPO(input as any);
    return res.status(201).json(result);
  } catch (err: any) {
    logger.error({ err }, 'Error in POST /invoices/:id/ifs/submit-with-line-and-posting');
    return res.status(400).json({
      error: 'BAD_REQUEST',
      message: err?.message ?? 'Submit with line and posting failed',
    });
  }
}

// 🔹 NUEVO HANDLER: “lo mismo que submit-with-line-and-posting” + percepciones (si las hay)
export async function submitInvoiceToIFSWithPerceptionsLineAndPosting(req: Request, res: Response) {
  try {
    const { id } = paramsSchema.parse(req.params);
    const { company, ivaPct, montoEsNeto } = querySchema.parse(req.query);

    const input = {
      invoiceId: id,
      ...(company ? { companyOverride: company } : {}),
      ...(typeof ivaPct === 'number' ? { ivaPctOverride: ivaPct } : {}),
      ...(typeof montoEsNeto === 'boolean' ? { montoEsNetoOverride: montoEsNeto } : {}),
    };

    const result = await submitInvoiceWithPerceptionsLineAndPostingNoPO(input as any);
    return res.status(201).json(result);
  } catch (err: any) {
    logger.error({ err }, 'Error in POST /invoices/:id/ifs/submit-with-perceptions-line-and-posting');
    return res.status(400).json({
      error: 'BAD_REQUEST',
      message: err?.message ?? 'Submit with perceptions + line + posting failed',
    });
  }
}

/*  ====== Bulk (sin cambios) ======  */
type BulkItemOk = {
  invoiceId: number;
  invoiceNo: string;
  objkey: string;
  finishStatus: number;
};

type BulkItemErr = {
  invoiceId: number;
  error: string;
  status?: number;
};

function pickInvoiceId(inv: any): number | null {
  const cands = [inv?.id, inv?.invoiceId, inv?.Id, inv?.ID, inv?.invoice?.id, inv?.data?.id];
  for (const c of cands) {
    const n = Number(c);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

export async function bulkSubmitFromInvoicesHandler(req: Request, res: Response) {
  const raw = Array.isArray(req.body) ? req.body : req.body?.invoices;
  if (!Array.isArray(raw) || raw.length === 0) {
    return res.status(400).json({ message: 'Body inválido. Enviá un array de facturas, o { "invoices": [...] } con al menos 1 elemento.' });
  }

  const ids: number[] = [];
  const failures: BulkItemErr[] = [];

  raw.forEach((inv, idx) => {
    const id = pickInvoiceId(inv);
    if (id === null) {
      failures.push({ invoiceId: Number.NaN, error: `No se encontró un id en invoices[${idx}]` });
    } else {
      ids.push(id);
    }
  });

  const uniqueIds = Array.from(new Set(ids));
  const successes: BulkItemOk[] = [];

  for (const invoiceId of uniqueIds) {
    try {
      const r = await submitWithLineAndPostingById(invoiceId);
      successes.push({ invoiceId, invoiceNo: r.invoiceNo, objkey: r.objkey, finishStatus: r.finishStatus });
      logger.info({ invoiceId, ...r }, 'BULK-FROM-INVOICES: OK');
    } catch (e: any) {
      const fail: BulkItemErr = { invoiceId, error: e?.message ?? String(e), status: e?.status };
      failures.push(fail);
      logger.error({ ...fail, stack: e?.stack }, 'BULK-FROM-INVOICES: ERROR');
    }
  }

  return res.json({
    ranAt: new Date().toISOString(),
    counts: {
      totalInvoices: raw.length,
      withValidId: uniqueIds.length,
      success: successes.length,
      failed: failures.length,
    },
    results: successes,
    failures,
  });
}

export async function submitInvoiceToIFSWithPerceptionsAndPdf(req: Request, res: Response, next: NextFunction) {
  try {
    const invoiceId = Number(req.params.id);
    const { companyOverride, ivaPctOverride, montoEsNetoOverride } = req.body || {};

    const r = await submitInvoiceWithPerceptionsLinePostingAndPdfNoPO({
      invoiceId,
      companyOverride,
      ivaPctOverride,
      montoEsNetoOverride,
    });

    return res.status(200).json(r);
  } catch (err) {
    next(err);
  }
}


