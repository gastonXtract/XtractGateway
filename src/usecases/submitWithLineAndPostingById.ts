// src/usecases/submitWithLineAndPostingById.ts
import { submitInvoiceWithLineAndPostingNoPO } from "./submitInvoiceWithLineAndPostingNoPO.js";

export async function submitWithLineAndPostingById(
  invoiceId: number
): Promise<{ invoiceNo: string; objkey: string; finishStatus: number }> {
  const r = await submitInvoiceWithLineAndPostingNoPO({ invoiceId });
  return {
    invoiceNo: r.invoiceNo,
    objkey: r.objkey,
    finishStatus: r.finishStatus ?? 200, // por si tu finish devuelve 200 y ya lo tenés
  };
}
