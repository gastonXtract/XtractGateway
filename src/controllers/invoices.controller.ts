// src/controllers/invoices.controller.ts
import type { Request, Response } from 'express';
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
      ...(typeof ivaPct === 'number' ? { ivaPctOverride: ivaPct } : {}),
      ...(typeof montoEsNeto === 'boolean' ? { montoEsNetoOverride: montoEsNeto } : {}),
    };

    const result = await processInvoiceNoPO(input as any);
    return res.status(200).json(result);
  } catch (err: any) {
    logger.error({ err }, 'Error in GET /invoices/:id/ifs');
    return res.status(400).json({
      error: 'BAD_REQUEST',
      message: err?.message ?? 'Invalid input or processing error',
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

// 🔹 POST + PATCH + POST línea + Finish, devolviendo también el JSON de la línea enviada a IFS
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
      // ahora devolvemos ambos estados de líneas
      lineStatus1: result.lineStatus1,         // línea IVA_CF27
      lineStatus2: result.lineStatus2 ?? null, // línea IVA_0 (puede no crearse)
      finishStatus: result.finishStatus,
      // y ambos payloads para trazabilidad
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

type BulkItemOk = {
  invoiceId: number;
  invoiceNo: string;
  objkey: string;
  finishStatus: number;
};

type BulkItemErr = {
  invoiceId: number;   // siempre número; si no se encontró, usaremos NaN
  error: string;
  status?: number;
};

function pickInvoiceId(inv: any): number | null {
  // Buscamos id en varias variantes comunes
  const cands = [
    inv?.id,
    inv?.invoiceId,
    inv?.Id,
    inv?.ID,
    inv?.invoice?.id,
    inv?.data?.id,
  ];
  for (const c of cands) {
    const n = Number(c);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

/**
 * POST /invoices/ifs/bulk-submit-from-invoices
 * Body admitido:
 *   - { "invoices": [ { ...factura... }, ... ] }
 *   - [ { ...factura... }, ... ]
 */
export async function bulkSubmitFromInvoicesHandler(req: Request, res: Response) {
  const raw = Array.isArray(req.body) ? req.body : req.body?.invoices;

  if (!Array.isArray(raw) || raw.length === 0) {
    return res
      .status(400)
      .json({ message: 'Body inválido. Enviá un array de facturas, o { "invoices": [...] } con al menos 1 elemento.' });
  }

  // Extraemos IDs válidos y logueamos los que no tienen id
  const ids: number[] = [];
  const failures: BulkItemErr[] = [];

  raw.forEach((inv, idx) => {
    const id = pickInvoiceId(inv);
    if (id === null) {
      failures.push({
        invoiceId: Number.NaN,
        error: `No se encontró un id en invoices[${idx}]`,
      });
    } else {
      ids.push(id);
    }
  });

  // De-duplicamos ids para evitar dobles envíos accidentales
  const uniqueIds = Array.from(new Set(ids));

  const successes: BulkItemOk[] = [];

  // Procesamos SECuencialmente para no saturar IFS
  for (const invoiceId of uniqueIds) {
    try {
      // Debe devolver { invoiceNo, objkey, finishStatus } (tu flujo confiable)
      const r = await submitWithLineAndPostingById(invoiceId);

      successes.push({
        invoiceId,
        invoiceNo: r.invoiceNo,
        objkey: r.objkey,
        finishStatus: r.finishStatus,
      });

      logger.info({ invoiceId, ...r }, 'BULK-FROM-INVOICES: OK');
    } catch (e: any) {
      const fail: BulkItemErr = {
        invoiceId,
        error: e?.message ?? String(e),
        status: e?.status,
      };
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
    results: successes, // ← cada item: { invoiceId, invoiceNo, objkey, finishStatus }
    failures,           // ← incluye “id no encontrado” y errores de IFS/flujo
  });
}