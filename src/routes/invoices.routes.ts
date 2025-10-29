import { Router } from 'express';
import { bulkSubmitFromInvoicesHandler, getInvoiceMappedForIFS, submitInvoiceToIFS, submitInvoiceToIFSWithLine, submitInvoiceToIFSWithLineAndPosting, submitInvoiceToIFSWithLineAndTaxes } from '../controllers/invoices.controller.js';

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
invoicesRouter.post('/:id/ifs/submit-with-line-and-taxes', submitInvoiceToIFSWithLineAndTaxes);
invoicesRouter.post('/:id/ifs/submit-with-line-and-posting', submitInvoiceToIFSWithLineAndPosting);

invoicesRouter.post(
  '/ifs/bulk-submit-provided-from-file',
  bulkSubmitFromInvoicesHandler
);