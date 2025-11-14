// src/utils/logger.ts
import fs from 'fs';
import path from 'path';
import pino from 'pino';
import type { LoggerOptions, TransportSingleOptions } from 'pino';

// === Asegura carpeta ./logs en la raíz del proyecto ===
const logsDir = path.resolve(process.cwd(), 'logs');
if (!fs.existsSync(logsDir)) {
  fs.mkdirSync(logsDir, { recursive: true });
}
const logFilePath = path.join(logsDir, 'app.log');

// === Config común para ambos pretty (consola y archivo) ===
const prettyBaseOptions = {
  colorize: true, // en archivo lo apagamos
  translateTime: 'yyyy-mm-dd HH:MM:ss.l',
  singleLine: false,
  ignore: 'pid,hostname',
};

// === Transport a consola (pretty con color) ===
const consoleTransport: TransportSingleOptions = {
  target: 'pino-pretty',
  options: {
    ...prettyBaseOptions,
    colorize: true,
  },
};

// === Transport a archivo (pretty sin color), mismo formato ===
const fileTransport: TransportSingleOptions = {
  target: 'pino-pretty',
  options: {
    ...prettyBaseOptions,
    colorize: false,
    destination: logFilePath, // escribe en ./logs/app.log
    mkdir: true,              // crea la carpeta si no existe
  },
};

// === Logger Pino con multistream (consola + archivo) ===
const loggerOptions: LoggerOptions = {
  level: process.env.LOG_LEVEL ?? 'info',
  transport: {
    targets: [consoleTransport, fileTransport],
  },
};

export const logger = pino(loggerOptions);
export default logger;

// === Captura errores globales para que también queden logueados ===
process.on('uncaughtException', err => {
  logger.error({ err: (err as any)?.stack || err }, 'UNCAUGHT_EXCEPTION');
});
process.on('unhandledRejection', reason => {
  logger.error(
    { reason: reason instanceof Error ? reason.stack || reason.message : reason },
    'UNHANDLED_REJECTION'
  );
});
