// src/middleware/validate.ts
import type { ZodType, input as ZodInput } from 'zod';
import type { RequestHandler } from 'express';

export function validate<S extends ZodType<any, any, any>>(
  schema: S,
  selector: (req: any) => ZodInput<S>     // el selector debe devolver el "input" esperado por el schema
): RequestHandler {
  return (req, _res, next) => {
    try {
      const data = selector(req);
      schema.parse(data);
      next();
    } catch (e) {
      next(e);
    }
  };
}
