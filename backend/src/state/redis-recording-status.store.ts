import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import Redis from 'ioredis';
import { AppConfig, APP_CONFIG } from '../config/config.tokens';
import { RecordingStatusEvent, RecordingStatusStore } from './state.tokens';

interface ChannelMessage {
  camera_id: number;
  is_recording: boolean;
}

/**
 * Redis-backed implementation of the status seam. All keys, the channel and
 * the logical database come from the validated Nest-specific configuration.
 */
@Injectable()
export class RedisRecordingStatusStore implements RecordingStatusStore, OnModuleDestroy {
  private client?: Redis;
  private subscriber?: Redis;

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  private key(cameraId: number): string {
    return `${this.config.redis.keyPrefix}${cameraId}`;
  }

  private getClient(): Redis {
    if (!this.client) {
      this.client = new Redis(this.config.redis.url, {
        lazyConnect: true,
        maxRetriesPerRequest: null,
      });
    }
    return this.client;
  }

  async setRecording(cameraId: number, isRecording: boolean): Promise<void> {
    const client = this.getClient();
    if (isRecording) {
      await client.set(this.key(cameraId), '1');
    } else {
      await client.del(this.key(cameraId));
    }
    const message: ChannelMessage = { camera_id: cameraId, is_recording: isRecording };
    await client.publish(this.config.redis.statusChannel, JSON.stringify(message));
  }

  async isRecording(cameraId: number): Promise<boolean> {
    return (await this.getClient().get(this.key(cameraId))) !== null;
  }

  async getAllStatuses(cameraIds: number[]): Promise<RecordingStatusEvent[]> {
    if (cameraIds.length === 0) {
      return [];
    }
    const values = await this.getClient().mget(...cameraIds.map((id) => this.key(id)));
    return cameraIds
      .map((cameraId, index) => ({ cameraId, present: values[index] !== null }))
      .filter((entry) => entry.present)
      .map(({ cameraId }) => ({ cameraId, isRecording: true }));
  }

  async subscribe(listener: (event: RecordingStatusEvent) => void): Promise<() => Promise<void>> {
    const subscriber = new Redis(this.config.redis.url, {
      lazyConnect: true,
      maxRetriesPerRequest: null,
    });
    this.subscriber = subscriber;
    await subscriber.connect();
    await subscriber.subscribe(this.config.redis.statusChannel);
    subscriber.on('message', (channel, payload) => {
      if (channel !== this.config.redis.statusChannel) {
        return;
      }
      try {
        const message = JSON.parse(payload) as ChannelMessage;
        listener({ cameraId: message.camera_id, isRecording: message.is_recording });
      } catch {
        // Ignore malformed messages; the publisher owns the wire format.
      }
    });
    return async () => {
      await subscriber.unsubscribe(this.config.redis.statusChannel);
      await subscriber.quit();
      if (this.subscriber === subscriber) {
        this.subscriber = undefined;
      }
    };
  }

  async clearAll(cameraIds: number[]): Promise<void> {
    if (cameraIds.length === 0) {
      return;
    }
    await this.getClient().del(...cameraIds.map((id) => this.key(id)));
  }

  async close(): Promise<void> {
    await this.client?.quit();
    await this.subscriber?.quit();
    this.client = undefined;
    this.subscriber = undefined;
  }

  async onModuleDestroy(): Promise<void> {
    await this.close();
  }
}
