// src/controllers/invoices.controller.ts
import type { Request, Response } from 'express';
import { z } from 'zod';
import { processInvoiceNoPO } from '../usecases/processInvoiceNoPO.js';
import { submitInvoiceNoPO } from '../usecases/submitInvoiceNoPO.js';
import { logger } from '../utils/logger.js';
import { submitInvoiceWithLineNoPO } from '../usecases/submitInvoiceWithLineNoPO.js';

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

    // ❌ No pasar undefined; ✅ omitir la prop si no hay valor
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

    // ❌ No pasar undefined; ✅ omitir la prop si no hay valor
    const input = {
      invoiceId: id,
      ...(company ? { companyOverride: company } : {}),
      ...(typeof ivaPct === 'number' ? { ivaPctOverride: ivaPct } : {}),
      ...(typeof montoEsNeto === 'boolean' ? { montoEsNetoOverride: montoEsNeto } : {}),
    };

    const result = await submitInvoiceNoPO(input as any);

    // devolvemos 201 con el Objkey y statuses
    return res
      .status(201)
      .json({ objkey: result.objkey, postStatus: result.postStatus, patchStatus: result.patchStatus });
  } catch (err: any) {
    logger.error({ err }, 'Error in POST /invoices/:id/ifs/submit');
    return res.status(400).json({
      error: 'BAD_REQUEST',
      message: err?.message ?? 'Submit failed',
    });
  }
}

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

    return res.status(201).json(result);
  } catch (err: any) {
    logger.error({ err }, 'Error in POST /invoices/:id/ifs/submit-with-line');
    return res.status(400).json({
      error: 'BAD_REQUEST',
      message: err?.message ?? 'Submit with line failed',
    });
  }
}