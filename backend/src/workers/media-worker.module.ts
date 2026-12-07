import { Module } from '@nestjs/common';
import { AppConfig, APP_CONFIG } from '../config/config.tokens';
import { BullMQWorkerRuntime } from '../state/bullmq-worker-runtime';
import { MediaProcessor } from './media.processor';
import { WorkerInfrastructureModule } from './worker-infrastructure.module';
import { WorkerLifecycle } from './worker-runtime';
import { MEDIA_JOB_HANDLER, WORKER_RUNTIME } from './worker.tokens';

/** The media role owns only the media queue and generates GIFs on demand. */
@Module({
  imports: [WorkerInfrastructureModule],
  providers: [
    MediaProcessor,
    {
      provide: MEDIA_JOB_HANDLER,
      useFactory: (processor: MediaProcessor) => (job: { name: string; data: unknown }) =>
        processor.process(job),
      inject: [MediaProcessor],
    },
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
