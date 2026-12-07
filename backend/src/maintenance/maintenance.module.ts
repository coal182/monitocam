import { Inject, Injectable, Module, OnModuleInit } from '@nestjs/common';
import { AppConfigModule } from '../config/config.module';
import { CleanupService } from '../recordings/cleanup.service';
import { RecordingsModule } from '../recordings/recordings.module';
import { CLEANUP_JOB_NAME } from '../state/job-names';
import { StateModule } from '../state/state.module';
import { JOB_QUEUES, JobQueues } from '../state/state.tokens';

export { CLEANUP_JOB_NAME };
export const CLEANUP_JOB_ID = 'cleanup-old-recordings-daily';
export const CLEANUP_INTERVAL_MS = 86_400_000;
export const CLEANUP_DAYS = 30;

/** Queue-facing entry point; the real Worker is wired in the scheduler process. */
@Injectable()
export class MaintenanceProcessor {
  constructor(private readonly cleanup: CleanupService) {}

  async process(job: { data: { days: number } }): Promise<number> {
    const result = await this.cleanup.cleanup(job.data.days);
    return result.deleted;
  }
}

/** Registration lives in the scheduler module, never in the recordings worker. */
@Injectable()
export class MaintenanceScheduler implements OnModuleInit {
  constructor(@Inject(JOB_QUEUES) private readonly queues: JobQueues) {}

  async onModuleInit(): Promise<void> {
    await this.queues.registerRepeatable(
      'maintenance',
      CLEANUP_JOB_NAME,
      { days: CLEANUP_DAYS },
      CLEANUP_INTERVAL_MS,
      CLEANUP_JOB_ID,
    );
  }
}

@Module({
  imports: [AppConfigModule, RecordingsModule, StateModule],
  providers: [MaintenanceProcessor, MaintenanceScheduler],
  exports: [MaintenanceProcessor, MaintenanceScheduler],
})
export class MaintenanceModule {}
