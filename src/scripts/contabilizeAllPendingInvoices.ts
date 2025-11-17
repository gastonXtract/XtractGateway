// src/scripts/contabilizeAllPendingInvoices.ts
import axios from "axios";
import dotenv from "dotenv";
dotenv.config();

type XtractInvoice = {
  id: number;
};

type XtractInvoiceListResponse = {
  data: XtractInvoice[];
  current_page: number;
  per_page: number;
  total_pages: number;
  total_elements: number;
};

// Tomamos directamente de process.env según tu .env
const XTRACT_BASE_URL = process.env.XTRACT_BASE_URL;
const XTRACT_TOKEN = process.env.XTRACT_TOKEN ?? "";

// URL de tu gateway (donde vive invoicesRouter.post("/ifs/contabilize-invoice", ...))
// Si no tenés GATEWAY_BASE_URL en el .env, usa http://localhost:3000
const GATEWAY_BASE_URL =
  process.env.GATEWAY_BASE_URL ?? "http://localhost:3000";

// Parámetros fijos del filtro
const ACCOUNTED_FILTER = ["pending", "with_errors"];

// Tamaño de bloque (podés subirlo o bajarlo)
const CHUNK_SIZE = 200;

/**
 * Trae una página de facturas desde Xtract.
 */
async function fetchInvoicesPage(page: number): Promise<XtractInvoiceListResponse> {
  if (!XTRACT_BASE_URL) {
    throw new Error("XTRACT_BASE_URL no está definido en las variables de entorno.");
  }

  const url = `${XTRACT_BASE_URL}/invoices`;

  const response = await axios.get<XtractInvoiceListResponse>(url, {
    params: {
      "accounted[]": ACCOUNTED_FILTER,
      page,
      // Si Xtract permite aumentar el tamaño:
      // per_page: 100,
    },
    headers: {
      Authorization: `Bearer ${XTRACT_TOKEN}`,
      "Content-Type": "application/json",
    },
  });

  return response.data;
}

/**
 * Recorre todas las páginas y devuelve un array con TODOS los IDs de facturas.
 */
async function collectAllInvoiceIds(): Promise<number[]> {
  const allIds: number[] = [];

  console.log("🔎 Obteniendo facturas de Xtract (accounted = pending / with_errors)...");

  // 1) Primera página (para obtener total_pages)
  const firstPage = await fetchInvoicesPage(1);

  allIds.push(...firstPage.data.map((inv) => inv.id));

  console.log(
    `📄 Página 1: ${firstPage.data.length} facturas. Total de páginas: ${firstPage.total_pages}`
  );

  // 2) Resto de las páginas
  for (let page = firstPage.current_page + 1; page <= firstPage.total_pages; page++) {
    const pageData = await fetchInvoicesPage(page);

    const pageIds = pageData.data.map((inv) => inv.id);
    allIds.push(...pageIds);

    console.log(
      `📄 Página ${page}: ${pageIds.length} facturas. Acumuladas: ${allIds.length}`
    );
  }

  console.log(`✅ Total de facturas encontradas: ${allIds.length}`);
  return allIds;
}

/**
 * Llama al endpoint ya desarrollado:
 *
 * invoicesRouter.post(
 *   "/ifs/contabilize-invoice",
 *   batchSubmitWithPerceptionsPdfAndContab
 * );
 *
 * Body esperado: { "Invoices": [ ...ids ] }
 */
async function callContabilizeEndpoint(invoiceIds: number[]): Promise<void> {
  if (invoiceIds.length === 0) {
    console.log("⚠️ No hay facturas en este bloque. Nada que contabilizar.");
    return;
  }

  const url = `${GATEWAY_BASE_URL}/invoices/ifs/contabilize-invoice`;

  console.log(
    `🚀 Llamando a ${url} con ${invoiceIds.length} facturas en Invoices[]...`
  );

  const body = {
    Invoices: invoiceIds,
  };

  const response = await axios.post(url, body, {
    headers: {
      "Content-Type": "application/json",
    },
    // Si tu endpoint tarda bastante, podés ampliar timeout:
    // timeout: 1000 * 60 * 5, // 5 minutos
  });

  console.log(
    "📥 Respuesta de /invoices/ifs/contabilize-invoice:",
    response.status,
    response.statusText
  );
  console.dir(response.data, { depth: null });
}

/**
 * Divide un array en chunks/bloques.
 */
function chunkArray<T>(arr: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    chunks.push(arr.slice(i, i + size));
  }
  return chunks;
}

/**
 * Procesa los IDs en bloques llamando al endpoint por cada chunk.
 */
async function processInChunks(invoiceIds: number[]): Promise<void> {
  const chunks = chunkArray<number>(invoiceIds, CHUNK_SIZE);

  console.log(
    `🔧 Procesando ${invoiceIds.length} facturas en ${chunks.length} bloques de hasta ${CHUNK_SIZE} facturas cada uno.`
  );

  let okBlocks = 0;
  let failedBlocks = 0;

  for (let i = 0; i < chunks.length; i++) {
    // el "!" le dice a TS que acá NO es undefined
    const chunk = chunks[i]!;
    const blockNumber = i + 1;

    console.log(
      `\n📦 Bloque ${blockNumber}/${chunks.length} → ${chunk.length} facturas`
    );

    try {
      await callContabilizeEndpoint(chunk);
      console.log(`✅ Bloque ${blockNumber} procesado OK.`);
      okBlocks++;
    } catch (error: any) {
      console.error(`❌ Error procesando bloque ${blockNumber}:`);

      if (axios.isAxiosError(error)) {
        console.error("Axios error message:", error.message);
        if (error.code) {
          console.error("Axios error code:", error.code);
        }
        if (error.response) {
          console.error("Status:", error.response.status);
          console.error("Data:", error.response.data);
        }
      } else {
        console.error(error);
      }

      failedBlocks++;
      // Si querés que se corte al primer error, descomentá:
      // throw error;
      // Si querés seguir con el resto, lo dejamos como está.
    }
  }

  console.log("\n📊 Resumen de bloques:");
  console.log(`   ✅ Bloques OK: ${okBlocks}`);
  console.log(`   ❌ Bloques con error: ${failedBlocks}`);

  if (failedBlocks > 0) {
    console.warn("⚠️ Hubo bloques con errores. Revisar logs/app.log para más detalle.");
  }
}

/**
 * Flujo principal:
 * 1) Recopilar todos los IDs de facturas pending/with_errors
 * 2) Procesar en bloques llamando al endpoint batch de contabilización
 */
async function main(): Promise<void> {
  try {
    if (!XTRACT_TOKEN) {
      console.error("❌ Falta XTRACT_TOKEN en variables de entorno.");
      process.exit(1);
    }

    const invoiceIds = await collectAllInvoiceIds();

    if (invoiceIds.length === 0) {
      console.log("⚠️ No se encontraron facturas para contabilizar. Fin del proceso.");
      process.exit(0);
    }

    await processInChunks(invoiceIds);

    console.log("✅ Proceso de contabilización masiva por bloques finalizado.");
  } catch (error: any) {
    console.error("❌ Error general en el flujo de contabilización masiva:");

    if (axios.isAxiosError(error)) {
      console.error("Axios error message:", error.message);
      if (error.code) {
        console.error("Axios error code:", error.code);
      }
      if (error.response) {
        console.error("Status:", error.response.status);
        console.error("Data:", error.response.data);
      }
    } else {
      console.error(error);
    }

    process.exit(1);
  }
}

// Top-level await (Node 18+ / 20+)
void main();
