// src/usecases/bulkSubmitProvidedFromFile.ts
import { promises as fs } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { logger } from '../utils/logger.js';
import { submitWithLineAndPostingById } from './submitWithLineAndPostingById.js'; // ✅ CORREGIDO
import type { XtractInvoice } from '../domain/xtract.types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

type RunOk = {
  invoiceId: number;
  invoiceNo: string;
  objkey: string;
  finishStatus?: number;
};

type RunErr = {
  // con exactOptionalPropertyTypes, mantené opcionales SIN asignar undefined explícito
  invoiceId?: number;
  error: string;
  status?: number;
  ifsData?: any;
};

export async function bulkSubmitProvidedFromFile(params?: { filePath?: string }) {
  const defaultFile = 'facturasSinOcP1.json';
  const filePath = params?.filePath ?? path.resolve(__dirname, '..', '..', defaultFile);

  // 1) leer archivo
  const raw = await fs.readFile(filePath, 'utf8');
  let list: XtractInvoice[] = [];
  try {
    list = JSON.parse(raw);
    if (!Array.isArray(list)) throw new Error('JSON raíz no es un array');
  } catch (e: any) {
    throw new Error(`No se pudo parsear ${filePath}: ${e?.message ?? e}`);
  }

  logger.info({ filePath, count: list.length }, 'BULK PROVIDED: archivo cargado');

  const successes: RunOk[] = [];
  const failures: RunErr[] = [];

  // 2) procesar secuencialmente
  for (let i = 0; i < list.length; i++) {
    const inv = list[i] as XtractInvoice;
    const invoiceId = Number(inv?.id ?? NaN);

    try {
      if (!Number.isFinite(invoiceId)) {
        throw new Error(`Factura en índice ${i} no contiene id válido`);
      }

      // ✅ ahora llamamos por ID al flujo confiable
      const r = await submitWithLineAndPostingById(invoiceId);

      successes.push({
        invoiceId,
        invoiceNo: r.invoiceNo,  // usamos el que devuelve el usecase
        objkey: r.objkey,
        finishStatus: r.finishStatus,
      });

      logger.info({ i: i + 1, invoiceId, invoiceNo: r.invoiceNo, objkey: r.objkey }, 'BULK PROVIDED: OK');
    } catch (e: any) {
      const err: RunErr = {
        error: e?.message ?? String(e),
        status: e?.status,
        ifsData: e?.data,
      };
      if (Number.isFinite(invoiceId)) {
        err.invoiceId = invoiceId as number;
      }
      failures.push(err);
      logger.error({ ...err, stack: e?.stack }, 'BULK PROVIDED: ERROR (continuo)');
    }
  }

  const result = {
    ranAt: new Date().toISOString(),
    file: filePath,
    counts: { total: list.length, success: successes.length, failed: failures.length },
    successes,
    failures,
  };

  logger.info(result.counts, 'BULK PROVIDED: finalizado');
  return result;
}
