// src/scripts/runAll.ts
import { spawn } from "node:child_process";
import http from "node:http";

// ✅ Cargar env cifrado en el PROCESO PADRE (runAll)
import { loadEncryptedEnv } from "../config/loadEnv.js";
loadEncryptedEnv();

function wait(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForHealth(url: string, timeoutMs = 60_000) {
  const start = Date.now();

  while (Date.now() - start < timeoutMs) {
    const ok = await new Promise<boolean>((resolve) => {
      const req = http.get(url, (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      });
      req.on("error", () => resolve(false));
      req.setTimeout(2000, () => {
        req.destroy();
        resolve(false);
      });
    });

    if (ok) return;
    await wait(1000);
  }

  throw new Error(`Healthcheck timeout: ${url}`);
}

function run(cmd: string, args: string[], extraEnv: NodeJS.ProcessEnv) {
  return new Promise<void>((resolve, reject) => {
    const p = spawn(cmd, args, {
      stdio: "inherit",
      shell: true,
      env: extraEnv, // ✅ env ya cargado/descifrado
    });

    p.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} ${args.join(" ")} exited with code ${code}`));
    });

    p.on("error", reject);
  });
}

async function main() {
  const healthUrl = process.env.HEALTH_URL || "http://localhost:3000/health";

  // ✅ Este env YA incluye XTRACT_TOKEN etc. porque loadEncryptedEnv corrió arriba
  const sharedEnv = { ...process.env };

  // 1) levantar server
  const server = spawn("npx", ["tsx", "src/bootstrap.ts"], {
    stdio: "inherit",
    shell: true,
    env: sharedEnv,
  });

  try {
    // 2) esperar health
    await waitForHealth(healthUrl, 60_000);

    // 3) correr job
    await run("npx", ["tsx", "src/scripts/contabilizeAllPendingInvoices.ts"], sharedEnv);

    // 4) si querés que el server quede corriendo, comentá estas líneas:
    server.kill();
    process.exit(0);
  } catch (e) {
    server.kill();
    throw e;
  }
}

main().catch((e) => {
  console.error("RUNALL ERROR:", e?.message || e);
  process.exit(1);
});
