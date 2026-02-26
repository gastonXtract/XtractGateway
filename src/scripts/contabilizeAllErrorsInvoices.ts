import { loadEncryptedEnv } from "../config/loadEnv.js";
loadEncryptedEnv(); // ✅ IMPORTANT: cada proceso Node debe cargar el .env cifrado

import axios from "axios";
import { env } from "../config/env.js";

type XtractInvoice = { id: number };

type XtractInvoiceListResponse = {
  data: XtractInvoice[];
  current_page: number;
  per_page: number;
  total_pages: number;
  total_elements: number;
};

const XTRACT_BASE_URL = env.xtract.baseUrl; // ej: https://api.xtract.app/api/v1
const XTRACT_TOKEN = env.xtract.token ?? "";

const GATEWAY_BASE_URL = "http://localhost:3000";

// ✅ with_errors
const ACCOUNTED_FILTER = ["with_errors"] as const;

// ✅ type
const XTRACT_TYPE_FILTER = "factura" as const;

// ✅ approval_status (repetido)
const APPROVAL_STATUS_FILTER = ["unassigned", "approval_pending"] as const;

// Bloque lógico (cuántas facturas juntás)
const CHUNK_SIZE = 200;

// ✅ Sub-lote real por request al gateway (esto evita timeouts)
const REQUEST_BATCH_SIZE = 25;

// ✅ Timeout por request al gateway (30 min)
const GATEWAY_TIMEOUT_MS = 1000 * 60 * 30;

// ✅ Pausa entre requests (evita saturar)
const PAUSE_BETWEEN_REQUESTS_MS = 1_000;

// ✅ retries ante timeouts / resets
const MAX_RETRIES = 3;

function wait(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

function chunkArray<T>(arr: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < arr.length; i += size) chunks.push(arr.slice(i, i + size));
  return chunks;
}

function isRetryableAxiosError(err: any): boolean {
  if (!axios.isAxiosError(err)) return false;

  const code = String(err.code ?? "");
  if (["ECONNABORTED", "ETIMEDOUT", "ECONNRESET", "EPIPE", "ENOTFOUND"].includes(code)) {
    return true;
  }

  const status = err.response?.status;
  if (status && status >= 500) return true;

  return false;
}

async function fetchInvoicesPage(page: number): Promise<XtractInvoiceListResponse> {
  if (!XTRACT_BASE_URL) throw new Error("env.xtract.baseUrl no está definido.");

  const url = `${XTRACT_BASE_URL.replace(/\/+$/, "")}/invoices`;

  const response = await axios.get<XtractInvoiceListResponse>(url, {
    params: {
      "accounted[]": ACCOUNTED_FILTER,
      "approval_status[]": APPROVAL_STATUS_FILTER,
      type: XTRACT_TYPE_FILTER,
      page,
    },
    headers: {
      Authorization: `Bearer ${XTRACT_TOKEN}`,
      "Content-Type": "application/json",
    },
    timeout: 30_000,
  });

  return response.data;
}

async function collectAllInvoiceIds(): Promise<number[]> {
  const allIds: number[] = [];

  console.log(
    "🔎 Obteniendo facturas de Xtract (type=factura, accounted=with_errors, approval_status=unassigned|approval_pending)..."
  );

  const firstPage = await fetchInvoicesPage(1);
  allIds.push(...firstPage.data.map((inv) => inv.id));

  console.log(`📄 Página 1: ${firstPage.data.length} facturas. Total de páginas: ${firstPage.total_pages}`);

  for (let page = firstPage.current_page + 1; page <= firstPage.total_pages; page++) {
    const pageData = await fetchInvoicesPage(page);
    const pageIds = pageData.data.map((inv) => inv.id);
    allIds.push(...pageIds);

    console.log(`📄 Página ${page}: ${pageIds.length} facturas. Acumuladas: ${allIds.length}`);
  }

  console.log(`✅ Total de facturas encontradas: ${allIds.length}`);
  return allIds;
}

async function callContabilizeEndpoint(invoiceIds: number[]): Promise<void> {
  const url = `${GATEWAY_BASE_URL.replace(/\/+$/, "")}/invoices/ifs/contabilize-invoice`;
  const body = { Invoices: invoiceIds };

  console.log(`🚀 POST ${url} → ${invoiceIds.length} facturas`);

  const response = await axios.post(url, body, {
    headers: { "Content-Type": "application/json" },
    timeout: GATEWAY_TIMEOUT_MS,
  });

  console.log("📥 Respuesta:", response.status, response.statusText);
  console.dir(response.data, { depth: 4 });
}

async function callWithRetry(invoiceIds: number[]): Promise<void> {
  let lastErr: any = null;

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      await callContabilizeEndpoint(invoiceIds);
      return;
    } catch (err: any) {
      lastErr = err;

      const retryable = isRetryableAxiosError(err);
      const code = axios.isAxiosError(err) ? err.code : undefined;
      const status = axios.isAxiosError(err) ? err.response?.status : undefined;

      console.error(`❌ Request falló (attempt ${attempt}/${MAX_RETRIES})`, {
        code,
        status,
        message: err?.message,
        retryable,
      });

      if (!retryable || attempt === MAX_RETRIES) break;

      const backoff = 1500 * attempt; // simple backoff
      console.log(`⏳ Reintentando en ${backoff}ms...`);
      await wait(backoff);
    }
  }

  throw lastErr;
}

async function processInChunks(invoiceIds: number[]): Promise<void> {
  const chunks = chunkArray(invoiceIds, CHUNK_SIZE);

  console.log(`🔧 Procesando ${invoiceIds.length} facturas en ${chunks.length} bloques de hasta ${CHUNK_SIZE}.`);
  console.log(`   ↳ Sub-lotes por request: ${REQUEST_BATCH_SIZE}`);

  let okBlocks = 0;
  let failedBlocks = 0;

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    const blockNumber = i + 1;

    console.log(`\n📦 Bloque ${blockNumber}/${chunks.length} → ${chunk.length} facturas`);

    // ✅ acá dividimos el bloque en sub-lotes reales
    const batches = chunkArray(chunk, REQUEST_BATCH_SIZE);

    try {
      for (let j = 0; j < batches.length; j++) {
        const batch = batches[j]!;
        console.log(`   🔹 Sub-lote ${j + 1}/${batches.length} → ${batch.length} facturas`);

        await callWithRetry(batch);

        if (PAUSE_BETWEEN_REQUESTS_MS > 0) {
          await wait(PAUSE_BETWEEN_REQUESTS_MS);
        }
      }

      console.log(`✅ Bloque ${blockNumber} OK.`);
      okBlocks++;
    } catch (error: any) {
      failedBlocks++;
      console.error(`❌ Error en bloque ${blockNumber}:`);

      if (axios.isAxiosError(error)) {
        console.error("Axios:", error.message);
        if (error.code) console.error("Code:", error.code);
        if (error.response) {
          console.error("Status:", error.response.status);
          console.error("Data:", error.response.data);
        }
      } else {
        console.error(error);
      }
    }
  }

  console.log("\n📊 Resumen:");
  console.log(`   ✅ Bloques OK: ${okBlocks}`);
  console.log(`   ❌ Bloques con error: ${failedBlocks}`);

  if (failedBlocks > 0) {
    console.warn("⚠️ Hubo bloques con errores. Revisar app.log para más detalle.");
  }
}

async function main(): Promise<void> {
  if (!XTRACT_TOKEN) {
    console.error("❌ Falta env.xtract.token (Xtract token) en tu env cifrado.");
    process.exit(1);
  }

  console.log("🔧 CONFIG JOB (WITH_ERRORS)", {
    xtractBaseUrl: XTRACT_BASE_URL,
    gatewayBaseUrl: GATEWAY_BASE_URL,
    chunkSize: CHUNK_SIZE,
    requestBatchSize: REQUEST_BATCH_SIZE,
    gatewayTimeoutMs: GATEWAY_TIMEOUT_MS,
    accounted: ACCOUNTED_FILTER,
    type: XTRACT_TYPE_FILTER,
    approval_status: APPROVAL_STATUS_FILTER,
  });

  const ids = await collectAllInvoiceIds();

  if (ids.length === 0) {
    console.log("⚠️ No se encontraron facturas para contabilizar.");
    process.exit(0);
  }

  await processInChunks(ids);

  console.log("✅ Proceso masivo WITH_ERRORS finalizado.");
  process.exit(0);
}

void main().catch((e) => {
  console.error("❌ Error general:", e?.message || e);
  process.exit(1);
});
