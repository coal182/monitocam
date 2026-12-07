import { Inject, Injectable } from '@nestjs/common';
import { DATABASE_PROBE, DatabaseProbe, HealthResponse } from '../database/database.tokens';

@Injectable()
export class HealthService {
  constructor(@Inject(DATABASE_PROBE) private readonly databaseProbe: DatabaseProbe) {}

  async check(): Promise<HealthResponse> {
    const databaseOk = await this.databaseProbe.ping();
    return {
      status: databaseOk ? 'healthy' : 'degraded',
      service: 'monitocam',
      database: databaseOk ? 'ok' : 'error',
    };
  }
}
