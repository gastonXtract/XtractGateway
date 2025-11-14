import { Router } from "express";

const pingRouter = Router();

pingRouter.get("/", (_req, res) => {
  res.json('OK PING');
  console.log('Ping received');
});

export { pingRouter };