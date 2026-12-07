import { INestApplication } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import { NextFunction, Request, Response } from 'express';

/**
 * Shared bootstrap configuration for production and HTTP tests.
 * Health and auth routes keep their trailing slashes; nginx forwards the
 * client's /api/ paths to this global prefix.
 */
export function configureApp(app: INestApplication): void {
  app.use(cookieParser());
  // DRF emits `application/json` without a charset; Express adds one for every
  // string body. Keep the exact header on all JSON responses.
  app.use((_request: Request, response: Response, next: NextFunction) => {
    const setHeader = response.setHeader.bind(response);
    response.setHeader = ((name: string, value: number | string | readonly string[]) => {
      if (
        name.toLowerCase() === 'content-type' &&
        typeof value === 'string' &&
        /^application\/json;\s*charset=/i.test(value)
      ) {
        return setHeader(name, 'application/json');
      }
      return setHeader(name, value);
    }) as typeof response.setHeader;
    next();
  });
  app.setGlobalPrefix('api');
}
