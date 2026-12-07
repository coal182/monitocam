import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import { Queue, QueueEvents } from 'bullmq';
import { AppConfig, APP_CONFIG } from '../config/config.tokens';
import { JobQueueName, JobQueues } from './state.tokens';

/**
 * BullMQ-backed implementation of the queue seam. Queues are created lazily so
 * importing the Nest API never opens a Redis connection; workers land in ticket 11.
 */
@Injectable()
export class BullMQJobQueues implements JobQueues, OnModuleDestroy {
  private readonly queues = new Map<JobQueueName, Queue>();
  private readonly events = new Map<JobQueueName, QueueEvents>();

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

  private getQueueEvents(name: JobQueueName): QueueEvents {
    const existing = this.events.get(name);
    if (existing) {
      return existing;
    }
    const events = new QueueEvents(name, {
      connection: { url: this.config.redis.url },
      prefix: this.config.redis.queuePrefix,
    });
    this.events.set(name, events);
    return events;
  }

  async enqueue(queue: JobQueueName, jobName: string, data: unknown): Promise<void> {
    await this.getQueue(queue).add(jobName, data);
  }

  async enqueueAndWait(
    queue: JobQueueName,
    jobName: string,
    data: unknown,
    timeoutMs: number,
  ): Promise<boolean> {
    const job = await this.getQueue(queue).add(jobName, data);
    try {
      await job.waitUntilFinished(this.getQueueEvents(queue), timeoutMs);
      return true;
    } catch {
      // BullMQ rejects waitUntilFinished when the deadline expires. The caller
      // decides how to report a worker that did not finish in time.
      return false;
    }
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
    await Promise.all([...this.events.values()].map((events) => events.close()));
    this.queues.clear();
    this.events.clear();
  }

  async onModuleDestroy(): Promise<void> {
    await this.close();
  }
}
