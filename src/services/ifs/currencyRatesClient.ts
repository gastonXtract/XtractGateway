// src/services/ifs/currencyRatesClient.ts
import dayjs from 'dayjs';
import customParseFormat from 'dayjs/plugin/customParseFormat.js';
dayjs.extend(customParseFormat);

import { ifsHttp } from '../../config/http.js';
import type { IfsCurrencyRate } from '../../domain/ifs.type.js';

// Formatea la fecha de entrada (DD/MM/YYYY, ISO o Date) a YYYY-MM-DD
function toYMD(d: string | Date): string {
  let parsed: dayjs.Dayjs;
  if (typeof d === 'string') {
    // intenta DD/MM/YYYY estricta y luego fallback genérico
    const a = dayjs(d, 'DD/MM/YYYY', true);
    parsed = a.isValid() ? a : dayjs(d);
  } else {
    parsed = dayjs(d);
  }
  return parsed.isValid() ? parsed.format('YYYY-MM-DD') : dayjs().format('YYYY-MM-DD');
}

export async function getLatestCurrencyRate(params: {
  company: string;      // ej: 'PIB'
  currencyCode: string; // ej: 'ARS'
  date: string | Date;  // fecha de la factura
}): Promise<IfsCurrencyRate | null> {
  const ymd = toYMD(params.date);

  // Importante: usamos el formato que mostraste (sin datetime'...')
  const url =
    `/CurrencyRatesHandling.svc/CurrencyRateSet` +
    `?$filter=Company eq '${params.company}' and CurrencyCode eq '${params.currencyCode}' and ValidFrom lt ${ymd}` +
    `&$orderby=ValidFrom desc&$top=1`;

  const { data } = await ifsHttp.get(url);

  // distintas formas posibles de payload en proyecciones IFS + OData
  const row =
    Array.isArray(data?.value) ? data.value[0]
      : data?.value ?? data?.d?.results?.[0] ?? data?.d ?? null;

  if (!row) return null;

  // Map explícito:
  // - ParallelCurrRate se toma de "CurrencyRate" (según tu indicación)
  // - Si el payload también trae ParallelDivFactor, lo usamos; si no, default 1
  const out: IfsCurrencyRate = {
    CurrRate: Number(row.CurrRate ?? 1),
    DivFactor: Number(row.DivFactor ?? 1),

    // 👇 clave: mapeamos ParallelCurrRate DESDE "CurrencyRate"
    ParallelCurrRate:
      row.CurrencyRate !== undefined
        ? Number(row.CurrencyRate)
        : (row.ParallelCurrRate !== undefined ? Number(row.ParallelCurrRate) : undefined),

    ParallelDivFactor:
      row.ParallelDivFactor !== undefined
        ? Number(row.ParallelDivFactor)
        : undefined,
  };

  return out;
}
