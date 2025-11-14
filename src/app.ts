import express from 'express';
import { invoicesRouter } from './routes/invoices.routes.js';
import { errorHandler } from './middleware/errorHandler.js';
import { pingRouter } from './routes/ping.routes.js';

export function createApp() {
  const app = express();
  app.use(express.json());

  app.get('/health', (_req, res) => res.json({ ok: true }));

  app.use('/invoices', invoicesRouter);
  app.use('/ping', pingRouter);

  // último middleware
  app.use(errorHandler);

  return app;
}
