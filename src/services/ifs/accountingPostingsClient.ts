import { ifsHttp } from '../../config/http.js';
import { logger } from '../../utils/logger.js';

type PostingBody = Record<string, any>;

type SendPostingParams = {
  objkey: string;
  postingJson: PostingBody;       // línea base (única)
  extraLines?: PostingBody[];     // NO usar para este flujo (vacío)
};

// Boundary FIJO solicitado
const FIXED_BOUNDARY = '84fbdd18-d876-4693-ad12-05110eba1544';

/**
 * Construye una parte application/http con Content-Id y request HTTP embebido.
 * Respeta los CRLF (\r\n) requeridos por OData Batch.
 */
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

/** Heurística simple para validar que el batch fue OK. */
function evaluateBatchOk(respBody: unknown): { ok: boolean; details: string } {
  try {
    const s = typeof respBody === 'string' ? respBody : JSON.stringify(respBody ?? '');
    // Debe haber una creación (201 Created) del PostingsArray (al menos una)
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

export async function sendAccountingPostingsMultipart(params: SendPostingParams) {
  const { objkey, postingJson, extraLines = [] } = params;

  // Part 1: SaveCheckOk { Init: true }
  let contentId = 1;
  const part1 = buildHttpPart(
    contentId++,
    `POST SaveCheckOk HTTP/1.1`,
    {
      Accept: 'application/json;odata.metadata=full;',
      'Content-Type': 'application/json;IEEE754Compatible=true',
    },
    { Init: true }
  );

  // Part 2..N: Postings array (base + extras)
  // ⚠️ Para este flujo, 'extraLines' debe venir vacío → solo 1 línea
  const allLines: PostingBody[] = [postingJson, ...extraLines];

  const postingParts = allLines.map((line) =>
    buildHttpPart(
      contentId++,
      `POST ManSuppInvoiceVirtualSet(Objkey='${objkey}')/ManSuppInvoicePostingsArray HTTP/1.1`,
      {
        Accept: 'application/json;odata.metadata=full;',
        'Content-Type': 'application/json;IEEE754Compatible=true',
        'X-IFS-Accept-Warnings': 'false',
      },
      line
    )
  );

  // Última Part: SaveCheckOk { Init: false }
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

  // Cuerpo final multipart (sin changeset)
  const body = [part1, ...postingParts, partEnd, closing, ''].join('\r\n');

  const url = `/ManualSupplierInvoiceAssistantHandling.svc/$batch`;
  const headers = {
    Accept: 'application/json;odata.metadata=full;',
    'Content-Type': `multipart/mixed;boundary=${FIXED_BOUNDARY}`,
  };

  // Logs detallados del request
  logger.info(
    {
      url,
      headers,
      objkey,
      baseLine: postingJson,
      extraCount: extraLines.length,
      fixedBoundary: FIXED_BOUNDARY,
      bodyLength: body.length,
    },
    'IFS $batch postings - REQUEST'
  );

  // Dump crudo (útil para comparar 1:1 con Postman)
  console.log('====== IFS BATCH RAW REQUEST BEGIN ======');
  console.log(`POST ${url}`);
  console.log(`Headers:`, headers);
  console.log('---- BODY BEGIN ----');
  console.log(body);
  console.log('---- BODY END ----');
  console.log('====== IFS BATCH RAW REQUEST END ======');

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
      `IFS $batch postings failed: status=${status}, body=${JSON.stringify(data)}`
    ) as any;
    detailed.status = status;
    detailed.data = data;
    detailed.sentBody = body;
    throw detailed;
  }
}
