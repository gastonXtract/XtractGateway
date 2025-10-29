// utils/math.ts

export function round(n: number, decimals = 2): number {
  const f = Math.pow(10, decimals);
  return Math.round(n * f) / f;
}

export function calcPercentage(amount: number, pct: number): number {
  // Genérica: la dejamos igual (otras partes podrían usarla).
  return round(amount * (pct / 100));
}

// --- PRUEBA: IVA fijo 27% ---
const TEST_IVA_PCT = 27;

export function calcIVAFromBase(base: number, _ivaPct: number): number {
  // Ignoramos ivaPct y usamos 27% fijo
  return calcPercentage(base, TEST_IVA_PCT);
}

export function calcIVADesdeTotalConIVA(totalConIVA: number, _ivaPct: number): number {
  // Ignoramos ivaPct y usamos 27% fijo
  const base = totalConIVA / (1 + TEST_IVA_PCT / 100);
  return round(totalConIVA - base);
}
