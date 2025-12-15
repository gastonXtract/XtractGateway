// src/services/ifs/accountingPostingsClient.ts
import { ifsHttp } from '../../config/http.js';
import { logger } from '../../utils/logger.js';

type PostingBody = Record<string, any>;

type SendPostingParams = {
  objkey: string;
  postingJson: PostingBody;
  extraLines?: PostingBody[];

  /**
   * Modo de envío:
   * - 'VIRTUAL' (default): ManualSupplierInvoiceAssistantHandling.svc
   * - 'FINAL':   ManualSupplierInvoiceHandling.svc
   */
  mode?: 'VIRTUAL' | 'FINAL';

  /** Requeridos si mode === 'FINAL' */
  company?: string;
  invoiceId?: number;

  /**
   * Si se pasa un motivo de cancelación, NO se enviará el batch a IFS.
   * Se loguea explícitamente y se devuelve { ok: false, cancelled: true }.
   */
  cancelReason?: string;
};

// Boundary fijo solicitado
const FIXED_BOUNDARY = '84fbdd18-d876-4693-ad12-05110eba1544';

// ----------------------------------------------------------------------------
// Construcción de partes HTTP dentro del multipart OData Batch
// ----------------------------------------------------------------------------
function buildHttpPart(
  contentId: number,
  requestLine: string,
  requestHeaders: Record<string, string>,
  bodyObj?: any
) {
  const headersLines = Object.entries(requestHeaders)
    .map(([k, v]) => `${k}: ${v}`)
    .join('\r\n');

  const body = bodyObj !== undefined ? JSON.stringify(bodyObj) : '';

  return [
    `--${FIXED_BOUNDARY}`,
    `Content-Type: application/http`,
    `Content-Transfer-Encoding: binary`,
    `Content-Id: ${contentId}`,
    ``,
    requestLine,
    headersLines,
    ``,
    body,
  ].join('\r\n');
}

// ----------------------------------------------------------------------------
/** Heurística para evaluar batch OK */
function evaluateBatchOk(respBody: unknown): { ok: boolean; details: string } {
  try {
    const s = typeof respBody === 'string' ? respBody : JSON.stringify(respBody ?? '');
    const createdMatches = s.match(/HTTP\/1\.1\s+201\s+Created/gi) || [];
    const noContents = (s.match(/HTTP\/1\.1\s+204\s+No\s+Content/gi) || []).length;

    if (createdMatches.length >= 1) {
      return { ok: true, details: `created=${createdMatches.length}, noContent=${noContents}` };
    }
    return { ok: false, details: `created=0, noContent=${noContents}` };
  } catch {
    return { ok: false, details: 'parse-error' };
  }
}

// ----------------------------------------------------------------------------
// ENVÍO PRINCIPAL
// ----------------------------------------------------------------------------
export async function sendAccountingPostingsMultipart(params: SendPostingParams) {
  const {
    objkey,
    postingJson,
    extraLines = [],
    mode = 'VIRTUAL',
    company,
    invoiceId,
    cancelReason,
  } = params;

  const useFinal = mode === 'FINAL';

  // ------------------------------------------------------------
  // CANCELACIÓN PREVIA AL ENVÍO
  // ------------------------------------------------------------
  if (cancelReason) {
    logger.warn(
      {
        objkey,
        reason: cancelReason,
        cancelled: true,
        postingJson,
        extraCount: extraLines.length,
      },
      'IFS postings CANCELLED before sending batch'
    );

    return {
      ok: false,
      cancelled: true,
      reason: cancelReason,
      message: `El batch no se envió a IFS porque el flujo fue cancelado: ${cancelReason}`,
    };
  }

  // Validación para modo FINAL
  if (useFinal && (!company || invoiceId === undefined || invoiceId === null)) {
    throw new Error(
      'sendAccountingPostingsMultipart (mode=FINAL) requiere company e invoiceId definidos'
    );
  }

  // ------------------------------------------------------------
  // CONSTRUCCIÓN DEL MULTIPART
  // ------------------------------------------------------------
  let contentId = 1;

  // Part 1: SaveCheckOk Init: true
  const part1 = buildHttpPart(
    contentId++,
    `POST SaveCheckOk HTTP/1.1`,
    {
      Accept: 'application/json;odata.metadata=full;',
      'Content-Type': 'application/json;IEEE754Compatible=true',
    },
    { Init: true }
  );

  // Línea base + extras
  const allLines: PostingBody[] = [postingJson, ...extraLines];

  const postingParts = allLines.map((line) => {
    const requestLine = useFinal
      ? `POST ManSuppInvoiceSet(Company='${encodeURIComponent(
          company!
        )}',InvoiceId=${invoiceId})/ManSuppInvoicePostingsArray HTTP/1.1`
      : `POST ManSuppInvoiceVirtualSet(Objkey='${objkey}')/ManSuppInvoicePostingsArray HTTP/1.1`;

    return buildHttpPart(
      contentId++,
      requestLine,
      {
        Accept: 'application/json;odata.metadata=full;',
        'Content-Type': 'application/json;IEEE754Compatible=true',
        'X-IFS-Accept-Warnings': 'false',
      },
      line
    );
  });

  // Último SaveCheckOk { Init: false }
  const partEnd = buildHttpPart(
    contentId++,
    `POST SaveCheckOk HTTP/1.1`,
    {
      Accept: 'application/json;odata.metadata=full;',
      'Content-Type': 'application/json;IEEE754Compatible=true',
    },
    { Init: false }
  );

  const closing = `--${FIXED_BOUNDARY}--`;

  const body = [part1, ...postingParts, partEnd, closing, ''].join('\r\n');

  const url = useFinal
    ? `/ManualSupplierInvoiceHandling.svc/$batch`
    : `/ManualSupplierInvoiceAssistantHandling.svc/$batch`;

  const headers = {
    Accept: 'application/json;odata.metadata=full;',
    'Content-Type': `multipart/mixed;boundary=${FIXED_BOUNDARY}`,
  };

  // Logs del request
  logger.info(
    {
      url,
      headers,
      objkey,
      baseLine: postingJson,
      extraCount: extraLines.length,
      fixedBoundary: FIXED_BOUNDARY,
      bodyLength: body.length,
      mode,
      companyForFinal: company,
      invoiceIdForFinal: invoiceId,
    },
    'IFS $batch postings - REQUEST'
  );

  console.log('====== IFS BATCH RAW REQUEST BEGIN ======');
  console.log(`POST ${url}`);
  console.log('Headers:', headers);
  console.log('---- BODY BEGIN ----');
  console.log(body);
  console.log('---- BODY END ----');
  console.log('====== IFS BATCH RAW REQUEST END ======');

  // ------------------------------------------------------------
  // REAL ENVÍO A IFS
  // ------------------------------------------------------------
  try {
    const resp = await ifsHttp.post(url, body, { headers });

    logger.info(
      {
        status: resp.status,
        data: resp.data,
        objkey,
      },
      'IFS $batch postings - RESPONSE OK'
    );

    const evalResult = evaluateBatchOk(resp.data);
    return { status: resp.status, data: resp.data, ok: evalResult.ok, okDetails: evalResult.details };
  } catch (err: any) {
    const status = err?.response?.status;
    const data = err?.response?.data;

    logger.error(
      {
        status,
        data,
        message: err?.message,
        objkey,
        sentHeaders: headers,
        sentBodyPreview: body.slice(0, 2000),
      },
      'IFS $batch postings - RESPONSE ERROR'
    );

    const detailed = new Error(
      `IFS $batch postings failed: status=${status}, body=${JSON.stringify(
        data
      )} — Si el flujo fue cancelado antes del envío, esto es una CANCELACIÓN y no un error de IFS.`
    ) as any;

    detailed.status = status;
    detailed.data = data;
    detailed.sentBody = body;

    throw detailed;
  }
}
