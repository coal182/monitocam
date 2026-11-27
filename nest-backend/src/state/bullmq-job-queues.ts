import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import { Queue } from 'bullmq';
import { AppConfig, APP_CONFIG } from '../config/config.tokens';
import { JobQueueName, JobQueues } from './state.tokens';

/**
 * BullMQ-backed implementation of the queue seam. Queues are created lazily so
 * importing the Nest API never opens a Redis connection; workers land in ticket 11.
 */
@Injectable()
export class BullMQJobQueues implements JobQueues, OnModuleDestroy {
  private readonly queues = new Map<JobQueueName, Queue>();

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  private getQueue(name: JobQueueName): Queue {
    const existing = this.queues.get(name);
    if (existing) {
      return existing;
    }
    const queue = new Queue(name, {
      connection: { url: this.config.redis.url },
      prefix: this.config.redis.queuePrefix,
    });
    this.queues.set(name, queue);
    return queue;
  }

  async enqueue(queue: JobQueueName, jobName: string, data: unknown): Promise<void> {
    await this.getQueue(queue).add(jobName, data);
  }

  async registerRepeatable(
    queue: JobQueueName,
    jobName: string,
    data: unknown,
    intervalMs: number,
    jobId: string,
  ): Promise<void> {
    await this.getQueue(queue).upsertJobScheduler(
      jobId,
      { every: intervalMs },
      { name: jobName, data },
    );
  }

  async close(): Promise<void> {
    await Promise.all([...this.queues.values()].map((queue) => queue.close()));
    this.queues.clear();
  }

  async onModuleDestroy(): Promise<void> {
    await this.close();
  }
}
