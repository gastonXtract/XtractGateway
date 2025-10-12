import axios from 'axios';
import axiosRetry from 'axios-retry';
import { env } from './env.js';

// --- XTRACT (Bearer opcional) ---
export const xtractHttp = axios.create({
  baseURL: env.xtract.baseUrl,
  timeout: 30_000,
});
if (env.xtract.apiKey) {
  xtractHttp.defaults.headers.common['Authorization'] = `Bearer ${env.xtract.apiKey}`;
}

// --- IFS (SOLO BASIC AUTH) ---
export const ifsHttp = axios.create({
  baseURL: env.ifs.baseUrl,
  auth: {
    username: env.ifs.basicUser,
    password: env.ifs.basicPass,
  },
  timeout: 30_000,
});

// --- Retries ---
axiosRetry(xtractHttp, { retries: 3, retryDelay: axiosRetry.exponentialDelay });
axiosRetry(ifsHttp, { retries: 3, retryDelay: axiosRetry.exponentialDelay });
