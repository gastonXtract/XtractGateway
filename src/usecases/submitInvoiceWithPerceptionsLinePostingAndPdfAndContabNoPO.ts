// src/usecases/submitInvoiceWithPerceptionsLinePostingAndPdfAndContabNoPO.ts
import axios, {
  type AxiosRequestConfig,
  type AxiosRequestHeaders,
} from "axios";
import { logger } from "../utils/logger.js";

import {
  getInvoiceById,
  getInvoiceFileUrl,
} from "../services/xtract/xtractClient.js";
import { getLatestCurrencyRate } from "../services/ifs/currencyRatesClient.js";
import { getInvoiceRecipient } from "../services/ifs/supplierAnalysisClient.js";
import { determineCompany, rules } from "../mapping/rules.js";
import { env } from "../config/env.js";
import { mapXtractToIFS } from "../mapping/invoice.mapper.js";
import {
  buildIfsInvoiceLine,
  resolveVatFromXtractTaxes,
} from "../mapping/line.mapper.js";
import {
  createVirtualInvoice,
  updateVirtualInvoice,
  createVirtualInvoiceItem,
  finishInvoice,
} from "../services/ifs/manualSupplierInvoiceAssistantClient.js";

import type {
  IfsInvoiceLine,
  IfsMappedInvoice,
  IfsInvoiceRecipient,
} from "../domain/ifs.type.js";

import type { XtractInvoice } from "../domain/xtract.types.js";
import {
  buildAccountingPostingBody,
  buildRoundingPostingBody,
} from "../mapping/posting.mapper.js";
import { sendAccountingPostingsMultipart } from "../services/ifs/accountingPostingsClient.js";

import {
  buildPerceptions,
  buildRequiredTaxItemPayload,
  type PerceptionItem,
} from "../mapping/perceptions.mapper.js";
import {
  createSourceLineForItem,
  postTaxItemToSourceLine,
  saveSourceLineTaxItems,
} from "../services/ifs/sourceLinesClient.js";

import { createAndConnectDocument } from "../services/ifs/documentHomeClient.js";
import { uploadOriginalFileData } from "../services/ifs/documentRevisionHandlingClient.js";

import { contabilizarInvoice } from "../services/ifs/contabClient.js";
import { xtractHttp, ifsHttp } from "../config/http.js";

// Flujo de conciliación por OC
import { runOcMatchingFlow } from "../usecases/ocMatchingFlow.js";

// Lookup de OC en IFS
import {
  getPurchaseOrderRefByOrderNo,
  type PurchaseOrderRef,
} from "../services/ifs/purchaseOrdersClient.js";

// 🔄 cliente para cancelar facturas en IFS
import {
  cancelAndNewInvoiceVirtual,
  cancelInvoice,
} from "../services/ifs/cancelInvoiceClient.js";

type Input = {
  invoiceId: number;
  companyOverride?: string;
  ivaPctOverride?: number;
  montoEsNetoOverride?: boolean;
};

// ───────────────── helpers ─────────────────
const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

const toNumber = (n: any): number => {
  if (n === null || n === undefined || n === "") return 0;
  const s = typeof n === "string" ? n.replace(",", ".") : String(n);
  const v = Number(s);
  return Number.isFinite(v) ? v : 0;
};

function norm(s?: string | null) {
  return String(s ?? "")
    .replace(/[\s_]+/g, "")
    .toUpperCase();
}

// ✅ NUEVO: determinar si hay que “saltear” por tipo/subtipo
function normalizeXtractType(s: any): string {
  return typeof s === "string" ? s.trim().toLowerCase() : "";
}

/**
 * Regla:
 * - Si Xtract trae extras.type y NO es "factura" => se saltea
 * - También salteamos tipos típicos de NC/ND por seguridad (aunque no vengan como "factura")
 */
function shouldSkipByType(inv: XtractInvoice): { skip: boolean; reason?: string } {
  const t = normalizeXtractType((inv as any)?.extras?.type);
  const st = normalizeXtractType((inv as any)?.extras?.subtype);

  // Si no viene type, no decidimos saltear por este criterio
  if (!t) return { skip: false };

  // Tipos permitidos a procesar
  if (t === "factura") return { skip: false };

  // Tipos comunes a omitir
  const skipTypes = new Set([
    "nota_de_credito",
    "nota de credito",
    "nota_de_débito",
    "nota_de_debito",
    "nota de debito",
    "credit_note",
    "debit_note",
    "nc",
    "nd",
  ]);

  if (skipTypes.has(t) || skipTypes.has(st)) {
    return { skip: true, reason: `Tipo no procesable (type=${t}${st ? `, subtype=${st}` : ""})` };
  }

  // Si viene cualquier otro type distinto de "factura", se saltea igual (por tu pedido)
  return { skip: true, reason: `Tipo distinto de factura (type=${t}${st ? `, subtype=${st}` : ""})` };
}

// Redondeo a 2 decimales
function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

// Fecha actual en formato YYYY-MM-DD para VoucherDate
function todayIsoDate(): string {
  return new Date().toISOString().slice(0, 10);
}

function addDaysToIsoDate(isoDate: string, days: number): string {
  const m = String(isoDate || "").trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return isoDate;

  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (!Number.isFinite(y) || !Number.isFinite(mo) || !Number.isFinite(d)) {
    return isoDate;
  }

  const dt = new Date(Date.UTC(y, mo - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

function extractPayTermDays(payTermId?: string | null): number {
  const v = String(payTermId ?? "").trim();
  if (!v) return 0;

  // Casos comunes: "60", "60D", "60 DIAS", "A 60 DIAS", etc.
  const byDaysWord = v.match(/(\d{1,3})\s*(dias?|days?|d)\b/i);
  if (byDaysWord?.[1]) {
    const n = Number(byDaysWord[1]);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  // Fallback: si el valor es numerico puro, lo tomamos como dias.
  if (/^\d{1,3}$/.test(v)) {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  return 0;
}

// Detectar OC en Xtract (con varios campos candidatos)
function getOcRaw(inv: XtractInvoice): string {
  const cands = [
    (inv as any)?.orden_de_compra,
    (inv as any)?.extras?.orden_de_compra,
    (inv as any)?.extras?.oc,
    (inv as any)?.purchase_order,
    (inv as any)?.extras?.purchase_order,
    (inv as any)?.imputations?.auxiliar5,
  ];
  const v = cands.find(
    (x) => x !== undefined && x !== null && String(x).trim() !== ""
  );
  return String(v ?? "").trim();
}

function normalizeOcNumber(raw: string): string {
  const digits = String(raw || "").replace(/\D+/g, "");
  return digits.replace(/^0+/, "") || digits;
}

/**
 * Extrae un mensaje entendible desde distintos shapes (axios/ifs/custom error).
 * OJO: este NO hace “mapeo” final a Xtract, solo intenta sacar el texto “crudo”.
 */
function extractIfsError(err: any): string {
  const d = err?.response?.data ?? err?.data;
  if (typeof d === "string") return d;

  if (d && typeof d === "object") {
    // ✅ caso típico de IFS: { error: { message, details:[{message}] } }
    const details0 =
      d?.error?.details?.[0]?.message ??
      d?.error?.details?.[0]?.Message ??
      d?.error?.details?.[0]?.ErrorMessage;

    if (typeof details0 === "string" && details0.trim()) return details0;

    if (typeof d.message === "string") return d.message;
    if (d.error?.message) return String(d.error.message);
    if (d.ErrorMessage) return String(d.ErrorMessage);
    if (d.Message) return String(d.Message);

    try {
      const asStr = JSON.stringify(d);
      const m = asStr.match(/HTTP\/1\.1\s+\d{3}\s+[^\r\n]+/i);
      if (m) return m[0];
      return asStr;
    } catch {
      /* ignore */
    }
  }

  return err?.message || "Error desconocido de IFS";
}

/**
 * Versión “deep”: si el error real está en err.cause (o en un wrapper),
 * intenta extraer desde ahí también.
 */
function extractIfsErrorDeep(err: any): string {
  const first = extractIfsError(err);
  if (first && first !== "Error desconocido de IFS") return first;

  const cause = err?.cause;
  if (cause) {
    const fromCause = extractIfsError(cause);
    if (fromCause) return fromCause;
  }

  return first || "Error desconocido de IFS";
}

/**
 * ✅ Extrae un “detalle útil” para adjuntar al mensaje final (ej: ORA-xxxxx...).
 * Busca en response.data.error.details[], o bien hace match de ORA-xxxxx en strings.
 */
function extractIfsUsefulDetail(err: any): string | null {
  const scanObj = (x: any): string | null => {
    const d = x?.response?.data ?? x?.data;
    const msg0 =
      d?.error?.details?.[0]?.message ??
      d?.error?.details?.[0]?.Message ??
      d?.error?.details?.[0]?.ErrorMessage;

    if (typeof msg0 === "string" && msg0.trim()) return msg0.trim();

    const msg =
      (typeof d === "string" ? d : null) ||
      (typeof d?.error?.message === "string" ? d.error.message : null) ||
      (typeof d?.message === "string" ? d.message : null) ||
      (typeof x?.message === "string" ? x.message : null);

    if (typeof msg === "string") {
      const m = msg.match(/ORA-\d+:[^"]+/i);
      if (m?.[0]) return m[0].trim();
      // a veces viene sin ORA pero igual es relevante
      if (msg.length <= 280 && msg.trim()) return msg.trim();
    }
    return null;
  };

  // 1) directo
  const direct = scanObj(err);
  if (direct) return direct;

  // 2) cause
  const cause = scanObj(err?.cause);
  if (cause) return cause;

  // 3) wrapper común: err.response?.data.error.details
  const responseDetail = scanObj({ data: err?.response?.data });
  if (responseDetail) return responseDetail;

  return null;
}

// Log compacto con prefijo por factura (Xtract)
function invTag(invoiceId: number) {
  return `INV[Xtract:${invoiceId}]`;
}

/** Cliente dedicado para PUT Xtract (baseURL desde .env XTRACT_PUT_URL). */
const xtractPutBase =
  (env as any)?.XTRACT_PUT_URL ||
  (env as any)?.app?.XTRACT_PUT_URL ||
  process.env.XTRACT_PUT_URL ||
  "https://api.xtract.app/api/v1";

const xtractToken =
  (env as any)?.XTRACT_TOKEN ||
  (env as any)?.app?.XTRACT_TOKEN ||
  process.env.XTRACT_TOKEN ||
  "";

if (!xtractToken) {
  logger.warn(
    "XTRACT_TOKEN no está definido en el .env — el PUT fallará con 401."
  );
}

const xtractPutClient = axios.create({
  baseURL: xtractPutBase,
  timeout: 30000,
});

xtractPutClient.interceptors.request.use((config) => {
  config.headers = config.headers ?? {};
  (config.headers as any).Authorization = `Bearer ${xtractToken}`;
  return config;
});

async function putXtract(invoiceId: number, body: Record<string, any>) {
  const url = `/invoices/${invoiceId}`;
  const headers: AxiosRequestHeaders = {
    "Content-Type": "application/json",
    ...(xtractHttp.defaults?.headers as any),
  };

  const config: AxiosRequestConfig = {
    headers,
    validateStatus: () => true,
    timeout: (xtractHttp.defaults?.timeout as number | undefined) ?? 30000,
  };

  const backoffs: number[] = [0, 250, 750];
  let lastStatus = 0;

  const accounted = String(body?.accounted ?? "");
  const msgPreview = String(body?.message ?? "").slice(0, 140);

  logger.info(
    { invoiceId, accounted, message: msgPreview },
    `${invTag(invoiceId)} XTRACT PUT → start (${url})`
  );

  for (let i = 0; i < backoffs.length; i++) {
    const delay = backoffs[i] ?? 0;
    if (delay > 0) await sleep(delay);
    try {
      const resp = await xtractPutClient.put(url, body, config);
      lastStatus = resp.status;

      logger.info(
        { invoiceId, attempt: i + 1, status: resp.status, accounted },
        `${invTag(invoiceId)} XTRACT PUT → response`
      );

      if (resp.status < 500) break;
    } catch (e: any) {
      logger.warn(
        { invoiceId, attempt: i + 1, accounted, err: e?.message },
        `${invTag(invoiceId)} XTRACT PUT → network/client error`
      );
    }
  }

  return lastStatus;
}

// ─────────────────────────────────────────────
// ✅ CRÍTICO: Mapeo FINAL de error → mensaje/código para Xtract
// ─────────────────────────────────────────────

type XtractPreset = { code: string; message: string };

/**
 * ✅ Prioridad absoluta: si en algún punto alguien setea `err.xtract = {code,message}`,
 * lo respetamos SIEMPRE (aunque el error venga envuelto).
 */
function getXtractPreset(err: any): XtractPreset | null {
  const pick = (x: any): XtractPreset | null => {
    const code = String(x?.code ?? "").trim();
    const message = String(x?.message ?? "").trim();
    if (!code || !message) return null;
    return { code, message };
  };

  const direct = pick(err?.xtract);
  if (direct) return direct;

  const fromCause = pick(err?.cause?.xtract);
  if (fromCause) return fromCause;

  const fromData = pick(err?.data?.xtract);
  if (fromData) return fromData;

  const fromResponseData = pick(err?.response?.data?.xtract);
  if (fromResponseData) return fromResponseData;

  return null;
}

/**
 * Detecta si el mensaje ya es uno de negocio (y NO debe pisarse por genérico).
 */
function isBusinessMessage(msg: string): boolean {
  const m = String(msg || "").trim();
  if (!m) return false;

  const allow = [
    "Coincide Remito, No coincide la cantidad y si coincide el precio",
    "Coincide Remito, No coincide precio y si cantidad",
    "Coincide Remito, No coincide precio y no cantidad",
    "Error en cantidad",
    "Error en precio",
    "Error de cabecera",
    "La factura no tiene OC para conciliar",
    "La factura no tiene OC para conciliar en IFS",
    "No se encontraron postings para balancear la factura",
    "Error al generar línea de redondeo",
    "Factura mal balanceada - con saldo",
    "Error de imputación",
    "La factura ya existe en IFS",
    "Factura duplicada",
    "Error en el remito de la factura",
    "Sin remito",
    "Error por tipo de documento",
    "OC no encontrada en IFS",
    // ✅ nuevo: mensajes OC “genéricos” que no queremos pisar
    "La factura tiene OC pero no coincide para conciliar",
  ];
  if (allow.includes(m)) return true;

  // ✅ toda familia “Coincide Remito,” (incluye net mismatch)
  if (m.startsWith("Coincide Remito,")) return true;

  const mm = m.toLowerCase();
  if (mm.includes("no tiene oc") && mm.includes("concili")) return true;

  if (mm.includes("la factura tiene oc") && mm.includes("no coincide"))
    return true;

  if (mm.includes("oc no encontrada") || mm.includes("orderno=")) return true;

  return false;
}

/**
 * Mapea un code “usable” basado en el mensaje, cuando no vino code.
 */
function inferCodeFromBusinessMessage(msg: string): string {
  const m = String(msg || "").trim();
  const ml = m.toLowerCase();

  if (m === "Error en cantidad") return "OC_QTY_MISMATCH";
  if (m === "Error en precio") return "OC_PRICE_MISMATCH";
  if (m === "Error de cabecera") return "ACCOUNTING_PERIOD_ERROR";
  if (m === "Error de imputación") return "ACCOUNTING_INFO_MISSING";
  if (m === "Factura duplicada") return "INVOICE_ALREADY_EXISTS";
  if (m === "Sin remito") return "RECEIPT_REFERENCE_ERROR";

  if (ml.includes("no coincide el monto neto")) return "OC_NET_MISMATCH";

  if (
    m.includes("No coincide la cantidad") &&
    m.includes("coincide el precio")
  ) {
    return "OC_QTY_MISMATCH";
  }
  if (m.includes("No coincide precio") && m.includes("si cantidad")) {
    return "OC_PRICE_MISMATCH";
  }
  if (m.includes("No coincide precio") && m.includes("no cantidad")) {
    return "OC_PRICE_QTY_MISMATCH";
  }

  if (ml.includes("no tiene oc") && ml.includes("concili")) {
    return "NO_MATCHING_LINES";
  }

  if (m === "Factura mal balanceada - con saldo") return "UNBALANCED_INVOICE";
  if (m === "Error de imputación") return "ACCOUNTING_INFO_MISSING";
  if (m === "La factura ya existe en IFS" || m === "Factura duplicada")
    return "INVOICE_ALREADY_EXISTS";
  if (m === "Error en el remito de la factura" || m === "Sin remito")
    return "RECEIPT_REFERENCE_ERROR";
  if (
    m.startsWith("OC no encontrada en IFS") ||
    ml.includes("oc no encontrada")
  )
    return "PO_NOT_FOUND";

  if (m === "No se encontraron postings para balancear la factura")
    return "BALANCE_NO_POSTINGS";
  if (m === "Error al generar línea de redondeo")
    return "ROUNDING_POSTING_FAILED";

  // fallback OC
  if (ml.includes("la factura tiene oc") && ml.includes("no coincide"))
    return "OC_NOT_MATCHED";

  return "BUSINESS_ERROR";
}

function normalizeStandardMessage(msg: string): string {
  const m = String(msg || "").trim();
  if (!m) return m;

  if (m === "Coincide Remito, No coincide la cantidad y si coincide el precio") {
    return "Error en cantidad";
  }
  if (
    m === "Coincide Remito, No coincide precio y si cantidad" ||
    m === "Coincide Remito, No coincide precio y no cantidad"
  ) {
    return "Error en precio";
  }
  if (m === "Error en el remito de la factura") return "Sin remito";
  if (m === "La factura ya existe en IFS") return "Factura duplicada";
  if (m.startsWith("Omitida por tipo de documento")) return "Error por tipo de documento";

  return m;
}

function isStrictStandardMessage(msg: string): boolean {
  return [
    "Sin remito",
    "Error en cantidad",
    "Error en precio",
    "Error de cabecera",
    "Error de imputación",
    "Factura duplicada",
    "Error por tipo de documento",
  ].includes(String(msg || "").trim());
}

/**
 * Adjunta detalle IFS (si existe) al mensaje base, sin ensuciar mensajes ya detallados.
 */
function appendIfsDetail(baseMessage: string, err: any): string {
  const base = String(baseMessage || "").trim();
  if (!base) return base;

  const detail = extractIfsUsefulDetail(err);
  if (!detail) return base;

  const b = base.toLowerCase();
  const d = detail.toLowerCase();

  // si ya está incluido (o ya trae ORA/IFS)
  if (b.includes(d) || b.includes("ora-") || b.includes("ifs:")) return base;

  // solo adjuntar si parece “útil”
  const looksUseful =
    /ora-\d+/i.test(detail) ||
    /invtyp|invoice|company|vendor|objstate|reference/i.test(detail) ||
    detail.length <= 220;

  if (!looksUseful) return base;

  return `${base} | IFS: ${detail}`;
}

/**
 * ✅ Mapeo FINAL de error → mensaje/código para Xtract.
 * Centraliza TODA la lógica (y evita que se “pise” con genéricos).
 */
function mapErrorToXtract(err: any): { code: string; message: string } {
  // ✅ -1) PRIORIDAD ABSOLUTA: preset xtract (si existe)
  const preset = getXtractPreset(err);
  if (preset) {
    return { code: preset.code, message: appendIfsDetail(preset.message, err) };
  }

  const incomingCode =
    String(err?.code ?? err?.cause?.code ?? "GENERIC_ERROR").trim() ||
    "GENERIC_ERROR";

  const raw = extractIfsErrorDeep(err);

  const directMsg = String(err?.message ?? "").trim();
  const causeMsg = String(err?.cause?.message ?? "").trim();
  const joinedLower = `${directMsg} ${causeMsg} ${String(raw || "")}`.toLowerCase();

  if (
    joinedLower.includes("la oc no es valida en ifs") ||
    joinedLower.includes("la oc no es válida en ifs")
  ) {
    return {
      code: incomingCode !== "GENERIC_ERROR" ? incomingCode : "PO_NOT_VALID",
      message: "Error de cabecera",
    };
  }

  // Overrides críticos por code (antes de "business message")
  if (incomingCode === "PO_NOT_FOUND") {
    return {
      code: incomingCode,
      message: "Error de cabecera",
    };
  }

  // ✅ mensajes “de negocio” (no pisar)
  if (isBusinessMessage(directMsg)) {
    const code =
      incomingCode !== "GENERIC_ERROR"
        ? incomingCode
        : inferCodeFromBusinessMessage(directMsg);

    const base =
      code === "NO_MATCHING_LINES"
        ? "La factura no tiene OC para conciliar"
        : normalizeStandardMessage(directMsg);

    return {
      code,
      message: isStrictStandardMessage(base) ? base : appendIfsDetail(base, err),
    };
  }

  if (isBusinessMessage(causeMsg)) {
    const code =
      incomingCode !== "GENERIC_ERROR"
        ? incomingCode
        : inferCodeFromBusinessMessage(causeMsg);

    const base =
      code === "NO_MATCHING_LINES"
        ? "La factura no tiene OC para conciliar"
        : normalizeStandardMessage(causeMsg);

    return {
      code,
      message: isStrictStandardMessage(base) ? base : appendIfsDetail(base, err),
    };
  }

  if (isBusinessMessage(raw)) {
    const code =
      incomingCode !== "GENERIC_ERROR"
        ? incomingCode
        : inferCodeFromBusinessMessage(raw);

    const base =
      code === "NO_MATCHING_LINES"
        ? "La factura no tiene OC para conciliar"
        : normalizeStandardMessage(raw);

    return {
      code,
      message: isStrictStandardMessage(base) ? base : appendIfsDetail(base, err),
    };
  }

  // normalizamos raw para reglas por texto
  const rawLower = String(raw || "").toLowerCase();

  // 1) Mapeo por code
  if (incomingCode === "PO_NOT_FOUND") {
    return {
      code: incomingCode,
      message: "Error de cabecera",
    };
  }
  if (incomingCode === "NO_MATCHING_LINES") {
    return {
      code: incomingCode,
      message: appendIfsDetail("La factura no tiene OC para conciliar", err),
    };
  }
  if (incomingCode === "UNBALANCED_INVOICE") {
    return {
      code: incomingCode,
      message: appendIfsDetail("Factura mal balanceada - con saldo", err),
    };
  }
  if (incomingCode === "OC_QTY_MISMATCH") {
    return {
      code: incomingCode,
      message: "Error en cantidad",
    };
  }
  if (
    incomingCode === "OC_PRICE_MISMATCH" ||
    incomingCode === "OC_PRICE_QTY_MISMATCH"
  ) {
    return {
      code: incomingCode,
      message: "Error en precio",
    };
  }
  if (incomingCode === "BALANCE_DIFF_OUT_OF_TOLERANCE") {
    return {
      code: incomingCode,
      message: "Error en precio",
    };
  }
  if (incomingCode === "BALANCE_NO_POSTINGS") {
    return {
      code: incomingCode,
      message: appendIfsDetail(
        "No se encontraron postings para balancear la factura",
        err
      ),
    };
  }
  if (incomingCode === "ROUNDING_POSTING_FAILED") {
    return {
      code: incomingCode,
      message: appendIfsDetail("Error al generar línea de redondeo", err),
    };
  }
  if (incomingCode === "BALANCE_COMPANY_INFO_NOT_FOUND") {
    return {
      code: incomingCode,
      message: "Error en percepcion",
    };
  }
  if (incomingCode === "ACCOUNTING_INFO_MISSING") {
    return {
      code: incomingCode,
      message: "Error de imputación",
    };
  }

  // ✅ Remito / ReceiptReference (FIX)
  if (
    incomingCode === "RECEIPT_REFERENCE_NOT_FOUND" ||
    incomingCode === "RECEIPT_REFERENCE_ERROR"
  ) {
    return {
      code: incomingCode,
      message: "Sin remito",
    };
  }

  // 2) Overrides por raw (sin code específico)
  if (
    rawLower.includes("accountingperiod.noyear1") ||
    rawLower.includes("no period exists for the date in company")
  ) {
    return {
      code: incomingCode !== "GENERIC_ERROR" ? incomingCode : "ACCOUNTING_PERIOD_ERROR",
      message: "Error de cabecera",
    };
  }

  if (
    rawLower.includes("invoicetype.invtypenotexistco") ||
    rawLower.includes("invoice type does not exist in company")
  ) {
    return {
      code: incomingCode !== "GENERIC_ERROR" ? incomingCode : "INVOICE_TYPE_NOT_FOUND",
      message: "Error de imputación",
    };
  }

  if (
    rawLower.includes("invoice.loc043-01errcaracter") ||
    (rawLower.includes("invalid characters") && rawLower.includes("invoice number")) ||
    rawLower.includes("format is xxxx-xxxxxxxx")
  ) {
    return {
      code: incomingCode !== "GENERIC_ERROR" ? incomingCode : "INVOICE_HEADER_FORMAT_ERROR",
      message: "Error de cabecera",
    };
  }

  if (
    rawLower.includes("punto de venta es obligatorio") ||
    rawLower.includes("punto de venta debe ser num") ||
    rawLower.includes("punto de venta no puede tener más de 5 dígitos") ||
    rawLower.includes("punto de venta no puede tener mas de 5 digitos")
  ) {
    return {
      code: incomingCode !== "GENERIC_ERROR" ? incomingCode : "POINT_OF_SALE_INVALID",
      message: "Error de cabecera",
    };
  }

  if (
    rawLower.includes("statutoryfee.missinvtime") ||
    (rawLower.includes("tax code") &&
      rawLower.includes("does not exist in company")) ||
    rawLower.includes("invalid time interval")
  ) {
    return {
      code: incomingCode !== "GENERIC_ERROR" ? incomingCode : "TAX_CODE_INVALID_TIME",
      message: "Error de cabecera",
    };
  }

  if (
    rawLower.includes("mansuppinvoice.metro026fecha") ||
    (rawLower.includes("fecha de asiento") &&
      rawLower.includes("menor que la fecha de factura")) ||
    rawLower.includes("modificar fecha asiento")
  ) {
    return {
      code: incomingCode !== "GENERIC_ERROR" ? incomingCode : "ACCOUNTING_DATE_BEFORE_INVOICE_DATE",
      message: "Error de cabecera",
    };
  }

  if (
    rawLower.includes("accountingcodestr.wrongreq") ||
    rawLower.includes("wrong requirements for account") ||
    (rawLower.includes("please check code part demands") &&
      rawLower.includes("account"))
  ) {
    return {
      code:
        incomingCode !== "GENERIC_ERROR"
          ? incomingCode
          : "ACCOUNTING_REQUIREMENTS_ERROR",
      message: "Error de imputación",
    };
  }

  if (
    rawLower.includes("invoice.dupinv2") ||
    (rawLower.includes("invoice number") && rawLower.includes("already exists"))
  ) {
    return {
      code: "INVOICE_ALREADY_EXISTS",
      message: "Factura duplicada",
    };
  }

  // ✅ robusto por texto: si aparece ReceiptReference o “remito”
  if (rawLower.includes("receiptreference") || rawLower.includes("remito")) {
    return {
      code:
        incomingCode !== "GENERIC_ERROR"
          ? incomingCode
          : "RECEIPT_REFERENCE_NOT_FOUND",
      message: "Sin remito",
    };
  }

  // 3) Default genérico
  return {
    code: incomingCode,
    message: appendIfsDetail(
      "No fue posible contabilizar la factura. Por favor, verifique que los datos sean correctos.",
      err
    ),
  };
}

// ─────────────────────────────────────────────
// CheckBalanceForPost – validar balance antes de contabilizar
// ─────────────────────────────────────────────
type CheckBalanceParams = {
  company: string;
  invoiceId: number;
  grossCurrAmount: number;
  netCurrAmount: number;
};

async function checkBalanceForPost(
  params: CheckBalanceParams
): Promise<boolean> {
  const { company, invoiceId, grossCurrAmount, netCurrAmount } = params;

  const path =
    `/ManualSupplierInvoiceHandling.svc/CheckBalanceForPost(` +
    `Company='${encodeURIComponent(company)}',` +
    `InvoiceId=${invoiceId},` +
    `AdvInv='FALSE',` +
    `GrossCurrAmount=${grossCurrAmount},` +
    `NetCurrAmount=${netCurrAmount}` +
    `)`;

  const resp = await ifsHttp.get(path, { validateStatus: () => true });

  logger.info(
    {
      company,
      ifsInvoiceId: invoiceId,
      status: resp.status,
      balanced: Boolean(resp.data?.value),
    },
    "IFS CheckBalanceForPost"
  );

  if (resp.status < 200 || resp.status >= 300) {
    throw new Error(
      `CheckBalanceForPost devolvió status ${resp.status} (body=${JSON.stringify(resp.data)})`
    );
  }

  return Boolean(resp.data?.value);
}

// ─────────────────────────────────────────────
// IdentityInvoiceInfoSet – ReportAndWithhold
// ─────────────────────────────────────────────
type IdentityInvoiceInfoParams = {
  company: string;
  identity: string;
};

async function getReportAndWithholdFromIFS(
  params: IdentityInvoiceInfoParams
): Promise<string | null> {
  const company = params.company.trim();
  const identity = params.identity.trim();

  if (!company || !identity) {
    logger.warn(
      { company, identity },
      "IFS IdentityInvoiceInfoSet – company/identity vacíos, se devuelve null"
    );
    return null;
  }

  const url =
    `/TaxWithholdingReportingHandling.svc/IdentityInvoiceInfoSet` +
    `?$filter=Company%20eq%20%27${company}%27` +
    `%20and%20Identity%20eq%20%27${identity}%27` +
    `%20and%20cast(PartyType,Edm.String)%20eq%20%27SUPPLIER%27`;

  const resp = await ifsHttp.get(url, { validateStatus: () => true });

  if (resp.status < 200 || resp.status >= 300) {
    logger.warn(
      { company, identity, status: resp.status },
      "IFS IdentityInvoiceInfoSet – status no 2xx, se asume null"
    );
    return null;
  }

  const arr = Array.isArray(resp.data?.value) ? resp.data.value : [];
  const first = arr[0];
  const reportAndWithhold: string | null =
    typeof first?.ReportAndWithhold === "string"
      ? first.ReportAndWithhold
      : null;

  logger.info(
    { company, identity, reportAndWithhold },
    "IFS IdentityInvoiceInfoSet – ReportAndWithhold"
  );

  return reportAndWithhold;
}

// ─────────────────────────────────────────────
// CompanyHandling.svc – Reference_CompanyInvoiceInfo
// ─────────────────────────────────────────────
type CompanyInvoiceInfo = {
  CImporteTolerDom?: number | string;
  CImporteTolerCurr?: number | string;
  CurrencyCode?: string;
  ToleranceCurrency?: string;
  [k: string]: any;
};

async function getCompanyInvoiceInfo(
  company: string
): Promise<CompanyInvoiceInfo | null> {
  const c = company.trim();
  if (!c) {
    logger.warn(
      { company: c },
      "IFS CompanyInvoiceInfo – company vacío, se devuelve null"
    );
    return null;
  }

  const url =
    `/CompanyHandling.svc/Reference_CompanyInvoiceInfo(` +
    `Company='${encodeURIComponent(c)}')`;

  const resp = await ifsHttp.get(url, { validateStatus: () => true });

  if (resp.status < 200 || resp.status >= 300) {
    logger.warn(
      { company: c, status: resp.status },
      "IFS CompanyInvoiceInfo – status no 2xx, se devuelve null"
    );
    return null;
  }

  logger.info(
    {
      company: c,
      tolDom: toNumber((resp.data as any)?.CImporteTolerDom),
      tolCurr: toNumber((resp.data as any)?.CImporteTolerCurr),
      currencyCode: String((resp.data as any)?.CurrencyCode ?? ""),
    },
    "IFS CompanyInvoiceInfo – tolerancias"
  );

  return resp.data as CompanyInvoiceInfo;
}

// ─────────────────────────────────────────────
// FLUJO DE BALANCEO con ManSuppInvoicePostingsArray
// ─────────────────────────────────────────────
type PostingRow = {
  CurrAmount?: number | string;
  [k: string]: any;
};

async function getManSuppInvoicePostingsArray(params: {
  company: string;
  invoiceId: number;
}): Promise<PostingRow[]> {
  const { company, invoiceId } = params;

  const url =
    `/ManualSupplierInvoiceHandling.svc/ManSuppInvoiceSet(` +
    `Company='${encodeURIComponent(company)}',` +
    `InvoiceId=${invoiceId})/ManSuppInvoicePostingsArray`;

  const resp = await ifsHttp.get(url, { validateStatus: () => true });

  if (resp.status < 200 || resp.status >= 300) {
    const err: any = new Error("ManSuppInvoicePostingsArray – error HTTP");
    err.status = resp.status;
    err.data = resp.data;
    throw err;
  }

  const arr = Array.isArray(resp.data?.value) ? resp.data.value : [];
  logger.info(
    { company, ifsInvoiceId: invoiceId, count: arr.length },
    "IFS ManSuppInvoicePostingsArray – filas"
  );

  return arr as PostingRow[];
}

async function createRoundingPostingLine(params: {
  objkey: string;
  header: IfsMappedInvoice;
  inv: XtractInvoice;
  roundingDiff: number;
  company: string;
  invoiceId: number;
}) {
  const { objkey, header, inv, roundingDiff, company, invoiceId } = params;

  const invCurrency = (
    header.Currency ||
    (inv as any).currency ||
    "ARS"
  ).toUpperCase();

  let postingJson = buildRoundingPostingBody({
    objkey,
    header,
    inv,
    diff: roundingDiff,
  });

  if (invCurrency === "ARS") {
    postingJson.CodeA = "40201007";
    postingJson.CodeB = "030201";
    postingJson.CodeC = "RESC";
  }

  postingJson.InvoiceId = String(invoiceId);
  delete (postingJson as any).OptionalCode;
  postingJson.NonDeductTaxCurrAmount = "0";

  const res = await sendAccountingPostingsMultipart({
    objkey,
    postingJson,
    extraLines: [],
    mode: "FINAL",
    company,
    invoiceId,
  });

  logger.info(
    {
      company,
      ifsInvoiceId: invoiceId,
      ok: res.ok,
      status: res.status,
      diff: roundingDiff,
      currency: invCurrency,
    },
    "BALANCE – Rounding posting"
  );

  if (!res.ok) {
    const err: any = new Error(
      `Rounding posting not OK (details=${res.okDetails})`
    );
    err.code = "ROUNDING_POSTING_FAILED";
    err.status = res.status;
    err.batchDetails = res.okDetails;
    err.batchRaw = res.data;
    err.objkey = objkey;
    throw err;
  }
}

async function applyBalanceFlowNoPO(params: {
  company: string;
  ifsInvoiceId: number;
  header: IfsMappedInvoice;
  inv: XtractInvoice;
  objkey: string;
  currencyCode: string;
  rateInfo?: { CurrRate?: number; DivFactor?: number } | null;
}) {
  const { company, ifsInvoiceId, header, inv, objkey, currencyCode, rateInfo } =
    params;

  logger.info({ company, ifsInvoiceId, currencyCode }, "BALANCE – start");

  const postings = await getManSuppInvoicePostingsArray({
    company,
    invoiceId: ifsInvoiceId,
  });

  if (!postings.length) {
    const err: any = new Error("ManSuppInvoicePostingsArray devolvió 0 filas");
    err.code = "BALANCE_NO_POSTINGS";
    throw err;
  }

  const sumCurrAmount = round2(
    postings.reduce((acc, row) => {
      const raw = row?.CurrAmount;
      const num = typeof raw === "string" ? Number(raw) : Number(raw ?? 0);
      return acc + (isNaN(num) ? 0 : num);
    }, 0)
  );

  const net = round2(toNumber((header as any).NetCurrAmount));
  const diff = round2(sumCurrAmount - net);

  logger.info(
    { company, ifsInvoiceId, sumCurrAmount, netCurrAmount: net, diff },
    "BALANCE – diff"
  );

  if (diff === 0) {
    logger.info({ company, ifsInvoiceId }, "BALANCE – already balanced");
    return;
  }

  const companyInfo = await getCompanyInvoiceInfo(company);
  if (!companyInfo) {
    const err: any = new Error(
      `No se pudo obtener Reference_CompanyInvoiceInfo para la compañía ${company}`
    );
    err.code = "BALANCE_COMPANY_INFO_NOT_FOUND";
    throw err;
  }

  const invCurr =
    (currencyCode || header.Currency || "").toUpperCase() || "ARS";
  const tolDom = round2(toNumber(companyInfo.CImporteTolerDom as any));
  const tolCurr = round2(toNumber(companyInfo.CImporteTolerCurr as any));

  let diffForCompare = diff;
  let tolerance = 0;

  if (
    invCurr === "ARS" ||
    invCurr === (companyInfo.CurrencyCode || "").toUpperCase()
  ) {
    diffForCompare = diff;
    tolerance = tolDom || tolCurr;
  } else {
    const currRate = Number(rateInfo?.CurrRate ?? 1);
    const divFactor = Number(rateInfo?.DivFactor ?? 1) || 1;
    const fx = currRate / divFactor;

    const diffInDom = round2(diff * fx);
    diffForCompare = diffInDom;
    tolerance = tolCurr || tolDom;
  }

  logger.info(
    { company, ifsInvoiceId, invCurr, diffForCompare, tolerance },
    "BALANCE – compare"
  );

  if (Math.abs(diffForCompare) > tolerance) {
    const err: any = new Error(
      `[BALANCE] Diferencia (${diffForCompare}) supera tolerancia (${tolerance}) para moneda ${invCurr}`
    );
    err.code = "BALANCE_DIFF_OUT_OF_TOLERANCE";
    throw err;
  }

  logger.info(
    { company, ifsInvoiceId, diff },
    "BALANCE – rounding within tolerance"
  );

  await createRoundingPostingLine({
    objkey,
    header,
    inv,
    roundingDiff: diff,
    company,
    invoiceId: ifsInvoiceId,
  });
}

// ─────────────────────────────────────────────
// helper para cancelar factura en IFS
// ─────────────────────────────────────────────
async function cancelInvoiceInIfsSafely(params: {
  company: string;
  identity: string;
  seriesId: string;
  invoiceNo: string;
  invoiceId: number;
  currency: string;
}) {
  const { company, identity, seriesId, invoiceNo, invoiceId, currency } =
    params;

  if (
    !company ||
    !identity ||
    !seriesId ||
    !invoiceNo ||
    !invoiceId ||
    !currency
  ) {
    logger.warn(
      { company, identity, seriesId, invoiceNo, invoiceId, currency },
      "CANCEL – faltan datos mínimos, se omite"
    );
    return;
  }

  try {
    const payload = {
      Company: company,
      Identity: identity,
      SeriesId: seriesId,
      InvoiceNo: invoiceNo,
      InvoiceId: invoiceId,
      Currency: currency,
      CopyMode: "FALSE",
      ShowVoucher: "TRUE",
    };

    const cancelNewResp = await cancelAndNewInvoiceVirtual(payload);
    const status1 = cancelNewResp.status;
    const objkey = (cancelNewResp.data as any)?.Objkey;

    logger.info(
      { company, ifsInvoiceId: invoiceId, status: status1, objkey },
      "CANCEL – step1 CancelAndNewInvoiceVirtualSet"
    );

    if (status1 < 200 || status1 >= 300 || !objkey) {
      logger.warn(
        { company, ifsInvoiceId: invoiceId, status: status1 },
        "CANCEL – no Objkey, se omite CancelInvoice"
      );
      return;
    }

    const cancelResp = await cancelInvoice({ Objkey: objkey });
    const status2 = cancelResp.status;

    logger.info(
      { company, ifsInvoiceId: invoiceId, status: status2, objkey },
      "CANCEL – step2 CancelInvoice"
    );
  } catch (e: any) {
    logger.error(
      {
        company,
        identity,
        seriesId,
        invoiceNo,
        invoiceId,
        currency,
        err: e?.message,
      },
      "CANCEL – error"
    );
  }
}

// ───────────── main use-case ─────────────
export async function submitInvoiceWithPerceptionsLinePostingAndPdfAndContabNoPO(
  input: Input
) {
  logger.info(
    { invoiceId: input.invoiceId },
    `${invTag(input.invoiceId)} START`
  );

  const inv = await getInvoiceById(input.invoiceId);

  // ✅ NUEVO: si no es factura (extras.type), se saltea y se marca como completed para que no reprocese
  const skipCheck = shouldSkipByType(inv as XtractInvoice);
  if (skipCheck.skip) {
    const type = normalizeXtractType((inv as any)?.extras?.type);
    const subtype = normalizeXtractType((inv as any)?.extras?.subtype);

    const msg = "Error por tipo de documento";

    logger.info(
      {
        invoiceId: input.invoiceId,
        type,
        subtype,
        reason: skipCheck.reason,
      },
      `${invTag(input.invoiceId)} SKIP by type`
    );

    // marcamos como completed para “sacarla del circuito”
    await putXtract(input.invoiceId, {
      accounted: "completed",
      message: msg,
      integration_response: { message: msg },
    });

    return {
      ok: true,
      skipped: true,
      invoiceId: input.invoiceId,
      flow: "SKIPPED_BY_TYPE",
      type,
      subtype,
      message: msg,
    };
  }

  const invoiceNoFromRules = rules.InvoiceNo(inv).InvoiceNo;

  const companyBase = determineCompany(inv, undefined, input.companyOverride);

  const identityFromAux = (inv.imputations?.auxiliar6 ?? "").toString().trim();
  const identityForLookup =
    identityFromAux !== "" ? identityFromAux : rules.Identity(inv).Identity;

  const ocRaw = getOcRaw(inv as XtractInvoice);
  const ocNormalized = normalizeOcNumber(ocRaw);
  const hasOC = Boolean(ocNormalized);

  let poRef: PurchaseOrderRef | null = null;

  if (hasOC) {
    logger.info(
      { invoiceId: input.invoiceId, oc: ocNormalized },
      `${invTag(input.invoiceId)} OC detected`
    );

    try {
      poRef = await getPurchaseOrderRefByOrderNo(ocNormalized);

      if (!poRef) {
        const errToThrow: any = new Error(
          `OC no encontrada en IFS (OrderNo=${ocNormalized})`
        );
        errToThrow.code = "PO_NOT_FOUND";
        throw errToThrow;
      }
    } catch (err: any) {
      const mapped = mapErrorToXtract(err);
      const msg = mapped.message;

      logger.error(
        {
          invoiceId: input.invoiceId,
          flow: "OC",
          errCode: String(err?.code ?? ""),
          mappedCode: mapped.code,
          raw: String(extractIfsErrorDeep(err)).slice(0, 300),
          message: String(msg).slice(0, 200),
          stage: "PO_LOOKUP",
        },
        `${invTag(input.invoiceId)} ERROR`
      );

      try {
        await putXtract(input.invoiceId, {
          accounted: "with_errors",
          message: msg,
          integration_response: {
            message: msg,
            code: mapped.code,
          },
        });
      } catch (putErr: any) {
        logger.error(
          { invoiceId: input.invoiceId, putErr: putErr?.message },
          `${invTag(input.invoiceId)} XTRACT PUT with_errors FAILED`
        );
      }

      const errToThrow: any = new Error(msg);
      errToThrow.code = mapped.code;
      errToThrow.xtract = { code: mapped.code, message: msg };
      errToThrow.cause = err;
      throw errToThrow;
    }

    logger.info(
      {
        invoiceId: input.invoiceId,
        oc: ocNormalized,
        poCompany: String(poRef?.Company ?? ""),
        poVendorNo: String(poRef?.VendorNo ?? ""),
        poCurrency: String(poRef?.CurrencyCode ?? ""),
      },
      `${invTag(input.invoiceId)} IFS PO ref`
    );
  } else {
    logger.info(
      { invoiceId: input.invoiceId },
      `${invTag(input.invoiceId)} NO OC`
    );
  }

  const effectiveCompany =
    (poRef?.Company && String(poRef.Company).trim()) || companyBase;

  const effectiveCurrency =
    (poRef?.CurrencyCode && String(poRef.CurrencyCode).trim()) ||
    inv.currency ||
    "ARS";

  const rate = await getLatestCurrencyRate({
    company: effectiveCompany,
    currencyCode: effectiveCurrency,
    date: inv.date,
  });

  logger.info(
    {
      invoiceId: input.invoiceId,
      company: effectiveCompany,
      currency: effectiveCurrency,
      rate: rate?.CurrRate,
      div: rate?.DivFactor,
      parallelRate: rate?.ParallelCurrRate,
      parallelDiv: rate?.ParallelDivFactor,
    },
    `${invTag(input.invoiceId)} FX rate`
  );

  let recipient: IfsInvoiceRecipient | null = null;

  if (hasOC && poRef?.Company && poRef?.VendorNo) {
    try {
      recipient = await getInvoiceRecipient({
        company: String(poRef.Company).trim(),
        supplierIdentity: String(poRef.VendorNo).trim(),
      });
      logger.info(
        {
          invoiceId: input.invoiceId,
          company: String(poRef.Company),
          identity: String(poRef.VendorNo),
          invoiceRecipient: recipient?.InvoiceRecipient ?? "",
          payTermId: recipient?.PayTermId ?? "",
        },
        `${invTag(input.invoiceId)} Recipient (OC)`
      );
    } catch (e: any) {
      logger.warn(
        {
          invoiceId: input.invoiceId,
          company: String(poRef.Company),
          identity: String(poRef.VendorNo),
          err: e?.message,
        },
        `${invTag(input.invoiceId)} Recipient (OC) failed → InvoiceRecipient vacío`
      );
      recipient = null;
    }
  } else {
    if (identityForLookup) {
      try {
        recipient = await getInvoiceRecipient({
          company: companyBase,
          supplierIdentity: identityForLookup,
        });
        logger.info(
          {
            invoiceId: input.invoiceId,
            company: companyBase,
            identity: identityForLookup,
            invoiceRecipient: recipient?.InvoiceRecipient ?? "",
            payTermId: recipient?.PayTermId ?? "",
          },
          `${invTag(input.invoiceId)} Recipient (NO OC)`
        );
      } catch (e: any) {
        logger.warn(
          {
            invoiceId: input.invoiceId,
            company: companyBase,
            identity: identityForLookup,
            err: e?.message,
          },
          `${invTag(input.invoiceId)} Recipient (NO OC) failed → InvoiceRecipient vacío`
        );
        recipient = null;
      }
    } else {
      recipient = null;
    }
  }

  const ivaPct =
    typeof input.ivaPctOverride === "number"
      ? input.ivaPctOverride
      : env.app.defaultIvaPct;

  const montoEsNeto =
    typeof input.montoEsNetoOverride === "boolean"
      ? input.montoEsNetoOverride
      : true;

  let header: IfsMappedInvoice;
  try {
    header = mapXtractToIFS({
      inv,
      rate,
      recipient,
      ivaPct,
      montoEsNeto,
      company: effectiveCompany,
      poRef: poRef as any,
    });
  } catch (err: any) {
    const mapped = mapErrorToXtract(err);
    const msg = mapped.message;

    logger.error(
      {
        invoiceId: input.invoiceId,
        flow: hasOC ? "OC" : "NO_OC",
        errCode: String(err?.code ?? ""),
        mappedCode: mapped.code,
        raw: String(extractIfsErrorDeep(err)).slice(0, 300),
        message: String(msg).slice(0, 200),
        stage: "MAP_HEADER",
      },
      `${invTag(input.invoiceId)} ERROR`
    );

    try {
      await putXtract(input.invoiceId, {
        accounted: "with_errors",
        message: msg,
        integration_response: {
          message: msg,
          code: mapped.code,
        },
      });
    } catch (putErr: any) {
      logger.error(
        { invoiceId: input.invoiceId, putErr: putErr?.message },
        `${invTag(input.invoiceId)} XTRACT PUT with_errors FAILED`
      );
    }

    const errToThrow: any = new Error(msg);
    errToThrow.code = mapped.code;
    errToThrow.xtract = { code: mapped.code, message: msg };
    errToThrow.cause = err;
    throw errToThrow;
  }

  if (hasOC && poRef && poRef.OrderNo && poRef.VendorNo) {
    const remitoRaw =
      (inv as any)?.extras?.remito ?? (inv as any)?.remito ?? "";
    const remito = String(remitoRaw ?? "").trim();

    const ocNormForNcf = ocNormalized;
    const vendorNoForNcf = String(poRef.VendorNo).trim();

    if (ocNormForNcf && remito && vendorNoForNcf) {
      header.NcfReference =
        `${ocNormForNcf} - ${remito} - ${vendorNoForNcf}`.slice(0, 40);
    }

    logger.info(
      { invoiceId: input.invoiceId, ncfReference: header.NcfReference },
      `${invTag(input.invoiceId)} NCF override`
    );
  }

  if (
    (!header.PayTermId || String(header.PayTermId).trim() === "") &&
    poRef?.PayTermId !== undefined &&
    poRef?.PayTermId !== null
  ) {
    header.PayTermId = String(poRef.PayTermId).trim();
  }
  if (!header.PayTermId || String(header.PayTermId).trim() === "") {
    const pt = (recipient?.PayTermId ?? "").toString().trim();
    if (pt) header.PayTermId = pt;
  }

  const payTermDays = extractPayTermDays(header.PayTermId);
  if (payTermDays > 0) {
    const baseDueDate = String(header.DueDate ?? "").trim() || todayIsoDate();
    header.DueDate = addDaysToIsoDate(baseDueDate, payTermDays);
  }

  const aux4Raw = String(inv?.imputations?.auxiliar4 ?? "").trim();
  const aux4Norm = norm(aux4Raw);
  const isCompInt = aux4Norm.startsWith("COMPINT");

  logger.info(
    {
      invoiceId: input.invoiceId,
      flow: hasOC ? "OC" : "NO_OC",
      company: header.Company || effectiveCompany,
      identity: String(header.Identity ?? "").trim(),
      seriesId: header.SeriesId,
      invoiceNo: header.InvoiceNo,
      currency: header.Currency,
      payTermId: header.PayTermId,
      dueDate: header.DueDate,
      isCompInt,
      oc: hasOC ? ocNormalized : "",
      ncf: (header as any).NcfReference ?? "",
    },
    `${invTag(input.invoiceId)} Header ready`
  );

  let isWithholdBlocked = false;
  try {
    const rep = await getReportAndWithholdFromIFS({
      company: (header.Company || effectiveCompany || "").toString(),
      identity: (header.Identity || identityForLookup || "").toString(),
    });
    isWithholdBlocked = rep === "Blocked";
  } catch (e: any) {
    logger.warn(
      {
        invoiceId: input.invoiceId,
        company: header.Company || effectiveCompany,
        identity: header.Identity || identityForLookup,
        err: e?.message,
      },
      `${invTag(input.invoiceId)} ReportAndWithhold check failed → assume not blocked`
    );
    isWithholdBlocked = false;
  }

  logger.info(
    { invoiceId: input.invoiceId, isWithholdBlocked },
    `${invTag(input.invoiceId)} ReportAndWithhold`
  );

  let objkey = "";
  let lineObjkey: string | null = null;
  let invoiceIdValue = "";

  const headerGross =
    (header as any).InvGrossCurrAmt ??
    (header as any).GrossCurrAmount ??
    toNumber(header.InvActualNetCurrAmt) + toNumber(header.InvVatCurrAmt);

  let finalFlow: "OC" | "NO_OC" = hasOC ? "OC" : "NO_OC";
  let finalOk = false;
  let finalMsg = "";
  let finalXtractAccounted: "completed" | "with_errors" | "" = "";

  try {
    const { objkey: ok, status: postStatus } =
      await createVirtualInvoice(header);
    objkey = ok;

    logger.info(
      { invoiceId: input.invoiceId, status: postStatus, objkey },
      `${invTag(input.invoiceId)} IFS createVirtualInvoice`
    );

    const { status: patchStatus } = await updateVirtualInvoice(objkey, header);
    logger.info(
      { invoiceId: input.invoiceId, status: patchStatus, objkey },
      `${invTag(input.invoiceId)} IFS updateVirtualInvoice`
    );

    const taxesArr = Array.isArray((inv as any).taxes)
      ? (inv as any).taxes
      : [];
    const {
      code: resolvedVatCode,
      pct: resolvedVatPct,
      amount: resolvedVatAmount,
    } = resolveVatFromXtractTaxes(taxesArr);

    const optionalVatCode = isCompInt ? "IMPTR" : resolvedVatCode || "IVA_CF0";

    let netForLine = toNumber(header.NetCurrAmount);
    let vatCodeForLine = resolvedVatCode;
    let vatPctForLine = resolvedVatPct;
    let vatAmountForLine = resolvedVatAmount;
    let totalTaxForLine = resolvedVatAmount;

    if (isCompInt) {
      vatCodeForLine = "IMPTR";
      vatPctForLine = 0;
      vatAmountForLine = 0;
      totalTaxForLine = 0;
      netForLine = toNumber(headerGross);
    }

    const compForDesc = String(header.Company || effectiveCompany || "").trim();

    const baseLinePayload: IfsInvoiceLine = buildIfsInvoiceLine(
      objkey,
      header,
      {
        vatCode: vatCodeForLine,
        vatPercentage: vatPctForLine,
        vatAmountOverride: vatAmountForLine,
        totalTaxAmountOverride: totalTaxForLine,
        netAmountOverride: netForLine,
        description: isCompInt
          ? `COMPINT ${compForDesc || ""} - línea única IMPTR (monto total)`
          : vatPctForLine
            ? `Línea base percepciones (IVA ${vatPctForLine}%)`
            : "Línea base percepciones (IVA 0%)",
        hasOC,
        cpurchaseTypeFromAux8: String(inv?.imputations?.auxiliar8 ?? "").trim(),
        withholdBlocked: isWithholdBlocked,
      }
    );

    const rLine = await createVirtualInvoiceItem(objkey, baseLinePayload);
    lineObjkey = (rLine as any)?.lineObjkey ?? null;

    logger.info(
      {
        invoiceId: input.invoiceId,
        status: rLine.status,
        lineObjkey,
        vatCodeForLine,
        vatPctForLine,
        netForLine,
        isCompInt,
      },
      `${invTag(input.invoiceId)} IFS create line`
    );

    if (!lineObjkey) {
      throw new Error(
        "No se obtuvo Objkey de la línea base (requerido para SourceLines)."
      );
    }

    if (!isCompInt) {
      const perceptions: PerceptionItem[] = buildPerceptions(
        inv as XtractInvoice
      );
      if (perceptions.length > 0) {
        const srcResp = await createSourceLineForItem({
          SourceObjkey: lineObjkey,
          CalcBase: "NET_BASE",
          PackageName: "MAN_SUPP_INVOICE_API",
        });
        const srcLineObjkey = (srcResp as any)?.objkey ?? null;
        if (!srcLineObjkey)
          throw new Error("No se obtuvo Objkey del SourceLine.");

        for (const p of perceptions) {
          const taxItem = buildRequiredTaxItemPayload({
            header,
            lineObjkey,
            srcLineObjkey,
            p,
          });
          await postTaxItemToSourceLine(srcLineObjkey, taxItem);
        }
        await saveSourceLineTaxItems(srcLineObjkey);

        logger.info(
          { invoiceId: input.invoiceId, count: perceptions.length },
          `${invTag(input.invoiceId)} Percepciones guardadas`
        );
      } else {
        logger.info(
          { invoiceId: input.invoiceId },
          `${invTag(input.invoiceId)} Percepciones: 0`
        );
      }
    } else {
      logger.info(
        { invoiceId: input.invoiceId },
        `${invTag(input.invoiceId)} Percepciones omitidas (COMPINT*)`
      );
    }

    // ─────────────────────────────────────────────────────────────
    // BRANCHING
    // ─────────────────────────────────────────────────────────────
    if (hasOC) {
      finalFlow = "OC";

      const rFinish = await finishInvoice({
        Objkey: objkey,
        Identity: String(header.Identity ?? "").trim(),
        UpdateHeader: false,
        IsZeroInv: false,
      });
      invoiceIdValue = String(rFinish?.data?.value ?? "").trim();

      logger.info(
        {
          invoiceId: input.invoiceId,
          status: rFinish.status,
          ifsInvoiceId: invoiceIdValue,
        },
        `${invTag(input.invoiceId)} IFS finish (OC)`
      );

      if (!invoiceIdValue) {
        const e: any = new Error(
          "No se obtuvo el InvoiceId (value) del finishInvoice."
        );
        e.code = "FINISH_INVOICE_FAILED";
        e.cause = rFinish;
        throw e;
      }

      try {
        const ocResult = await runOcMatchingFlow({
          header,
          inv,
          invoiceIdValue: Number(invoiceIdValue),
        });

        logger.info(
          {
            invoiceId: input.invoiceId,
            ifsInvoiceId: invoiceIdValue,
            matched: ocResult.matched,
          },
          `${invTag(input.invoiceId)} OC matching`
        );
      } catch (e: any) {
        const m = String(e?.message ?? "").trim();
        const c = String(e?.code ?? "").trim();

        // ✅ NUEVO: cualquier OC_* → preset SIEMPRE (para que nunca caiga al genérico)
        if (c.startsWith("OC_")) {
          const errToThrow: any = new Error(m || "Error en conciliación por OC");
          errToThrow.code = c;
          errToThrow.xtract = { code: c, message: errToThrow.message };
          errToThrow.cause = e;
          throw errToThrow;
        }

        if (m.startsWith("Coincide Remito,")) {
          const errToThrow: any = new Error(m);
          errToThrow.code = inferCodeFromBusinessMessage(m);
          errToThrow.xtract = { code: errToThrow.code, message: m };
          errToThrow.cause = e;
          throw errToThrow;
        }

        if (
          c === "RECEIPT_REFERENCE_NOT_FOUND" ||
          c === "RECEIPT_REFERENCE_ERROR" ||
          m === "Sin remito" ||
          m === "Error en el remito de la factura"
        ) {
          const errToThrow: any = new Error("Sin remito");
          errToThrow.code = "RECEIPT_REFERENCE_NOT_FOUND";
          errToThrow.xtract = {
            code: "RECEIPT_REFERENCE_NOT_FOUND",
            message: "Sin remito",
          };
          errToThrow.cause = e;
          throw errToThrow;
        }

        // ✅ 2) Normalización SOLO para el caso real de NO_MATCHING_LINES
        if (c === "NO_MATCHING_LINES") {
          const normalizedMsg = "La factura no tiene OC para conciliar";
          const errToThrow: any = new Error(normalizedMsg);
          errToThrow.code = "NO_MATCHING_LINES";
          errToThrow.xtract = {
            code: "NO_MATCHING_LINES",
            message: normalizedMsg,
          };
          errToThrow.cause = e;
          throw errToThrow;
        }

        // ✅ 3) Si viene “Coincide Remito,” lo seguimos respetando igual
        if (m.startsWith("Coincide Remito,")) {
          const errToThrow: any = new Error(m);
          errToThrow.code = inferCodeFromBusinessMessage(m);
          errToThrow.xtract = { code: errToThrow.code, message: m };
          errToThrow.cause = e;
          throw errToThrow;
        }

        throw e;
      }

      const { url: fileUrl, filename } = await getInvoiceFileUrl(input.invoiceId);
      if (!fileUrl || !filename)
        throw new Error("No se obtuvo url/filename desde Xtract file_url.");

      const docKeys = await createAndConnectDocument({
        LuName: "ManSuppInvoice",
        KeyRef: `COMPANY=${header.Company || effectiveCompany}^INVOICE_ID=${invoiceIdValue}^`,
        DocClass: "INVOICE",
        DocNo: null,
        DocSheet: null,
        DocRev: null,
        DocTitle: filename,
        FormatSize: null,
        CreateFileRef: "TRUE",
      });

      const { ContextDocClass, ContextDocNo, ContextDocSheet, ContextDocRev } =
        docKeys || {};
      if (!ContextDocClass || !ContextDocNo || !ContextDocSheet || !ContextDocRev) {
        throw new Error("CreateAndConnect no devolvió DocKeys completos.");
      }

      const pdfResp = await axios.get<ArrayBuffer>(fileUrl, {
        responseType: "arraybuffer",
        timeout: 120000,
      });

      await uploadOriginalFileData({
        docClass: ContextDocClass,
        docNo: ContextDocNo,
        docSheet: ContextDocSheet,
        docRev: ContextDocRev,
        filename,
        fileBuffer: Buffer.from(pdfResp.data),
      });

      logger.info(
        { invoiceId: input.invoiceId, ifsInvoiceId: invoiceIdValue },
        `${invTag(input.invoiceId)} PDF uploaded (OC)`
      );

      const grossForCheckOC = toNumber(headerGross);
      const netForCheckOC = toNumber(header.NetCurrAmount);

      let isBalancedOC = await checkBalanceForPost({
        company: header.Company || effectiveCompany,
        invoiceId: Number(invoiceIdValue),
        grossCurrAmount: grossForCheckOC,
        netCurrAmount: netForCheckOC,
      });

      if (!isBalancedOC) {
        logger.warn(
          { invoiceId: input.invoiceId, ifsInvoiceId: invoiceIdValue },
          `${invTag(input.invoiceId)} Unbalanced → try rounding (OC)`
        );

        await applyBalanceFlowNoPO({
          company: header.Company || effectiveCompany,
          ifsInvoiceId: Number(invoiceIdValue),
          header,
          inv: inv as XtractInvoice,
          objkey,
          currencyCode: header.Currency || effectiveCurrency,
          rateInfo: rate,
        });

        isBalancedOC = await checkBalanceForPost({
          company: header.Company || effectiveCompany,
          invoiceId: Number(invoiceIdValue),
          grossCurrAmount: grossForCheckOC,
          netCurrAmount: netForCheckOC,
        });

        if (!isBalancedOC) {
          const err: any = new Error("Factura mal balanceada - con saldo");
          err.code = "UNBALANCED_INVOICE";
          throw err;
        }
      }

      const invoiceNoForContabOC = isCompInt ? "" : (header.InvoiceNo ?? "");
      const contabPayloadOC = {
        Company: header.Company || effectiveCompany,
        InvoiceId: Number(invoiceIdValue),
        Identity: String(header.Identity ?? "").trim(),
        SeriesId: header.SeriesId ?? null,
        InvoiceNo: invoiceNoForContabOC || "",
        VoucherDate: todayIsoDate(),
      };

      logger.info(
        { invoiceId: input.invoiceId, ifsInvoiceId: invoiceIdValue },
        `${invTag(input.invoiceId)} CONTAB start (OC)`
      );

      const contabResOC = await contabilizarInvoice(contabPayloadOC);

      logger.info(
        {
          invoiceId: input.invoiceId,
          ifsInvoiceId: invoiceIdValue,
          status: contabResOC.status,
        },
        `${invTag(input.invoiceId)} CONTAB response (OC)`
      );

      const okOC = contabResOC.status >= 200 && contabResOC.status < 300;

      if (okOC) {
        const successMsg = "Contabilizada";
        await putXtract(input.invoiceId, {
          accounted: "completed",
          message: successMsg,
          integration_response: { message: successMsg },
        });

        finalOk = true;
        finalMsg = successMsg;
        finalXtractAccounted = "completed";
      } else {
        const raw2 = extractIfsErrorDeep(contabResOC);
        const e: any = new Error(raw2 || "Contabilización IFS fallida (OC)");
        e.code = "CONTAB_FAILED";
        e.cause = contabResOC;
        throw e;
      }

      logger.info(
        {
          invoiceId: input.invoiceId,
          flow: "OC",
          ok: finalOk,
          ifsInvoiceId: invoiceIdValue,
          xtractAccounted: finalXtractAccounted,
          message: String(finalMsg).slice(0, 140),
        },
        `${invTag(input.invoiceId)} SUMMARY`
      );

      return {
        ok: true,
        invoiceId: input.invoiceId,
        invoiceNo: invoiceNoFromRules,
        identity: String(header.Identity ?? "").trim(),
        objkey,
        invoiceIdValue,
        contabStatus: contabResOC.status,
        xtractAccounted: "completed",
        flow: "OC",
      };
    }

    // ========= FLUJO SIN OC =========
    finalFlow = "NO_OC";

    const productsArr: any[] = Array.isArray((inv as any).products)
      ? (inv as any).products
      : [];

    const postingsResults: Array<{
      index: number;
      status: number;
      ok: boolean;
      okDetails: string;
    }> = [];

    try {
      if (productsArr.length > 0) {
        for (let idx = 0; idx < productsArr.length; idx++) {
          const prod = productsArr[idx];
          const amountNum = toNumber(prod?.amount ?? prod?.unit_amount ?? 0);

          if (!amountNum) {
            logger.warn(
              { invoiceId: input.invoiceId, idx, productId: prod?.id },
              `${invTag(input.invoiceId)} POSTINGS skip (amount 0/invalid)`
            );
            continue;
          }

          const impsForProd =
            prod?.imputations && Object.keys(prod.imputations).length > 0
              ? prod.imputations
              : ((inv as any).imputations ??
                (inv as any)?.provider?.imputations ??
                {});

          const postingJson = buildAccountingPostingBody({
            objkey,
            header,
            inv,
            optionalVatCode: optionalVatCode,
            itemAmount: amountNum,
            itemImputations: impsForProd,
            lineRef: String(idx + 1),
          });

          const res = await sendAccountingPostingsMultipart({
            objkey,
            postingJson,
            extraLines: [],
          });

          postingsResults.push({
            index: idx,
            status: res.status ?? 0,
            ok: res.ok,
            okDetails: res.okDetails ?? "",
          });

          if (!res.ok) {
            const err: any = new Error(
              `Batch postings not OK for item #${idx + 1} (details=${res.okDetails})`
            );
            err.code = "ACCOUNTING_INFO_MISSING";
            err.status = res.status;
            err.batchDetails = res.okDetails;
            err.batchRaw = res.data;
            err.objkey = objkey;
            err.itemIndex = idx;
            throw err;
          }
        }

        if (postingsResults.length === 0) {
          const err: any = new Error(
            "No se generó ninguna línea de postings a partir de los productos."
          );
          err.code = "ACCOUNTING_INFO_MISSING";
          throw err;
        }
      } else {
        const postingJson = buildAccountingPostingBody({
          objkey,
          header,
          inv,
          optionalVatCode: optionalVatCode,
        });

        const res = await sendAccountingPostingsMultipart({
          objkey,
          postingJson,
          extraLines: [],
        });

        postingsResults.push({
          index: 0,
          status: res.status ?? 0,
          ok: res.ok,
          okDetails: res.okDetails ?? "",
        });

        if (!res.ok) {
          const err: any = new Error(`Batch postings not OK (details=${res.okDetails})`);
          err.code = "ACCOUNTING_INFO_MISSING";
          err.status = res.status;
          err.batchDetails = res.okDetails;
          err.batchRaw = res.data;
          err.objkey = objkey;
          throw err;
        }
      }
    } catch (e: any) {
      logger.warn(
        {
          invoiceId: input.invoiceId,
          objkey,
          errCode: e?.code,
          err: e?.message,
        },
        `${invTag(input.invoiceId)} POSTINGS failed`
      );

      const errToThrow: any = new Error("Error de imputación");
      errToThrow.code = "ACCOUNTING_INFO_MISSING";
      errToThrow.cause = e;
      errToThrow.xtract = {
        code: "ACCOUNTING_INFO_MISSING",
        message: "Error de imputación",
      };
      throw errToThrow;
    }

    const lastPosting = postingsResults[postingsResults.length - 1];
    const postingsStatus = lastPosting?.status ?? 0;

    logger.info(
      {
        invoiceId: input.invoiceId,
        postingsCount: postingsResults.length,
        postingsStatus,
      },
      `${invTag(input.invoiceId)} POSTINGS OK`
    );

    const rFinish1 = await finishInvoice({
      Objkey: objkey,
      Identity: String(header.Identity ?? "").trim(),
      UpdateHeader: false,
      IsZeroInv: false,
    });
    invoiceIdValue = String(rFinish1?.data?.value ?? "").trim();

    logger.info(
      {
        invoiceId: input.invoiceId,
        status: rFinish1.status,
        ifsInvoiceId: invoiceIdValue,
      },
      `${invTag(input.invoiceId)} IFS finish (NO_OC)`
    );
    if (!invoiceIdValue) {
      const e: any = new Error(
        "No se obtuvo el InvoiceId (value) del finishInvoice."
      );
      e.code = "FINISH_INVOICE_FAILED";
      e.cause = rFinish1;
      throw e;
    }

    const { url: fileUrl, filename } = await getInvoiceFileUrl(input.invoiceId);
    if (!fileUrl || !filename)
      throw new Error("No se obtuvo url/filename desde Xtract file_url.");

    const docKeys = await createAndConnectDocument({
      LuName: "ManSuppInvoice",
      KeyRef: `COMPANY=${header.Company || effectiveCompany}^INVOICE_ID=${invoiceIdValue}^`,
      DocClass: "INVOICE",
      DocNo: null,
      DocSheet: null,
      DocRev: null,
      DocTitle: filename,
      FormatSize: null,
      CreateFileRef: "TRUE",
    });
    const { ContextDocClass, ContextDocNo, ContextDocSheet, ContextDocRev } =
      docKeys || {};
    if (!ContextDocClass || !ContextDocNo || !ContextDocSheet || !ContextDocRev) {
      throw new Error("CreateAndConnect no devolvió DocKeys completos.");
    }

    const pdfResp = await axios.get<ArrayBuffer>(fileUrl, {
      responseType: "arraybuffer",
      timeout: 120000,
    });

    await uploadOriginalFileData({
      docClass: ContextDocClass,
      docNo: ContextDocNo,
      docSheet: ContextDocSheet,
      docRev: ContextDocRev,
      filename,
      fileBuffer: Buffer.from(pdfResp.data),
    });

    logger.info(
      { invoiceId: input.invoiceId, ifsInvoiceId: invoiceIdValue },
      `${invTag(input.invoiceId)} PDF uploaded (NO_OC)`
    );

    const grossForCheck = toNumber(headerGross);
    const netForCheck = toNumber(header.NetCurrAmount);

    let isBalanced = await checkBalanceForPost({
      company: header.Company || effectiveCompany,
      invoiceId: Number(invoiceIdValue),
      grossCurrAmount: grossForCheck,
      netCurrAmount: netForCheck,
    });

    if (!isBalanced) {
      logger.warn(
        { invoiceId: input.invoiceId, ifsInvoiceId: invoiceIdValue },
        `${invTag(input.invoiceId)} Unbalanced → try rounding (NO_OC)`
      );

      await applyBalanceFlowNoPO({
        company: header.Company || effectiveCompany,
        ifsInvoiceId: Number(invoiceIdValue),
        header,
        inv: inv as XtractInvoice,
        objkey,
        currencyCode: header.Currency || effectiveCurrency,
        rateInfo: rate,
      });

      isBalanced = await checkBalanceForPost({
        company: header.Company || effectiveCompany,
        invoiceId: Number(invoiceIdValue),
        grossCurrAmount: grossForCheck,
        netCurrAmount: netForCheck,
      });

      if (!isBalanced) {
        const err: any = new Error("Factura mal balanceada - con saldo");
        err.code = "UNBALANCED_INVOICE";
        throw err;
      }
    }

    logger.info(
      { invoiceId: input.invoiceId, ifsInvoiceId: invoiceIdValue },
      `${invTag(input.invoiceId)} CONTAB start (NO_OC)`
    );

    const invoiceNoForContab = isCompInt ? "" : (header.InvoiceNo ?? "");
    const contabRes = await contabilizarInvoice({
      Company: header.Company || effectiveCompany,
      InvoiceId: Number(invoiceIdValue),
      Identity: String(header.Identity ?? "").trim(),
      SeriesId: header.SeriesId ?? null,
      InvoiceNo: invoiceNoForContab || "",
      VoucherDate: todayIsoDate(),
    });

    logger.info(
      {
        invoiceId: input.invoiceId,
        ifsInvoiceId: invoiceIdValue,
        status: contabRes.status,
      },
      `${invTag(input.invoiceId)} CONTAB response (NO_OC)`
    );

    const isOk = contabRes.status >= 200 && contabRes.status < 300;

    if (isOk) {
      const successMsg = "Contabilizada";
      await putXtract(input.invoiceId, {
        accounted: "completed",
        message: successMsg,
        integration_response: { message: successMsg },
      });

      finalOk = true;
      finalMsg = successMsg;
      finalXtractAccounted = "completed";
    } else {
      const raw3 = extractIfsErrorDeep(contabRes);
      const e: any = new Error(raw3 || "Contabilización IFS fallida");
      e.code = "CONTAB_FAILED";
      e.cause = contabRes;
      throw e;
    }

    logger.info(
      {
        invoiceId: input.invoiceId,
        flow: "NO_OC",
        ok: finalOk,
        ifsInvoiceId: invoiceIdValue,
        xtractAccounted: finalXtractAccounted,
        message: String(finalMsg).slice(0, 140),
      },
      `${invTag(input.invoiceId)} SUMMARY`
    );

    return {
      ok: true,
      invoiceId: input.invoiceId,
      invoiceNo: invoiceNoFromRules,
      identity: String(header.Identity ?? "").trim(),
      objkey,
      invoiceIdValue,
      contabStatus: contabRes.status,
      xtractAccounted: "completed",
      flow: "NO_OC",
    };
  } catch (err: any) {
    const mapped = mapErrorToXtract(err);
    const msg = mapped.message;
    const rawErrLower = String(extractIfsErrorDeep(err) || "").toLowerCase();
    const shouldCompleteAsDuplicate =
      mapped.code === "INVOICE_ALREADY_EXISTS" ||
      rawErrLower.includes("invoice.dupinv2") ||
      (rawErrLower.includes("invoice number") &&
        rawErrLower.includes("already exists"));

    logger.error(
      {
        invoiceId: input.invoiceId,
        flow: finalFlow,
        objkey,
        ifsInvoiceId: invoiceIdValue,
        errCode: String(err?.code ?? ""),
        mappedCode: mapped.code,
        raw: String(extractIfsErrorDeep(err)).slice(0, 300),
        message: String(msg).slice(0, 200),
        xtractPreset: getXtractPreset(err) ? true : false,
      },
      `${invTag(input.invoiceId)} ERROR`
    );

    if (mapped.code === "INVOICE_ALREADY_EXISTS") {
      const successMsg = "Contabilizada";
      try {
        await putXtract(input.invoiceId, {
          accounted: "completed",
          message: successMsg,
          integration_response: {
            message: successMsg,
            code: mapped.code,
            detail: msg,
    // Duplicada en IFS: se marca completed en Xtract para sacarla del reproceso.
    if (shouldCompleteAsDuplicate) {
      const duplicatedMsg = "Contabilizada";
      try {
        await putXtract(input.invoiceId, {
          accounted: "completed",
          message: duplicatedMsg,
          integration_response: {
            message: duplicatedMsg,
            code: "INVOICE_ALREADY_EXISTS",
          },
        });

        logger.info(
          {
            invoiceId: input.invoiceId,
            flow: finalFlow,
            ok: true,
            duplicate: true,
            ifsInvoiceId: invoiceIdValue,
            xtractAccounted: "completed",
            message: successMsg,
          },
          `${invTag(input.invoiceId)} SUMMARY (duplicate treated as completed)`
        );
      } catch (putErr: any) {
        logger.error(
          { invoiceId: input.invoiceId, putErr: putErr?.message },
          `${invTag(input.invoiceId)} XTRACT PUT completed (duplicate) FAILED`
        );
      }

      return {
        ok: true,
        invoiceId: input.invoiceId,
        invoiceNo: invoiceNoFromRules,
        identity: String(header.Identity ?? "").trim(),
        objkey,
        invoiceIdValue,
        contabStatus: 0,
        xtractAccounted: "completed",
        flow: finalFlow,
      };
            ifsInvoiceId: invoiceIdValue,
            xtractAccounted: "completed",
            message: duplicatedMsg,
            mappedCode: mapped.code,
          },
          `${invTag(input.invoiceId)} SUMMARY`
        );

        return {
          ok: true,
          invoiceId: input.invoiceId,
          invoiceNo: invoiceNoFromRules,
          identity: String(header.Identity ?? "").trim(),
          objkey,
          invoiceIdValue,
          xtractAccounted: "completed" as const,
          flow: (finalFlow || "NO_OC") as "OC" | "NO_OC",
        };
      } catch (putErr: any) {
        logger.error(
          { invoiceId: input.invoiceId, putErr: putErr?.message },
          `${invTag(input.invoiceId)} XTRACT PUT completed FAILED`
        );
        throw err;
      }
    }

    // ✅ Flujo de cancelación en IFS
    if (invoiceIdValue) {
      const companyForCancel = (header.Company || effectiveCompany || "")
        .toString()
        .trim();
      const identityForCancel = (header.Identity || identityForLookup || "")
        .toString()
        .trim();
      const seriesForCancel = (header.SeriesId || "FAP").toString().trim();
      const invoiceNoForCancel = (header.InvoiceNo || invoiceNoFromRules || "")
        .toString()
        .trim();
      const currencyForCancel = (
        header.Currency ||
        effectiveCurrency ||
        (inv as any).currency ||
        "ARS"
      )
        .toString()
        .trim();

      logger.info(
        { invoiceId: input.invoiceId, ifsInvoiceId: invoiceIdValue },
        `${invTag(input.invoiceId)} CANCEL start`
      );

      await cancelInvoiceInIfsSafely({
        company: companyForCancel,
        identity: identityForCancel,
        seriesId: seriesForCancel,
        invoiceNo: invoiceNoForCancel,
        invoiceId: Number(invoiceIdValue),
        currency: currencyForCancel,
      });

      logger.info(
        { invoiceId: input.invoiceId, ifsInvoiceId: invoiceIdValue },
        `${invTag(input.invoiceId)} CANCEL done`
      );
    } else {
      logger.info(
        { invoiceId: input.invoiceId },
        `${invTag(input.invoiceId)} CANCEL skipped (no IFS InvoiceId)`
      );
    }

    // ✅ PUT Xtract (error) — SIEMPRE con mapped.code/message
    try {
      await putXtract(input.invoiceId, {
        accounted: "with_errors",
        message: msg,
        integration_response: {
          message: msg,
          code: mapped.code,
        },
      });

      logger.info(
        {
          invoiceId: input.invoiceId,
          flow: finalFlow,
          ok: false,
          ifsInvoiceId: invoiceIdValue,
          xtractAccounted: "with_errors",
          message: String(msg).slice(0, 140),
        },
        `${invTag(input.invoiceId)} SUMMARY`
      );
    } catch (putErr: any) {
      logger.error(
        { invoiceId: input.invoiceId, putErr: putErr?.message },
        `${invTag(input.invoiceId)} XTRACT PUT with_errors FAILED`
      );
    }

    throw err;
  }
}
