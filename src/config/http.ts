// src/config/http.ts
import axios, { AxiosHeaders } from "axios";
import axiosRetry from "axios-retry";
import { env } from "./env.js";

/** Normaliza headers a AxiosHeaders SIEMPRE (evita instanceof issues). */
function asAxiosHeaders(h: any): AxiosHeaders {
  return AxiosHeaders.from(h ?? {});
}

/** URL final (baseURL + url) */
function fullUrl(config: any): string {
  const base = String(config.baseURL ?? "").replace(/\/+$/, "");
  const url = String(config.url ?? "");
  if (!base) return url;
  return base + (url.startsWith("/") ? url : `/${url}`);
}

/** Headers seguros a plain (para log) */
function headersToPlain(headers: any): Record<string, any> {
  try {
    const h = asAxiosHeaders(headers);
    const json = (h as any).toJSON?.();
    if (json && typeof json === "object") return json;
    return { ...headers };
  } catch {
    return { ...headers };
  }
}

function maskAuth(h: Record<string, any>) {
  const copy = { ...h };
  if (copy.authorization) copy.authorization = "Bearer ***";
  if (copy.Authorization) copy.Authorization = "Bearer ***";
  return copy;
}

/* ───────────────────────────────
   XTRACT (Bearer)
──────────────────────────────── */

export const xtractHttp = axios.create({
  baseURL: env.xtract.baseUrl,
  timeout: 30_000,
});

xtractHttp.interceptors.request.use((cfg) => {
  const h = asAxiosHeaders(cfg.headers);
  h.set("Authorization", `Bearer ${env.xtract.token}`);
  h.set("Content-Type", "application/json");
  cfg.headers = h;
  return cfg;
});

xtractHttp.interceptors.response.use(
  (resp) => resp,
  (err) => {
    throw err;
  }
);

/* ───────────────────────────────
   IFS (BASIC)
──────────────────────────────── */

export const ifsHttp = axios.create({
  baseURL: env.ifs.baseUrl,
  auth: { username: env.ifs.basicUser, password: env.ifs.basicPass },
  timeout: 30_000,
});

ifsHttp.interceptors.request.use((cfg) => {
  // No tocamos headers acá; axios mete Basic automáticamente por auth
  return cfg;
});

ifsHttp.interceptors.response.use(
  (resp) => resp,
  (err) => {
    throw err;
  }
);

/* ───────────────────────────────
   Retries
──────────────────────────────── */

axiosRetry(xtractHttp, {
  retries: 3,
  retryDelay: axiosRetry.exponentialDelay,
  onRetry: () => {
    // logs removidos intencionalmente
  },
});

axiosRetry(ifsHttp, {
  retries: 1,
  retryDelay: axiosRetry.exponentialDelay,
  onRetry: () => {
    // logs removidos intencionalmente
  },
});
