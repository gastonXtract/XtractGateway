// src/scripts/runAllWithErrors.ts
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import http from "node:http";
import axios from "axios";

// ✅ Cargar env cifrado en el PROCESO PADRE
import { loadEncryptedEnv } from "../config/loadEnv.js";
loadEncryptedEnv();

function wait(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function hasWithErrorsInvoices(): Promise<boolean> {
  const baseUrl = process.env.XTRACT_BASE_URL || "";
  const token = process.env.XTRACT_TOKEN || "";

  if (!baseUrl || !token) {
    throw new Error("XTRACT_BASE_URL o XTRACT_TOKEN no definidos.");
  }

  const url = `${baseUrl.replace(/\/+$/, "")}/invoices`;
  const resp = await axios.get(url, {
    params: {
      "accounted[]": ["with_errors"],
      "approval_status[]": ["unassigned", "approval_pending"],
      type: "factura",
      page: 1,
    },
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    timeout: 30000,
  });

  const totalElements = Number(resp?.data?.total_elements ?? 0);
  const pageItems = Array.isArray(resp?.data?.data) ? resp.data.data.length : 0;
  return totalElements > 0 || pageItems > 0;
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

function runSync(cmd: string, args: string[], extraEnv: NodeJS.ProcessEnv) {
  const r = spawnSync(cmd, args, {
    stdio: "inherit",
    shell: true,
    env: extraEnv,
  });

  if (r.error) throw r.error;
  if (r.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} exited with code ${r.status}`);
  }
}

async function waitForExit(p: ChildProcess, timeoutMs = 5000) {
  if (p.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    const t = setTimeout(resolve, timeoutMs);
    p.once("exit", () => {
      clearTimeout(t);
      resolve();
    });
  });
}

async function stopProcessTree(p: ChildProcess) {
  if (!p.pid || p.exitCode !== null) return;

  if (process.platform === "win32") {
    await new Promise<void>((resolve) => {
      const killer = spawn("taskkill", ["/PID", String(p.pid), "/T", "/F"], {
        stdio: "ignore",
      });
      killer.on("exit", () => resolve());
      killer.on("error", () => resolve());
    });
  } else {
    p.kill("SIGTERM");
    await waitForExit(p, 3000);
    if (p.exitCode === null) p.kill("SIGKILL");
  }

  await waitForExit(p, 3000);
}

async function main() {
  const healthUrl = process.env.HEALTH_URL || "http://localhost:3000/health";
  const sharedEnv = { ...process.env };

  const hasWork = await hasWithErrorsInvoices();
  if (!hasWork) {
    console.log("⚠️ No se encontraron facturas para contabilizar.");
    return;
  }

  // 1) levantar server
  const server = spawn("npx", ["tsx", "src/bootstrap.ts"], {
    stdio: "inherit",
    shell: true,
    env: sharedEnv,
  });

  try {
    // 2) esperar health
    await waitForHealth(healthUrl, 60_000);

    // 3) correr job (WITH_ERRORS)
    runSync("npx", ["tsx", "src/scripts/contabilizeAllErrorsInvoices.ts"], sharedEnv);
  } finally {
    // 4) cortar server (y cualquier hijo) para que Task Scheduler cierre la tarea
    await stopProcessTree(server);
  }
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error("RUNALL WITH_ERRORS ERROR:", e?.message || e);
    process.exit(1);
  });
