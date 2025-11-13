// src/usecases/processInvoiceNoPO.ts
import { getInvoiceById } from "../services/xtract/xtractClient.js";
import { getLatestCurrencyRate } from "../services/ifs/currencyRatesClient.js";
import { getInvoiceRecipient } from "../services/ifs/supplierAnalysisClient.js";
import { mapXtractToIFS } from "../mapping/invoice.mapper.js";
import { determineCompany, rules } from "../mapping/rules.js";
import { env } from "../config/env.js";
import { getPurchaseOrderRefByOrderNo } from "../services/ifs/purchaseOrdersClient.js";
import type { PurchaseOrderInfo } from "../mapping/invoice.mapper.js";

type Input = {
  invoiceId: number;
  companyOverride?: string;
  ivaPctOverride?: number;
  montoEsNetoOverride?: boolean;
};

function norm(v?: string | null) {
  return String(v ?? "").replace(/[\s_]+/g, "").toUpperCase();
}

function getOcFromInvoice(inv: any): string {
  const v = inv?.orden_de_compra ?? inv?.extras?.orden_de_compra ?? "";
  return String(v ?? "").trim();
}

export async function processInvoiceNoPO(input: Input) {
  const inv = await getInvoiceById(input.invoiceId);

  // ── 1) Si hay OC, traemos datos de IFS (Company, VendorNo, PayTermId, etc.)
  const ocRaw = getOcFromInvoice(inv);
  const poRefRaw = ocRaw ? await getPurchaseOrderRefByOrderNo(ocRaw) : null;

  // Armamos PurchaseOrderInfo para el mapper (o null si no hubo match)
  const poRef: PurchaseOrderInfo | null = poRefRaw
    ? {
        OrderNo: String(poRefRaw.OrderNo),
        Company: String(poRefRaw.Company),
        VendorNo: String(poRefRaw.VendorNo),
        PayTermId: String(poRefRaw.PayTermId ?? ""),
        Objstate: poRefRaw.Objstate ?? null,
        CurrencyCode: poRefRaw.CurrencyCode ?? null,
        VendorName: poRefRaw.VendorName ?? null,
      }
    : null;

  // ── 2) Company efectivo:
  //     - con OC => usamos Company de la OC
  //     - sin OC => determineCompany (sheet / override)
  const baseCompany = poRef?.Company
    ? String(poRef.Company).trim()
    : determineCompany(inv, /* sheetCompany */ undefined, input.companyOverride);

  // ── 3) Identity IFS: preferimos auxiliar6; si no hay y viene OC, usamos VendorNo de la OC; si no, rules.Identity
  const aux6 = inv?.imputations?.auxiliar6 ? String(inv.imputations.auxiliar6).trim() : "";
  const identityFallback = rules.Identity(inv).Identity;
  const effectiveIdentity = aux6 || (poRef?.VendorNo ?? "") || identityFallback;

  // ── 4) Tipo de cambio: usar la moneda/fecha de la factura y la Company efectiva (de OC si aplica)
  const rate = await getLatestCurrencyRate({
    company: baseCompany,
    currencyCode: inv.currency || "ARS",
    date: inv.date,
  });

  // ── 5) Recipient / pay terms: filtra por Identity; usar Company efectiva (OC si aplica)
  const recipient = effectiveIdentity
    ? await getInvoiceRecipient({ company: baseCompany, supplierIdentity: effectiveIdentity })
    : null;

  // ── 6) IVA por defecto/override
  const ivaPct =
    typeof input.ivaPctOverride === "number" ? input.ivaPctOverride : env.app.defaultIvaPct;

  const montoEsNeto =
    typeof input.montoEsNetoOverride === "boolean" ? input.montoEsNetoOverride : true;

  // ── 7) Map final → IFS (pasamos poRef para que pise Company/VendorNo/PayTermId)
  const mapped = mapXtractToIFS({
    inv,
    rate,
    recipient,
    ivaPct,
    montoEsNeto,
    company: baseCompany,
    poRef, // ⬅️ clave
  });

  // Safety: si SeriesId/InvoiceType vinieron vacíos por reglas, intentamos un fallback suave
  if (!mapped.SeriesId || String(mapped.SeriesId).trim() === "") {
    // Si tus rules fallaron, podés usar auxiliar4 o un default mínimo
    const aux4 = String(inv?.imputations?.auxiliar4 ?? "").trim();
    (mapped as any).SeriesId = aux4 || "FAP";
  }
  if (!mapped.InvoiceType || String(mapped.InvoiceType).trim() === "") {
    (mapped as any).InvoiceType = "I"; // tipo de voucher por defecto si aplica
  }

  // Identity: si siguiera vacío por algún motivo extremo, forzamos fallback
  if (!mapped.Identity || String(mapped.Identity).trim() === "") {
    (mapped as any).Identity = effectiveIdentity || "";
  }

  return mapped;
}
