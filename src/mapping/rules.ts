// src/mapping/rules.ts
import { env } from '../config/env.js';
import { resolveSupplierIdentity } from './identities.js';

/**
 * Company debe venir de Xtract: imputations.auxiliar3.
 * Si no está en cabecera, lo buscamos en productos. Sólo si no aparece,
 * recién ahí usamos override o fallback.
 */
export function determineCompany(
  src: any,
  sheetCompany?: string,
  overrideCompany?: string
): string {
  // 1) Regla principal: Xtract -> imputations.auxiliar3
  const fromHeader = src?.imputations?.auxiliar3;
  if (fromHeader && String(fromHeader).trim()) return String(fromHeader).trim();

  // 2) Si no está en cabecera, buscamos en productos
  if (Array.isArray(src?.products)) {
    for (const p of src.products) {
      const aux3 = p?.imputations?.auxiliar3;
      if (aux3 && String(aux3).trim()) return String(aux3).trim();
    }
  }

  // 3) Si tampoco está, usamos override explícito
  if (overrideCompany?.trim()) return overrideCompany.trim();

  // 4) O lo que venga desde la planilla (si lo usás)
  if (sheetCompany?.trim()) return sheetCompany.trim();

  // 5) Último recurso: variable de entorno
  return env.ifs.company;
}

export const rules = {
  ObjCreatedBy: () => ({ ObjCreatedBy: 'XTRACT' as const }),

  // Company ahora espera el valor ya resuelto por determineCompany
  Company: (_s: any, resolvedCompany: string) => ({ Company: resolvedCompany }),

  Identity: (s: any) => ({ Identity: resolveSupplierIdentity(s) }),
  PartyType: () => ({ PartyType: 'Supplier' as const }),

  // SeriesId: imputations.auxiliar4 (ej. "FAP")
  SeriesId: (s: any) => ({ SeriesId: s?.imputations?.auxiliar4 ?? '' }),

  // InvoiceNo "0037-00002428"
  InvoiceNo: (s: any) => {
    const pto = s?.extras?.punto_de_venta;
    const nro = s?.number;
    if (!nro && !pto) return { InvoiceNo: '' };
    const padded = String(nro ?? '').padStart(8, '0');
    const pref = pto ? `${pto}-` : '';
    return { InvoiceNo: `${pref}${padded}` };
  },

  // InvoiceType = SeriesId (según tu ejemplo)
  InvoiceType: (s: any) => ({ InvoiceType: s?.imputations?.auxiliar4 ?? '' }),

  // Currency / Language
  Currency: (s: any) => ({ Currency: s.currency ?? 'ARS' }),
  LanguageCode: () => ({ LanguageCode: 'es' }),

  // NcfReference: descripción; si falta, fallback a la primera línea de productos
  NcfReference: (s: any) => {
    const desc = s?.description;
    if (desc && String(desc).trim()) return { NcfReference: String(desc) };
    const firstProd =
      Array.isArray(s?.products) && s.products.length > 0 ? s.products[0] : undefined;
    const prodDesc = firstProd?.description ?? '';
    return { NcfReference: prodDesc };
  },
};
