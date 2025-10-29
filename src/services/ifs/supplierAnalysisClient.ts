// src/services/ifs/supplierAnalysisClient.ts
import { ifsHttp } from '../../config/http.js';
import type { IfsInvoiceRecipient } from '../../domain/ifs.type.js';

/** Escapa comillas simples para filtros OData: ' -> '' */
const esc = (v: unknown) => String(v ?? '').trim().replace(/'/g, "''");

export async function getInvoiceRecipient(params: {
  company: string;          // compañía IFS (ej: 'LNM')
  supplierIdentity: string; // Identity IFS (ej: '1640'), NO CUIT
}): Promise<IfsInvoiceRecipient | null> {
  const company = esc(params.company);
  const identity = esc(params.supplierIdentity);

  // PartyType como string 'SUPPLIER', filtramos por Company + Identity
  // Limitamos campos con $select para eficiencia
  const url =
    `/SupplierAnalysis.svc/Reference_IdentityInvoiceInfo` +
    `?$select=InvoiceRecipient,PayTermId` +
    `&$filter=Company eq '${company}' and cast(PartyType,Edm.String) eq 'SUPPLIER' and Identity eq '${identity}'` +
    `&$top=1`;

  const { data } = await ifsHttp.get(url);

  // Soportar distintos shapes de proyecciones OData
  const row =
    Array.isArray(data?.value) ? data.value[0] :
    (data?.value ?? data?.d?.results?.[0] ?? data?.d ?? null);

  if (!row) return null;

  const InvoiceRecipient = String(row.InvoiceRecipient ?? '').trim();
  const PayTermId = String(row.PayTermId ?? '').trim();

  return {
    InvoiceRecipient,
    PayTermId,
  };
}
