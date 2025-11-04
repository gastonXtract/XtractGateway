// src/services/ifs/documentRevisionHandlingClient.ts
import axios from "axios";
import type { AxiosResponse } from "axios";
import { env } from "../../config/env.js";
import { logger } from "../../utils/logger.js";

const BASE = `${env.ifs.baseUrl}/DocumentRevisionHandling.svc`;

export interface UploadOriginalFileDataParams {
  docClass: string;      // "INVOICE"
  docNo: string;         // ej: "1352521"
  docSheet: string;      // ej: "1"
  docRev: string;        // ej: "A1"
  filename: string;      // nombre con extensión (lo pasamos en header base64)
  fileBuffer: Buffer;    // binario del PDF descargado
}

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

/**
 * Sube el archivo ORIGINAL (FileNo=1) como binario con:
 * - If-Match: *
 * - Content-Type: application/octet-stream
 * - X-IFS-Content-Disposition: filename=<base64(filenameConExtension)>
 */
export async function uploadOriginalFileData(
  params: UploadOriginalFileDataParams
): Promise<AxiosResponse<void>> {
  const { docClass, docNo, docSheet, docRev, filename, fileBuffer } = params;

  const url =
    `${BASE}/DocIssueSet(` +
    `DocClass='${encodeURIComponent(docClass)}',` +
    `DocNo='${encodeURIComponent(docNo)}',` +
    `DocSheet='${encodeURIComponent(docSheet)}',` +
    `DocRev='${encodeURIComponent(docRev)}'` +
    `)/EdmFileRefArray(` +
    `DocClass='${encodeURIComponent(docClass)}',` +
    `DocNo='${encodeURIComponent(docNo)}',` +
    `DocSheet='${encodeURIComponent(docSheet)}',` +
    `DocRev='${encodeURIComponent(docRev)}',` +
    `DocType='ORIGINAL',` +
    `FileNo=1` +
    `)/FileData`;

  const filenameB64 = Buffer.from(String(filename), "utf8").toString("base64");

  logger.info(
    { url, docClass, docNo, docSheet, docRev, filename },
    "IFS FileData PATCH - REQUEST"
  );

  const res = await axios.patch<void>(url, fileBuffer, {
    headers: {
      "If-Match": "*",
      "Content-Type": "application/octet-stream",
      "X-IFS-Content-Disposition": `filename=${filenameB64}`,
      ...buildIfsAuthHeaders(),
    },
    maxBodyLength: Infinity,
    timeout: 180_000,
  });

  logger.info({ status: res.status }, "IFS FileData PATCH - RESPONSE");
  return res;
}
