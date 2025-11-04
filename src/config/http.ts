// src/config/http.ts
import axios, { AxiosHeaders } from 'axios';
import axiosRetry from 'axios-retry';
import { env } from './env.js';

// --- XTRACT (Bearer) ---
export const xtractHttp = axios.create({
  baseURL: env.xtract.baseUrl,
  timeout: 30_000,
});
xtractHttp.interceptors.request.use(cfg => {
  if (!cfg.headers || !(cfg.headers instanceof AxiosHeaders)) {
    cfg.headers = new AxiosHeaders(cfg.headers);
  }
  (cfg.headers as AxiosHeaders).set('Authorization', `Bearer ${env.xtract.token}`);
  (cfg.headers as AxiosHeaders).set('Content-Type', 'application/json');
  return cfg;
});

// --- IFS (BASIC) ---
export const ifsHttp = axios.create({
  baseURL: env.ifs.baseUrl,
  auth: { username: env.ifs.basicUser, password: env.ifs.basicPass },
  timeout: 30_000,
});

// --- Retries ---
axiosRetry(xtractHttp, { retries: 3, retryDelay: axiosRetry.exponentialDelay });
axiosRetry(ifsHttp, { retries: 3, retryDelay: axiosRetry.exponentialDelay });
