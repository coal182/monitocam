/**
 * Storage seam for ticket 01. Ticket 02 adds config/Redis abstractions and
 * ticket 03 replaces the raw Mongoose connection with schema-aware modules.
 */
export interface DatabaseProbe {
  ping(): Promise<boolean>;
}

export const DATABASE_PROBE = Symbol('DATABASE_PROBE');
export const MONGOOSE_CONNECTION = Symbol('MONGOOSE_CONNECTION');

export interface HealthResponse {
  status: 'healthy' | 'degraded';
  service: 'monitocam';
  database: 'ok' | 'error';
}
