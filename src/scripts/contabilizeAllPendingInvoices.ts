// src/scripts/contabilizeAllPendingInvoices.ts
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

// Base URL y token desde tu env cifrado (env.js)
const XTRACT_BASE_URL = env.xtract.baseUrl; // ej: https://api.xtract.app/api/v1
const XTRACT_TOKEN = env.xtract.token ?? "";

// URL de tu gateway (server local)
const GATEWAY_BASE_URL = "http://localhost:3000";

// ✅ Ahora solo pending
const ACCOUNTED_FILTER = ["pending"] as const;

// ✅ Nuevo filtro solicitado
const XTRACT_TYPE_FILTER = "factura" as const;

// Tamaño de bloque
const CHUNK_SIZE = 200;

async function fetchInvoicesPage(page: number): Promise<XtractInvoiceListResponse> {
  if (!XTRACT_BASE_URL) {
    throw new Error("env.xtract.baseUrl no está definido.");
  }

  const url = `${XTRACT_BASE_URL.replace(/\/+$/, "")}/invoices`;

  const response = await axios.get<XtractInvoiceListResponse>(url, {
    params: {
      "accounted[]": ACCOUNTED_FILTER,
      type: XTRACT_TYPE_FILTER,
      page,
      // per_page: 100, // si Xtract lo soporta, podés habilitarlo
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

  console.log("🔎 Obteniendo facturas de Xtract (type=factura, accounted=pending)...");

  const firstPage = await fetchInvoicesPage(1);
  allIds.push(...firstPage.data.map((inv) => inv.id));

  console.log(
    `📄 Página 1: ${firstPage.data.length} facturas. Total de páginas: ${firstPage.total_pages}`
  );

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
  if (invoiceIds.length === 0) {
    console.log("⚠️ No hay facturas en este bloque. Nada que contabilizar.");
    return;
  }

  const url = `${GATEWAY_BASE_URL.replace(/\/+$/, "")}/invoices/ifs/contabilize-invoice`;

  console.log(`🚀 Llamando a ${url} con ${invoiceIds.length} facturas en Invoices[]...`);

  const body = { Invoices: invoiceIds };

  const response = await axios.post(url, body, {
    headers: { "Content-Type": "application/json" },
    timeout: 1000 * 60 * 10, // 10 min (ajustable)
  });

  console.log("📥 Respuesta:", response.status, response.statusText);
  console.dir(response.data, { depth: 4 });
}

function chunkArray<T>(arr: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < arr.length; i += size) chunks.push(arr.slice(i, i + size));
  return chunks;
}

async function processInChunks(invoiceIds: number[]): Promise<void> {
  const chunks = chunkArray(invoiceIds, CHUNK_SIZE);

  console.log(
    `🔧 Procesando ${invoiceIds.length} facturas en ${chunks.length} bloques de hasta ${CHUNK_SIZE}.`
  );

  let okBlocks = 0;
  let failedBlocks = 0;

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    const blockNumber = i + 1;

    console.log(`\n📦 Bloque ${blockNumber}/${chunks.length} → ${chunk.length} facturas`);

    try {
      await callContabilizeEndpoint(chunk);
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

  console.log("🔧 CONFIG JOB (PENDING)", {
    xtractBaseUrl: XTRACT_BASE_URL,
    gatewayBaseUrl: GATEWAY_BASE_URL,
    chunkSize: CHUNK_SIZE,
    accounted: ACCOUNTED_FILTER,
    type: XTRACT_TYPE_FILTER,
  });

  const invoiceIds = await collectAllInvoiceIds();

  if (invoiceIds.length === 0) {
    console.log("⚠️ No se encontraron facturas para contabilizar.");
    process.exit(0);
  }

  await processInChunks(invoiceIds);

  console.log("✅ Proceso masivo PENDING finalizado.");
}

void main().catch((e) => {
  console.error("❌ Error general:", e?.message || e);
  process.exit(1);
});
