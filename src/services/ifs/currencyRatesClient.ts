// src/services/ifs/currencyRatesClient.ts
import { ifsHttp } from '../../config/http.js';
import type { IfsCurrencyRate } from '../../domain/ifs.type.js';

const esc = (v: unknown): string => String(v ?? '').trim().replace(/'/g, "''");

function toDateYMD(d: string | Date | undefined): string {
  const date = d instanceof Date ? d : (d ? new Date(d) : new Date());
  if (isNaN(date.getTime())) return new Date().toISOString().slice(0, 10);
  return date.toISOString().slice(0, 10);
}

function toYMDTime0(d: string | Date | undefined): string {
  return `${toDateYMD(d)}T00:00:00`;
}

function toODataDateTimeLiteral(d: string | Date | undefined): string {
  return `datetime'${toYMDTime0(d)}'`;
}

function toODataDateTimeOffsetLiteral(d: string | Date | undefined): string {
  return `datetimeoffset'${toDateYMD(d)}T00:00:00Z'`;
}

function asArray<T>(maybe: any): T[] {
  if (Array.isArray(maybe)) return maybe as T[];
  if (maybe && typeof maybe === 'object') {
    // OData v2/v4 variantes comunes
    if (Array.isArray(maybe.value)) return maybe.value as T[];
    if (maybe.value) return [maybe.value as T];
    if (maybe.d?.results) return maybe.d.results as T[];
    if (maybe.d) return [maybe.d as T];
  }
  return [];
}

/**
 * Devuelve la última tasa válida (ValidFrom < fecha dada).
 * Fallbacks:
 *  1) ValidFrom lt 2025-04-09T00:00:00
 *  2) ValidFrom lt datetime'2025-04-09T00:00:00'
 *  3) ValidFrom lt datetimeoffset'2025-04-09T00:00:00Z'
 *  4) Sin fecha (top 50) y filtro en memoria
 *
 * Nota: ParallelCurrRate se mapea desde "CurrencyRate" si existe.
 */
export async function getLatestCurrencyRate(params: {
  company: string;
  currencyCode: string;
  date: string | Date;
}): Promise<IfsCurrencyRate | null> {
  // Defensivo para TS y para armar filtros
  const company = esc(params?.company ?? '');
  const currency = esc(params?.currencyCode ?? '');
  const date = params?.date;

  const literal1 = toYMDTime0(date);               // 2025-04-09T00:00:00
  const literal2 = toODataDateTimeLiteral(date);   // datetime'2025-04-09T00:00:00'
  const literal3 = toODataDateTimeOffsetLiteral(date); // datetimeoffset'2025-04-09T00:00:00Z'

  const candidates: string[] = [
    `/CurrencyRatesHandling.svc/CurrencyRateSet` +
      `?$filter=Company eq '${company}' and CurrencyCode eq '${currency}' and ValidFrom lt ${literal1}` +
      `&$orderby=ValidFrom desc&$top=1`,
    `/CurrencyRatesHandling.svc/CurrencyRateSet` +
      `?$filter=Company eq '${company}' and CurrencyCode eq '${currency}' and ValidFrom lt ${literal2}` +
      `&$orderby=ValidFrom desc&$top=1`,
    `/CurrencyRatesHandling.svc/CurrencyRateSet` +
      `?$filter=Company eq '${company}' and CurrencyCode eq '${currency}' and ValidFrom lt ${literal3}` +
      `&$orderby=ValidFrom desc&$top=1`,
    `/CurrencyRatesHandling.svc/CurrencyRateSet` +
      `?$filter=Company eq '${company}' and CurrencyCode eq '${currency}'` +
      `&$orderby=ValidFrom desc&$top=50`,
  ];

  let lastError: unknown = null;

  for (let i = 0; i < candidates.length; i++) {
    try {
      const candidate = candidates[i];
      if (!candidate) { // <-- evita string | undefined
        lastError = new Error(`URL candidate undefined en intento ${i + 1}`);
        continue;
      }
      const url = candidate; // ya seguro string

      const { data } = await ifsHttp.get(url);

      const list = asArray<any>(data);

      if (list.length === 0) {
        lastError = new Error(`CurrencyRateSet vacío (intento ${i + 1})`);
        continue;
      }

      // Si estamos en el último candidato, filtramos por fecha en memoria
      let row: any | undefined = list[0];
      if (i === candidates.length - 1) {
        const cutoffMs = new Date(toYMDTime0(date)).getTime();
        const parsed = list
          .map(r => {
            const t = new Date(r?.ValidFrom ?? '').getTime();
            return { r, t };
          })
          .filter(x => Number.isFinite(x.t) && x.t < cutoffMs)
          .sort((a, b) => b.t - a.t);
        if (parsed.length === 0) {
          lastError = new Error('No hay tasas con ValidFrom < fecha (fallback local)');
          continue;
        }
        row = parsed[0]?.r;
      }

      if (!row) {
        lastError = new Error(`Fila inválida en intento ${i + 1}`);
        continue;
      }

      const out: IfsCurrencyRate = {
        CurrRate: Number(row.CurrRate ?? 1),
        DivFactor: Number(row.DivFactor ?? 1),
        ParallelCurrRate:
          (row.CurrencyRate !== undefined && row.CurrencyRate !== null)
            ? Number(row.CurrencyRate)
            : (row.ParallelCurrRate !== undefined && row.ParallelCurrRate !== null
                ? Number(row.ParallelCurrRate)
                : undefined),
        ParallelDivFactor:
          (row.ParallelDivFactor !== undefined && row.ParallelDivFactor !== null)
            ? Number(row.ParallelDivFactor)
            : undefined,
      };

      return out;
    } catch (e) {
      lastError = e;
      continue;
    }
  }

  // Si todos fallaron, devolvemos null (o puedes throw si preferís)
  return null;
}
