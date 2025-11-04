// src/services/ifs/perceptionsClient.ts
import { ifsHttp } from '../../config/http.js';

function extractObjkeyLoose(data: any): string | null {
  if (!data) return null;
  const direct = data.Objkey ?? data.ObjKey ?? data.objkey ?? data.objKey;
  if (typeof direct === 'string' && direct) return direct;
  const v = data.value ?? data.d ?? null;
  if (!v) return null;
  if (Array.isArray(v) && v[0]) {
    const k = v[0].Objkey ?? v[0].ObjKey ?? v[0].objkey ?? v[0].objKey;
    return k ? String(k) : null;
  }
  const inner = v.Objkey ?? v.ObjKey ?? v.objkey ?? v.objKey;
  return inner ? String(inner) : null;
}

// Crea SourceLine a partir del Objkey de la LÍNEA (ManSuppInvoiceItems)
export async function createSourceLineFromLineObj(lineObjkey: string): Promise<{ sourceLineObjkey: string; status: number }> {
  const url = `/ManualSupplierInvoiceAssistantHandling.svc/SourceLines`;
  const body = {
    CalcBase: 'NET_BASE',
    PackageName: 'MAN_SUPP_INVOICE_API',
    SourceObjkey: lineObjkey,
  };
  const resp = await ifsHttp.post(url, body, {
    headers: { 'Content-Type': 'application/json' },
    validateStatus: () => true,
  });
  if (resp.status < 200 || resp.status >= 300) {
    throw Object.assign(new Error(`IFS POST SourceLines failed: ${resp.status}`), { status: resp.status, data: resp.data });
  }
  const sourceLineObjkey = extractObjkeyLoose(resp.data);
  if (!sourceLineObjkey) {
    throw Object.assign(new Error('IFS POST SourceLines did not return Objkey'), { status: resp.status, data: resp.data });
  }
  return { sourceLineObjkey, status: resp.status };
}

// Crea un TaxItem dentro de la SourceLine
export async function createTaxItem(sourceLineObjkey: string, taxPayload: Record<string, any>): Promise<{ status: number }> {
  const encoded = encodeURIComponent(sourceLineObjkey);
  const url = `/ManualSupplierInvoiceAssistantHandling.svc/SourceLines(Objkey='${encoded}')/TaxItems`;
  const resp = await ifsHttp.post(url, taxPayload, {
    headers: { 'Content-Type': 'application/json' },
    validateStatus: () => true,
  });
  if (resp.status < 200 || resp.status >= 300) {
    throw Object.assign(new Error(`IFS POST TaxItems failed: ${resp.status}`), { status: resp.status, data: resp.data });
  }
  return { status: resp.status };
}

// Acción para persistir impuestos en tabla
export async function saveToSrcTaxItemTable(sourceLineObjkey: string): Promise<{ status: number }> {
  const encoded = encodeURIComponent(sourceLineObjkey);
  const url = `/ManualSupplierInvoiceAssistantHandling.svc/SourceLines(Objkey='${encoded}')/IfsApp.ManualSupplierInvoiceAssistantHandling.SourceLineVirtual.SaveToSrcTaxItemTable`;
  const resp = await ifsHttp.post(url, {}, {
    headers: { 'Content-Type': 'application/json' },
    validateStatus: () => true,
  });
  if (resp.status < 200 || resp.status >= 300) {
    throw Object.assign(new Error(`IFS SaveToSrcTaxItemTable failed: ${resp.status}`), { status: resp.status, data: resp.data });
  }
  return { status: resp.status };
}

//aa
