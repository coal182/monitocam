import { Module } from '@nestjs/common';
import { AppConfig, APP_CONFIG } from '../config/config.tokens';
import { BullMQWorkerRuntime } from '../state/bullmq-worker-runtime';
import { WorkerInfrastructureModule } from './worker-infrastructure.module';
import { WorkerLifecycle } from './worker-runtime';
import { MEDIA_JOB_HANDLER, WORKER_RUNTIME } from './worker.tokens';

/**
 * The media role owns only the media queue. Ticket #15 supplies the real GIF
 * handler; the placeholder keeps the process independent today.
 */
@Module({
  imports: [WorkerInfrastructureModule],
  providers: [
    { provide: MEDIA_JOB_HANDLER, useValue: async () => false },
    {
      provide: WORKER_RUNTIME,
      useFactory: (config: AppConfig, handler: (job: { name: string; data: unknown }) => Promise<unknown>) =>
        new BullMQWorkerRuntime(config, 'media', handler),
      inject: [APP_CONFIG, MEDIA_JOB_HANDLER],
    },
    WorkerLifecycle,
  ],
})
export class MediaWorkerModule {}
