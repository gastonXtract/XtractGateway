import 'dotenv/config';

export const env = {
  nodeEnv: process.env.NODE_ENV ?? 'development',
  xtract: {
    baseUrl: process.env.XTRACT_BASE_URL ?? '',
    apiKey: process.env.XTRACT_TOKEN ?? '',
  },
  ifs: {
    baseUrl: process.env.IFS_BASE_URL ?? '',
    authType: (process.env.IFS_AUTH_TYPE ?? 'basic') as 'basic' | 'bearer',
    basicUser: process.env.IFS_BASIC_USER ?? '',
    basicPass: process.env.IFS_BASIC_PASS ?? '',
    bearerToken: process.env.IFS_BEARER_TOKEN ?? '',
    // IMPORTANTE: sólo fallback. Si lo dejás vacío, no se usará (cae a reglas anteriores).
    company: process.env.IFS_COMPANY ?? '',
  },
  app: {
    defaultLanguage: process.env.DEFAULT_LANGUAGE ?? 'es',
    defaultIvaPct: Number(process.env.DEFAULT_IVA_PCT ?? '21'),
  },
} as const;
