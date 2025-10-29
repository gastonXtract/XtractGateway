// src/mapping/identities.ts
const TAXID_TO_IDENTITY: Record<string, string> = {
  '30678867752': '1640',
  '30549860865': '465',
  '30657864117': '787',
  '30657863676': '1160',
  '27110225127': '975',
};

export function resolveSupplierIdentity(inv: {
  provider_tax_id?: string;
  supplier_id?: string;
}): string {
  const taxId = inv.provider_tax_id ?? '';
  if (taxId && TAXID_TO_IDENTITY[taxId]) {
    return TAXID_TO_IDENTITY[taxId];
  }

  const sid = inv.supplier_id ?? '';
  if (sid && /^\d{1,10}$/.test(sid)) {
    return sid; // ya es string no-undefined
  }

  return '';
}
