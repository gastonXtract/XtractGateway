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

// Normalizador simple
const norm = (s?: string | null) => String(s ?? '').replace(/[\s_]+/g, '').toUpperCase();

// Normaliza número de OC: sólo dígitos, sin ceros a la izquierda
function normalizeOcNumber(raw: string): string {
  const digits = String(raw || '').replace(/\D+/g, '');
  return digits.replace(/^0+/, '') || digits;
}

// Mapea SeriesId especial (COMPINTLNM -> "COMPINT LNM")
function mapSeriesIdFromAux4(raw: string | undefined | null): string {
  const n = norm(raw);
  if (n === 'COMPINTLNM') return 'COMPINT LNM'; // ← orden correcto: L N M
  return String(raw ?? '');
}

export const rules = {
  ObjCreatedBy: () => ({ ObjCreatedBy: 'XTRACT' as const }),

  // Company ahora espera el valor ya resuelto por determineCompany
  Company: (_s: any, resolvedCompany: string) => ({ Company: resolvedCompany }),

  Identity: (s: any) => ({ Identity: resolveSupplierIdentity(s) }),
  PartyType: () => ({ PartyType: 'Supplier' as const }),

  // SeriesId desde auxiliar4 con mapeo especial
  SeriesId: (s: any) => {
    const aux4 = s?.imputations?.auxiliar4;
    return { SeriesId: mapSeriesIdFromAux4(aux4) };
  },

  // InvoiceNo "0037-00002428" — pero vacío si auxiliar4 es COMPINTLNM
  InvoiceNo: (s: any) => {
    const aux4 = s?.imputations?.auxiliar4;
    if (norm(aux4) === 'COMPINTLNM') {
      return { InvoiceNo: '' };
    }
    const pto = s?.extras?.punto_de_venta;
    const nro = s?.number;
    if (!nro && !pto) return { InvoiceNo: '' };
    const padded = String(nro ?? '').padStart(8, '0');
    const pref = pto ? `${pto}-` : '';
    return { InvoiceNo: `${pref}${padded}` };
  },

  // InvoiceType = auxiliar4 con el mismo mapeo especial
  InvoiceType: (s: any) => {
    const aux4 = s?.imputations?.auxiliar4;
    return { InvoiceType: mapSeriesIdFromAux4(aux4) };
  },

  // Currency / Language
  Currency: (s: any) => ({ Currency: s.currency ?? 'ARS' }),
  LanguageCode: () => ({ LanguageCode: 'es' }),

  /**
   * NcfReference (fallback genérico):
   * - descripción de cabecera
   * - o descripción del primer producto
   * Siempre truncado a 40 chars.
   *
   * La lógica especial de facturas CON OC (OC - Remito - VendorNo)
   * se arma en invoice.mapper.ts con poRef (VendorNo del verifica OC).
   */
  NcfReference: (s: any) => {
    const desc = s?.description;
    if (desc && String(desc).trim()) {
      return { NcfReference: String(desc).slice(0, 40) };
    }

    const firstProd =
      Array.isArray(s?.products) && s.products.length > 0 ? s.products[0] : undefined;
    const prodDesc = (firstProd?.description ?? '').toString();
    return { NcfReference: prodDesc.slice(0, 40) };
  },
};
