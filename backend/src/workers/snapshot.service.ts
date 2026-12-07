import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { AppConfig, APP_CONFIG } from '../config/config.tokens';
import { ManagedProcess, ProcessSpawner } from './process-spawner';
import {
  DELAY_PROVIDER,
  DelayProvider,
  PROCESS_REGISTRY,
  PROCESS_SPAWNER,
  ProcessRegistry,
  SnapshotDaemonLike,
} from './worker.tokens';

export const SNAPSHOT_PROCESS_PREFIX = 'snapshot:';
export const SNAPSHOT_BACKOFF_BASE_MS = 1_000;
export const SNAPSHOT_BACKOFF_MAX_MS = 30_000;
/** setTimeout's maximum safe delay: the daemon waits until ffmpeg exits. */
const SNAPSHOT_WAIT_MS = 2_147_483_647;

@Injectable()
export class SnapshotDaemon implements SnapshotDaemonLike {
  private readonly logger = new Logger(SnapshotDaemon.name);
  private readonly running = new Set<number>();

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(PROCESS_SPAWNER) private readonly spawner: ProcessSpawner,
    @Inject(PROCESS_REGISTRY) private readonly registry: ProcessRegistry,
    @Inject(DELAY_PROVIDER) private readonly delay: DelayProvider,
  ) {}

  async start(cameraId: number, rtspUrl: string): Promise<boolean> {
    if (this.registry.terminating) {
      this.logger.warn(`Recorder is shutting down; skipping snapshot for camera ${cameraId}`);
      return false;
    }
    if (this.running.has(cameraId)) {
      this.logger.warn(`Snapshot already running for camera ${cameraId}`);
      return false;
    }
    this.running.add(cameraId);

    const directory = join(this.config.recordingsPath, `camera_${cameraId}`);
    mkdirSync(directory, { recursive: true });
    const output = join(directory, 'snapshot.jpg');
    const args = [
      '-rtsp_transport',
      'udp',
      '-timeout',
      '3000000',
      '-i',
      rtspUrl,
      '-vf',
      'fps=1/2',
      '-q:v',
      '5',
      '-update',
      '1',
      '-y',
      output,
    ];
    let first: ManagedProcess | undefined;
    try {
      first = this.launch(cameraId, args);
    } catch (error) {
      this.logger.error(`Could not start snapshot for camera ${cameraId}: ${String(error)}`);
    }
    void this.supervise(cameraId, args, first).catch((error) => {
      this.logger.error(`Snapshot daemon for camera ${cameraId} stopped: ${String(error)}`);
    });
    return true;
  }

  async stop(cameraId: number): Promise<boolean> {
    this.running.delete(cameraId);
    const key = `${SNAPSHOT_PROCESS_PREFIX}${cameraId}`;
    const process = this.registry.get(key);
    if (!process) {
      return false;
    }
    this.registry.unregister(key);
    await process.terminate();
    return true;
  }

  private launch(cameraId: number, args: string[]): ManagedProcess {
    const process = this.spawner.spawn('ffmpeg', args, { detached: true });
    this.registry.register(`${SNAPSHOT_PROCESS_PREFIX}${cameraId}`, process);
    return process;
  }

  private async supervise(
    cameraId: number,
    args: string[],
    first: ManagedProcess | undefined,
  ): Promise<void> {
    const key = `${SNAPSHOT_PROCESS_PREFIX}${cameraId}`;
    let process: ManagedProcess | undefined = first;
    let backoff = SNAPSHOT_BACKOFF_BASE_MS;
    while (this.running.has(cameraId) && !this.registry.terminating) {
      try {
        if (process) {
          await process.wait(SNAPSHOT_WAIT_MS);
        }
      } catch (error) {
        this.logger.warn(`Snapshot ffmpeg for camera ${cameraId} failed: ${String(error)}`);
      }
      this.registry.unregister(key);
      process = undefined;
      if (!this.running.has(cameraId) || this.registry.terminating || this.registry.get(key)) {
        return;
      }
      await this.delay.wait(backoff);
      if (!this.running.has(cameraId) || this.registry.terminating) {
        return;
      }
      try {
        process = this.launch(cameraId, args);
      } catch (error) {
        this.logger.error(`Could not start snapshot for camera ${cameraId}: ${String(error)}`);
      }
      backoff = Math.min(backoff * 2, SNAPSHOT_BACKOFF_MAX_MS);
    }
  }
}
