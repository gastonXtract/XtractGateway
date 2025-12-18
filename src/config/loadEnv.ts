import fs from "fs";
import path from "path";
import crypto from "crypto";

function parseDotEnv(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  const lines = content.split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const idx = trimmed.indexOf("=");
    if (idx === -1) continue;

    const key = trimmed.slice(0, idx).trim();
    let val = trimmed.slice(idx + 1).trim();

    // soporta comillas
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }

    // comentario inline: AAA=bbb # comment
    const commentIdx = val.indexOf(" #");
    if (commentIdx !== -1) val = val.slice(0, commentIdx).trim();

    out[key] = val;
  }
  return out;
}

export function loadEncryptedEnv() {
  const encPath =
    process.env.ENV_ENC_PATH || path.join(process.cwd(), ".env.enc");

  const masterKeyB64 = process.env.ENV_MASTER_KEY || "";
  if (!masterKeyB64) {
    throw new Error("ENV_MASTER_KEY no está definido (base64).");
  }

  const key = Buffer.from(masterKeyB64, "base64"); // 32 bytes
  if (key.length !== 32) {
    throw new Error("ENV_MASTER_KEY debe ser base64 de 32 bytes (AES-256).");
  }

  const raw = fs.readFileSync(encPath);

  // Formato: [12 bytes IV][16 bytes TAG][ciphertext...]
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const data = raw.subarray(28);

  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);

  const decrypted = Buffer.concat([decipher.update(data), decipher.final()]);
  const envText = decrypted.toString("utf8");

  const parsed = parseDotEnv(envText);

  // Cargar variables a process.env
  for (const [k, v] of Object.entries(parsed)) {
    if (process.env[k] === undefined) process.env[k] = v;
  }

  return parsed;
}
