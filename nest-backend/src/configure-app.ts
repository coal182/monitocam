import { INestApplication } from '@nestjs/common';

/**
 * Shared bootstrap configuration for production and HTTP tests.
 * Ticket 02 adds cookie parsing, validation and config guards here.
 */
export function configureApp(app: INestApplication): void {
  app.setGlobalPrefix('api');
}
