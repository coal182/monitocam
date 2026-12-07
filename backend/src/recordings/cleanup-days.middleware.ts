import { Injectable, NestMiddleware } from '@nestjs/common';
import { NextFunction, Request, Response } from 'express';

/**
 * Express 5 dropped inline regex parameters. Reject non-numeric day segments
 * before the route handler (and before authentication), with the digits-only
 * URL pattern the API contract expects.
 */
@Injectable()
export class CleanupDaysMiddleware implements NestMiddleware {
  use(request: Request, response: Response, next: NextFunction): void {
    const days = request.params?.days;
    if (typeof days !== 'string' || !/^\d+$/.test(days)) {
      response.status(404).json({ detail: 'Not found.' });
      return;
    }
    next();
  }
}
