// src/services/ifs/supplierAnalysisClient.ts
import { ifsHttp } from '../../config/http.js';
import type { IfsInvoiceRecipient } from '../../domain/ifs.type.js';

export async function getInvoiceRecipient(params: {
  company: string;
  supplierIdentity: string; // <-- Identity IFS (p.ej. "1640"), NO CUIT
}): Promise<IfsInvoiceRecipient | null> {
  const url =
    `/SupplierAnalysis.svc/Reference_IdentityInvoiceInfo` +
    `?$filter=Company eq '${params.company}' and cast(PartyType,Edm.String) eq 'SUPPLIER' and Identity eq '${params.supplierIdentity}'`;

  const { data } = await ifsHttp.get(url);

  const row =
    Array.isArray(data?.value) ? data.value[0]
    : data?.value ?? data?.d?.results?.[0] ?? data?.d ?? null;

  if (!row) return null;

  // Los nombres vienen igual que IFS:
  return {
    InvoiceRecipient: row.InvoiceRecipient ?? '',
    PayTermId: row.PayTermId ?? '',
  };
}
