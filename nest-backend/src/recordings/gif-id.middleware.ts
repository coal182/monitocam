import { Injectable, NestMiddleware } from '@nestjs/common';
import { NextFunction, Request, Response } from 'express';

/** Express 5 has no inline regex parameters; keep GIF ids digits-only. */
@Injectable()
export class GifIdMiddleware implements NestMiddleware {
  use(request: Request, response: Response, next: NextFunction): void {
    const id = request.params?.id;
    if (typeof id !== 'string' || !/^\d+$/.test(id)) {
      response.status(404).json({ detail: 'Not found.' });
      return;
    }
    next();
  }
}
