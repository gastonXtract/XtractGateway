import { Router } from 'express';
import { bulkSubmitFromInvoicesHandler, getInvoiceMappedForIFS, submitInvoiceToIFS, submitInvoiceToIFSWithLine, submitInvoiceToIFSWithLineAndPosting, submitInvoiceToIFSWithLineAndTaxes, submitInvoiceToIFSWithPerceptionsAndPdf, submitInvoiceToIFSWithPerceptionsLineAndPosting } from '../controllers/invoices.controller.js';
import { bulkSubmitWithPerceptionsAndPdf } from '../controllers/invoicesBulkPerceptionsPdf.controller.js';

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

invoicesRouter.post(
  "/:id/ifs/submit-with-perceptions",
   submitInvoiceToIFSWithPerceptionsLineAndPosting
);

invoicesRouter.post(
  "/:id/ifs/submit-with-perceptions-and-pdf",
  submitInvoiceToIFSWithPerceptionsAndPdf
);

invoicesRouter.post(
  '/ifs/bulk-submit-with-perceptions-and-pdf',
  bulkSubmitWithPerceptionsAndPdf
);

//invoicesRouter.post('/:id/ifs/submit-with-perceptions-pdf-and-post', submitWithPerceptionsPdfAndPost);