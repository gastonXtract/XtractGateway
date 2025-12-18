import fs from "fs";
import crypto from "crypto";
import path from "path";

const inPath = process.argv[2] || path.join(process.cwd(), ".env");
const outPath = process.argv[3] || path.join(process.cwd(), ".env.enc");

const masterKeyB64 = process.env.ENV_MASTER_KEY || "";
if (!masterKeyB64) {
  console.error("Falta ENV_MASTER_KEY (base64) para cifrar.");
  process.exit(1);
}

const key = Buffer.from(masterKeyB64, "base64");
if (key.length !== 32) {
  console.error("ENV_MASTER_KEY debe ser base64 de 32 bytes (AES-256).");
  process.exit(1);
}

const plain = fs.readFileSync(inPath, "utf8");
const iv = crypto.randomBytes(12);

const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
const encrypted = Buffer.concat([cipher.update(Buffer.from(plain, "utf8")), cipher.final()]);
const tag = cipher.getAuthTag();

// salida: [iv][tag][ciphertext]
fs.writeFileSync(outPath, Buffer.concat([iv, tag, encrypted]));
console.log(`OK: ${inPath} -> ${outPath}`);
