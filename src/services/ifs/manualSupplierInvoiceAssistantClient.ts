import { ifsHttp } from '../../config/http.js';
import type { IfsMappedInvoice, IfsInvoiceLine } from '../../domain/ifs.type.js';
import { logger } from '../../utils/logger.js';

function extractObjkey(data: any): string | null {
  if (!data) return null;
  const direct = data.Objkey ?? data.ObjKey ?? data.objkey ?? data.objKey;
  if (typeof direct === 'string' && direct) return direct;

  if (data?.value) {
    if (Array.isArray(data.value) && data.value[0]) {
      const k = data.value[0].Objkey ?? data.value[0].ObjKey;
      if (k) return String(k);
    }
    if (data.value.Objkey ?? data.value.ObjKey) {
      return String(data.value.Objkey ?? data.value.ObjKey);
    }
  }
  if (data?.d) {
    if (data.d.Objkey ?? data.d.ObjKey) return String(data.d.Objkey ?? data.d.ObjKey);
    if (Array.isArray(data.d.results) && data.d.results[0]) {
      const k = data.d.results[0].Objkey ?? data.d.results[0].ObjKey;
      if (k) return String(k);
    }
  }
  return null;
}

function headerPreview(h: IfsMappedInvoice) {
  return {
    Company: (h as any).Company,
    Identity: (h as any).Identity,
    InvoiceNo: (h as any).InvoiceNo,
    SeriesId: (h as any).SeriesId,
    InvoiceRecipient: (h as any).InvoiceRecipient,
    PayTermId: (h as any).PayTermId,
    InvActualNetCurrAmt: (h as any).InvActualNetCurrAmt,
    InvVatCurrAmt: (h as any).InvVatCurrAmt,
    Currency: (h as any).Currency,
  };
}

export async function createVirtualInvoice(body: IfsMappedInvoice): Promise<{ objkey: string; status: number }> {
  const url = `/ManualSupplierInvoiceAssistantHandling.svc/ManSuppInvoiceVirtualSet`;
  const headers = { 'Content-Type': 'application/json' };

  // Eliminar PayTermId vacío si viniera
  const bodyToSend: any = { ...body };
  if ('PayTermId' in bodyToSend && String(bodyToSend.PayTermId ?? '').trim() === '') {
    delete bodyToSend.PayTermId;
  }

  logger.info({ url, headers, headerPreview: headerPreview(bodyToSend) }, 'IFS POST header - REQUEST');
  console.log('====== IFS POST HEADER REQUEST BEGIN ======');
  console.log('POST', url);
  console.log('Headers:', headers);
  console.log('Preview:', JSON.stringify(headerPreview(bodyToSend), null, 2));
  console.log('Body:', JSON.stringify(bodyToSend, null, 2));
  console.log('====== IFS POST HEADER REQUEST END ======');

  const resp = await ifsHttp.post(url, bodyToSend, { headers, validateStatus: () => true });

  if (resp.status !== 201) {
    console.error('====== IFS POST HEADER ERROR RESPONSE ======');
    console.error('Status:', resp.status);
    try {
      console.error('Data:', JSON.stringify(resp.data, null, 2));
    } catch {
      console.error('Data:', resp.data);
    }
    console.error('===========================================');
    throw Object.assign(new Error(`IFS POST failed: ${resp.status}`), { status: resp.status, data: resp.data, requestBody: bodyToSend });
  }

  const objkey = extractObjkey(resp.data);
  if (!objkey) {
    throw Object.assign(new Error('IFS POST did not return Objkey'), { status: resp.status, data: resp.data });
  }
  return { objkey, status: resp.status };
}

export async function updateVirtualInvoice(objkey: string, body: IfsMappedInvoice): Promise<{ status: number }> {
  const encoded = encodeURIComponent(objkey);
  const url = `/ManualSupplierInvoiceAssistantHandling.svc/ManSuppInvoiceVirtualSet(Objkey='${encoded}')`;
  const headers = { 'Content-Type': 'application/json', 'If-Match': '*' };

  const bodyToSend: any = { ...body };
  if ('PayTermId' in bodyToSend && String(bodyToSend.PayTermId ?? '').trim() === '') {
    delete bodyToSend.PayTermId;
  }

  logger.info({ url, headers, objkey, headerPreview: headerPreview(bodyToSend) }, 'IFS PATCH header - REQUEST');
  console.log('====== IFS PATCH HEADER REQUEST BEGIN ======');
  console.log('PATCH', url);
  console.log('Headers:', headers);
  console.log('Objkey:', objkey);
  console.log('Preview:', JSON.stringify(headerPreview(bodyToSend), null, 2));
  console.log('Body:', JSON.stringify(bodyToSend, null, 2));
  console.log('====== IFS PATCH HEADER REQUEST END ======');

  const resp = await ifsHttp.patch(url, bodyToSend, { headers, validateStatus: () => true });

  if (resp.status < 200 || resp.status >= 300) {
    console.error('====== IFS PATCH HEADER ERROR RESPONSE ======');
    console.error('Status:', resp.status);
    try {
      console.error('Data:', JSON.stringify(resp.data, null, 2));
    } catch {
      console.error('Data:', resp.data);
    }
    console.error('============================================');
    throw Object.assign(new Error(`IFS PATCH failed: ${resp.status}`), { status: resp.status, data: resp.data });
  }
  return { status: resp.status };
}

export async function createVirtualInvoiceItem(
  objkey: string,
  line: IfsInvoiceLine
): Promise<{ status: number; lineObjkey?: string }> {
  const encoded = encodeURIComponent(objkey);
  const url = `/ManualSupplierInvoiceAssistantHandling.svc/ManSuppInvoiceVirtualSet(Objkey='${encoded}')/ManSuppInvoiceItems`;

  const resp = await ifsHttp.post(url, line, {
    headers: { 'Content-Type': 'application/json' },
    validateStatus: () => true,
  });
  if (resp.status < 200 || resp.status >= 300) {
    throw Object.assign(new Error(`IFS POST line failed: ${resp.status}`), { status: resp.status, data: resp.data });
  }
  const k = extractObjkey(resp.data);
  return { status: resp.status, ...(k ? { lineObjkey: k } : {}) };
}

export async function finishInvoice(body: {
  Objkey: string;
  Identity: string;
  UpdateHeader: boolean;
  IsZeroInv: boolean;
}): Promise<{ status: number; data: any }> {
  const url = `/ManualSupplierInvoiceAssistantHandling.svc/FinishInvoice`;
  const headers = {
    Accept: 'application/json;odata.metadata=full;IEEE754Compatible=true',
    'Content-Type': 'application/json;IEEE754Compatible=true',
  };
  logger.info({ url, headers, body }, 'IFS FinishInvoice - REQUEST');
  console.log('====== IFS FinishInvoice REQUEST BEGIN ======');
  console.log('POST', url);
  console.log('Headers:', headers);
  console.log('Body:', JSON.stringify(body, null, 2));
  console.log('====== IFS FinishInvoice REQUEST END ======');

  try {
    const resp = await ifsHttp.post(url, body, { headers });
    logger.info({ status: resp.status, data: resp.data, objkey: body.Objkey }, 'IFS FinishInvoice - RESPONSE OK');
    return { status: resp.status, data: resp.data };
  } catch (err: any) {
    const status = err?.response?.status;
    const data = err?.response?.data;
    logger.error(
      { status, data, message: err?.message, stack: err?.stack, objkey: body.Objkey, sentHeaders: headers, sentBody: body },
      'IFS FinishInvoice - RESPONSE ERROR'
    );
    const wrapped = new Error(`IFS FinishInvoice failed: ${status ?? ''}`.trim()) as any;
    wrapped.status = status;
    wrapped.data = data;
    wrapped.sentBody = body;
    throw wrapped;
  }
}
