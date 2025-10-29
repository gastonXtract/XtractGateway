import { ifsHttp } from '../../config/http.js';
import { logger } from '../../utils/logger.js';

type SendPostingParams = {
  objkey: string;
  postingJson: Record<string, any>;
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
    // Debe haber una creación (201 Created) del PostingsArray
    const hasCreated = /HTTP\/1\.1\s+201\s+Created/i.test(s);
    // Suele haber uno o dos 204 por SaveCheckOk (no estrictamente obligatorio, pero suma)
    const noContents = (s.match(/HTTP\/1\.1\s+204\s+No\s+Content/gi) || []).length;

    if (hasCreated) {
      return { ok: true, details: `created=1, noContent=${noContents}` };
    }
    return { ok: false, details: `created=0, noContent=${noContents}` };
  } catch {
    return { ok: false, details: 'parse-error' };
  }
}

export async function sendAccountingPostingsMultipart(params: SendPostingParams) {
  const { objkey, postingJson } = params;

  // Part 1: SaveCheckOk { Init: true }
  const part1 = buildHttpPart(
    1,
    `POST SaveCheckOk HTTP/1.1`,
    {
      // Alineado a tu Postman:
      // Accept EXACTO: "application/json;odata.metadata=full;"
      Accept: 'application/json;odata.metadata=full;',
      'Content-Type': 'application/json;IEEE754Compatible=true',
    },
    { Init: true }
  );

  // Part 2: Postings array
  const part2 = buildHttpPart(
    2,
    `POST ManSuppInvoiceVirtualSet(Objkey='${objkey}')/ManSuppInvoicePostingsArray HTTP/1.1`,
    {
      Accept: 'application/json;odata.metadata=full;',
      'Content-Type': 'application/json;IEEE754Compatible=true',
      'X-IFS-Accept-Warnings': 'false',
    },
    postingJson
  );

  // Part 3: SaveCheckOk { Init: false }
  const part3 = buildHttpPart(
    3,
    `POST SaveCheckOk HTTP/1.1`,
    {
      Accept: 'application/json;odata.metadata=full;',
      'Content-Type': 'application/json;IEEE754Compatible=true',
    },
    { Init: false }
  );

  const closing = `--${FIXED_BOUNDARY}--`;

  // Cuerpo final multipart (sin changeset)
  const body = [part1, part2, part3, closing, ''].join('\r\n');

  const url = `/ManualSupplierInvoiceAssistantHandling.svc/$batch`;
  const headers = {
    // Igual que en Postman:
    Accept: 'application/json;odata.metadata=full;',
    'Content-Type': `multipart/mixed;boundary=${FIXED_BOUNDARY}`,
  };

  // Logs detallados del request
  logger.info(
    {
      url,
      headers,
      objkey,
      postingJson,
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
