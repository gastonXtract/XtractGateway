import 'dotenv/config';

export const env = {
  nodeEnv: process.env.NODE_ENV ?? 'development',
  xtract: {
    // sin barra final y con /api/v1 incluido para evitar 'api/v1/api/v1'
    baseUrl: (process.env.XTRACT_BASE_URL ?? 'https://api.xtract.app/api/v1').replace(/\/+$/, ''),
    token: process.env.XTRACT_TOKEN ?? '',   // ← usar siempre Bearer con este token
  },
  ifs: {
    baseUrl: process.env.IFS_BASE_URL ?? '',
    authType: (process.env.IFS_AUTH_TYPE ?? 'basic') as 'basic' | 'bearer',
    basicUser: process.env.IFS_BASIC_USER ?? '',
    basicPass: process.env.IFS_BASIC_PASS ?? '',
    bearerToken: process.env.IFS_BEARER_TOKEN ?? '',
    company: process.env.IFS_COMPANY ?? '',
  },
  app: {
    defaultLanguage: process.env.DEFAULT_LANGUAGE ?? 'es',
    defaultIvaPct: Number(process.env.DEFAULT_IVA_PCT ?? '21'),
  },
} as const;
