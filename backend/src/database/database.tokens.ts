/** Storage seam shared by health checks and the Mongoose persistence adapters. */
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
