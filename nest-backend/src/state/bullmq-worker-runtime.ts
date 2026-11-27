import { Job, Worker, WorkerOptions } from 'bullmq';
import { AppConfig } from '../config/config.tokens';
import { JobQueueName } from './state.tokens';

export type QueueJobHandler = (job: { name: string; data: unknown }) => Promise<unknown>;

/**
 * A 30-minute fragment plus its 300-second wait needs a lock and a stall
 * window comfortably longer than 2100 seconds. BullMQ renews the lock while
 * the processor is awaiting ffmpeg.
 */
export function workerOptions(config: AppConfig, queue: JobQueueName): WorkerOptions {
  const fragmentWaitMs = (config.fragmentDuration + 300) * 1000;
  return {
    connection: { url: config.redis.url, maxRetriesPerRequest: null },
    prefix: config.redis.queuePrefix,
    concurrency: queue === 'recordings' ? 2 : 1,
    lockDuration: fragmentWaitMs + 300_000,
    stalledInterval: fragmentWaitMs + 600_000,
    maxStalledCount: 1,
  };
}

/** Owns one BullMQ worker for one queue; roles run in separate processes. */
export class BullMQWorkerRuntime {
  private worker?: Worker;

  constructor(
    private readonly config: AppConfig,
    private readonly queue: JobQueueName,
    private readonly handler: QueueJobHandler,
  ) {}

  async start(): Promise<void> {
    if (this.worker) {
      return;
    }
    this.worker = new Worker(
      this.queue,
      async (job: Job) => this.handler({ name: job.name, data: job.data }),
      workerOptions(this.config, this.queue),
    );
  }

  async close(): Promise<void> {
    await this.worker?.close();
    this.worker = undefined;
  }
}
