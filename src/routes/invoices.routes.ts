import { Router } from 'express';
import { getInvoiceMappedForIFS, submitInvoiceToIFS, submitInvoiceToIFSWithLine } from '../controllers/invoices.controller.js';

export const invoicesRouter = Router();

/**
 * GET /invoices/:id/ifs
 * Query opcional:
 *  - company=...
 *  - ivaPct=0..100
 *  - montoEsNeto=true|false
 */
invoicesRouter.get('/:id/ifs', getInvoiceMappedForIFS);

invoicesRouter.post('/:id/ifs/submit', submitInvoiceToIFS);
invoicesRouter.post('/:id/ifs/submit-with-line', submitInvoiceToIFSWithLine);