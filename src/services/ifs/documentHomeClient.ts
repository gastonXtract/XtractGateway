// src/services/ifs/documentHomeClient.ts
import axios from "axios";
import type { AxiosResponse } from "axios";
import { env } from "../../config/env.js";
import { logger } from "../../utils/logger.js";

/** Cuerpo para DocumentHome.svc/CreateAndConnect */
export interface CreateAndConnectBody {
  LuName: "ManSuppInvoice";
  KeyRef: string;               // COMPANY={...}^INVOICE_ID={...}^
  DocClass: "INVOICE";
  DocNo: string | null;         // null según especificación
  DocSheet: string | null;      // null según especificación
  DocRev: string | null;        // null según especificación
  DocTitle: string;             // filename de Xtract
  FormatSize: string | null;    // null según especificación
  CreateFileRef: "TRUE";        // fijo
}

/** Respuesta DocKeys de CreateAndConnect */
export interface DocKeysStruct {
  "@odata.context": string;
  ContextDocClass: string;  // "INVOICE"
  ContextDocNo: string;     // ej: "1352521"
  ContextDocSheet: string;  // ej: "1"
  ContextDocRev: string;    // ej: "A1"
}

const BASE = `${env.ifs.baseUrl}/DocumentHome.svc`;

/** Construye headers de auth para IFS según env.ifs.authType */
function buildIfsAuthHeaders(): Record<string, string> {
  const type = env.ifs.authType;
  if (type === "basic") {
    const raw = `${env.ifs.basicUser}:${env.ifs.basicPass}`;
    const b64 = Buffer.from(raw, "utf8").toString("base64");
    return { Authorization: `Basic ${b64}` };
  }
  if (type === "bearer") {
    return { Authorization: `Bearer ${env.ifs.bearerToken}` };
  }
  return {};
}

export async function createAndConnectDocument(
  body: CreateAndConnectBody
): Promise<DocKeysStruct> {
  const url = `${BASE}/CreateAndConnect`;
  logger.info(
    { url, bodyPreview: { ...body, DocTitle: body?.DocTitle } },
    "IFS CreateAndConnect - REQUEST"
  );

  const res: AxiosResponse<DocKeysStruct> = await axios.post(url, body, {
    headers: {
      "Content-Type": "application/json",
      ...buildIfsAuthHeaders(),
    },
    timeout: 120_000,
  });

  logger.info({ status: res.status, data: res.data }, "IFS CreateAndConnect - RESPONSE");
  return res.data;
}
