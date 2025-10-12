export function round(n: number, decimals = 2): number {
  const f = Math.pow(10, decimals);
  return Math.round(n * f) / f;
}

export function calcPercentage(amount: number, pct: number): number {
  return round(amount * (pct / 100));
}

export function calcIVAFromBase(base: number, ivaPct: number): number {
  return calcPercentage(base, ivaPct);
}

export function calcIVADesdeTotalConIVA(totalConIVA: number, ivaPct: number): number {
  const base = totalConIVA / (1 + ivaPct / 100);
  return round(totalConIVA - base);
}
