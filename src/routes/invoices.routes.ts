import { Router } from 'express';
import { bulkSubmitFromInvoicesHandler, getInvoiceMappedForIFS, submitInvoiceToIFS, submitInvoiceToIFSWithLine, submitInvoiceToIFSWithLineAndPosting, submitInvoiceToIFSWithLineAndTaxes, submitInvoiceToIFSWithPerceptionsAndPdf, submitInvoiceToIFSWithPerceptionsLineAndPosting } from '../controllers/invoices.controller.js';
import { submitInvoiceToIFSWithPerceptionsPdf_AndContab} from '../controllers/invoicesBulkPerceptionsPdf.controller.js';
import { batchSubmitWithPerceptionsPdfAndContab } from '../controllers/batchSubmit.controller.js';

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
  '/:id/ifs/submit-with-perceptions-and-pdf-and-contab',
  submitInvoiceToIFSWithPerceptionsPdf_AndContab
);

invoicesRouter.post(
  "/ifs/contabilize-invoice",
  batchSubmitWithPerceptionsPdfAndContab
);
