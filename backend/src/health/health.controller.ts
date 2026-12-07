import { Controller, Get } from '@nestjs/common';
import { Public } from '../auth/public.decorator';
import { HealthResponse } from '../database/database.tokens';
import { HealthService } from './health.service';

@Controller('health')
@Public()
export class HealthController {
  constructor(private readonly healthService: HealthService) {}

  @Get('/')
  check(): Promise<HealthResponse> {
    return this.healthService.check();
  }
}
