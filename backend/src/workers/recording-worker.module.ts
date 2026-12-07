import { Module } from '@nestjs/common';
import { AppConfig, APP_CONFIG } from '../config/config.tokens';
import { BullMQWorkerRuntime } from '../state/bullmq-worker-runtime';
import { RecordingProcessor } from './recording.processor';
import { WorkerInfrastructureModule } from './worker-infrastructure.module';
import { WorkerLifecycle, WorkerStartup } from './worker-runtime';
import { WORKER_RUNTIME } from './worker.tokens';

/** The recordings role: two concurrent fragment processors in its own process. */
@Module({
  imports: [WorkerInfrastructureModule],
  providers: [
    RecordingProcessor,
    WorkerStartup,
    {
      provide: WORKER_RUNTIME,
      useFactory: (config: AppConfig, processor: RecordingProcessor) =>
        new BullMQWorkerRuntime(config, 'recordings', (job) => processor.process(job)),
      inject: [APP_CONFIG, RecordingProcessor],
    },
    WorkerLifecycle,
  ],
})
export class RecordingWorkerModule {}
