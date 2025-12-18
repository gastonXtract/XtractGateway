// src/bootstrap.ts
import { loadEncryptedEnv } from "./config/loadEnv.js";

// 1) Cargar env cifrado
loadEncryptedEnv();

// 2) Recién ahora importar el resto del sistema
import("./index.js");

console.log("XTRACT_TOKEN:", process.env.XTRACT_TOKEN);
console.log("XTRACT_TOKEN:", process.env.XTRACT_BASE_URL);
