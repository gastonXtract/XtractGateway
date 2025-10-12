// src/services/ifs/manualSupplierInvoiceAssistantClient.ts
import { ifsHttp } from '../../config/http.js';
import type { IfsMappedInvoice, IfsInvoiceLine } from '../../domain/ifs.type.js';

function extractObjkey(data: any): string | null {
  if (!data) return null;
  if (typeof data.Objkey === 'string') return data.Objkey;

  if (data?.value) {
    if (Array.isArray(data.value) && data.value[0]?.Objkey) return String(data.value[0].Objkey);
    if (data.value.Objkey) return String(data.value.Objkey);
  }
  if (data?.d) {
    if (data.d.Objkey) return String(data.d.Objkey);
    if (Array.isArray(data.d.results) && data.d.results[0]?.Objkey) return String(data.d.results[0].Objkey);
  }
  return null;
}

export async function createVirtualInvoice(body: IfsMappedInvoice): Promise<{ objkey: string; status: number }> {
  const url = `/ManualSupplierInvoiceAssistantHandling.svc/ManSuppInvoiceVirtualSet`;
  const resp = await ifsHttp.post(url, body, {
    headers: { 'Content-Type': 'application/json' },
    validateStatus: () => true,
  });
  if (resp.status !== 201) {
    throw Object.assign(new Error(`IFS POST failed: ${resp.status}`), { status: resp.status, data: resp.data });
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
  const resp = await ifsHttp.patch(url, body, {
    headers: { 'Content-Type': 'application/json', 'If-Match': '*' },
    validateStatus: () => true,
  });
  if (resp.status < 200 || resp.status >= 300) {
    throw Object.assign(new Error(`IFS PATCH failed: ${resp.status}`), { status: resp.status, data: resp.data });
  }
  return { status: resp.status };
}

// 🔹 NUEVO: crear ítem (línea)
export async function createVirtualInvoiceItem(objkey: string, line: IfsInvoiceLine): Promise<{ status: number }> {
  const encoded = encodeURIComponent(objkey);
  const url = `/ManualSupplierInvoiceAssistantHandling.svc/ManSuppInvoiceVirtualSet(Objkey='${encoded}')/ManSuppInvoiceItems`;
  const resp = await ifsHttp.post(url, line, {
    headers: { 'Content-Type': 'application/json' },
    validateStatus: () => true,
  });
  if (resp.status < 200 || resp.status >= 300) {
    throw Object.assign(new Error(`IFS POST line failed: ${resp.status}`), { status: resp.status, data: resp.data });
  }
  return { status: resp.status };
}

// 🔹 NUEVO: finalizar factura
export async function finishInvoice(body: { Objkey: string; Identity: string; UpdateHeader: boolean; IsZeroInv: boolean }): Promise<{ status: number }> {
  const url = `/ManualSupplierInvoiceAssistantHandling.svc/FinishInvoice`;
  const resp = await ifsHttp.post(url, body, {
    headers: { 'Content-Type': 'application/json' },
    validateStatus: () => true,
  });
  if (resp.status < 200 || resp.status >= 300) {
    throw Object.assign(new Error(`IFS FinishInvoice failed: ${resp.status}`), { status: resp.status, data: resp.data });
  }
  return { status: resp.status };
}
