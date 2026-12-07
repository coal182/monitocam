import { Module } from '@nestjs/common';
import { AppConfig, APP_CONFIG } from '../config/config.tokens';
import { MaintenanceModule, MaintenanceProcessor } from '../maintenance/maintenance.module';
import { BullMQWorkerRuntime } from '../state/bullmq-worker-runtime';
import { WorkerInfrastructureModule } from './worker-infrastructure.module';
import { WorkerLifecycle } from './worker-runtime';
import { WORKER_RUNTIME } from './worker.tokens';

/**
 * The scheduler role owns only the maintenance queue. Ticket #17's
 * MaintenanceScheduler registers the daily cleanup job in this process.
 */
@Module({
  imports: [WorkerInfrastructureModule, MaintenanceModule],
  providers: [
    {
      provide: WORKER_RUNTIME,
      useFactory: (config: AppConfig, processor: MaintenanceProcessor) =>
        new BullMQWorkerRuntime(config, 'maintenance', (job) =>
          processor.process(job as { data: { days: number } }),
        ),
      inject: [APP_CONFIG, MaintenanceProcessor],
    },
    WorkerLifecycle,
  ],
})
export class MaintenanceWorkerModule {}
