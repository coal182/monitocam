import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { AppConfig, APP_CONFIG } from '../config/config.tokens';
import { CameraRepository, CAMERA_REPOSITORY, RecordingRepository, RECORDING_REPOSITORY } from '../database/repository.tokens';
import { JOB_QUEUES, JobQueues, RECORDING_STATUS_STORE, RecordingStatusStore } from '../state/state.tokens';
import { GifService } from './gif.service';
import { ProcessSpawner, STDERR_CAPTURE_LIMIT } from './process-spawner';
import {
  CLOCK,
  Clock,
  DELAY_PROVIDER,
  DelayProvider,
  GIF_SERVICE,
  PROCESS_REGISTRY,
  PROCESS_SPAWNER,
  ProcessRegistry,
  SNAPSHOT_DAEMON,
  SnapshotDaemonLike,
} from './worker.tokens';

export const START_RECORDING_JOB = 'start-recording';
export const STOP_RECORDING_JOB = 'stop-recording';
export const RETRY_DELAY_MS = 30_000;

/** BullMQ jobs are duck-typed so tests need no BullMQ Job instance. */
export interface QueueJob {
  name: string;
  data: unknown;
}

export interface RecordingJobData {
  cameraId: number;
}

/** Keep Django's `isalnum() or c in "_-"` rule, including unicode names. */
export function sanitizeCameraName(name: string): string {
  return Array.from(name)
    .filter((character) => /[\p{L}\p{N}_-]/u.test(character))
    .join('');
}

function localMinute(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const value: Record<string, string> = {};
  for (const part of parts) {
    if (part.type !== 'literal') {
      value[part.type] = part.value;
    }
  }
  return `${value.year}-${value.month}-${value.day}_${value.hour}-${value.minute}`;
}

function asDate(value: string | Date | null): Date | null {
  if (value === null) {
    return null;
  }
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function cameraIdFrom(data: unknown): number | null {
  if (typeof data !== 'object' || data === null) {
    return null;
  }
  const cameraId = (data as RecordingJobData).cameraId;
  return Number.isInteger(cameraId) && (cameraId as number) > 0 ? cameraId : null;
}

@Injectable()
export class RecordingProcessor {
  private readonly logger = new Logger(RecordingProcessor.name);

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(CAMERA_REPOSITORY) private readonly cameras: CameraRepository,
    @Inject(RECORDING_REPOSITORY) private readonly recordings: RecordingRepository,
    @Inject(RECORDING_STATUS_STORE) private readonly statuses: RecordingStatusStore,
    @Inject(JOB_QUEUES) private readonly queues: JobQueues,
    @Inject(PROCESS_SPAWNER) private readonly spawner: ProcessSpawner,
    @Inject(PROCESS_REGISTRY) private readonly registry: ProcessRegistry,
    @Inject(DELAY_PROVIDER) private readonly delay: DelayProvider,
    @Inject(GIF_SERVICE) private readonly gif: GifService,
    @Inject(SNAPSHOT_DAEMON) private readonly snapshot: SnapshotDaemonLike,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /** Queue-facing entry point for both recording jobs. */
  async process(job: QueueJob): Promise<boolean> {
    const cameraId = cameraIdFrom(job.data);
    if (cameraId === null) {
      this.logger.warn(`Invalid recording job data for ${job.name}`);
      return false;
    }
    if (job.name === STOP_RECORDING_JOB) {
      return this.stop(cameraId);
    }
    if (job.name !== START_RECORDING_JOB) {
      this.logger.warn(`Unknown recording job ${job.name}`);
      return false;
    }
    return this.start(cameraId);
  }

  private async start(cameraId: number): Promise<boolean> {
    if (this.registry.terminating) {
      this.logger.warn('Recorder is shutting down; skipping new fragment');
      return false;
    }
    const camera = await this.cameras.findById(cameraId);
    if (!camera) {
      this.logger.warn(`Camera ${cameraId} not found`);
      return false;
    }
    if (!camera.enabled) {
      this.logger.warn(`Camera ${cameraId} disabled, skipping recording`);
      return false;
    }

    const startedAt = this.clock.now();
    const filename = `${sanitizeCameraName(camera.name)}_${localMinute(startedAt, this.config.timeZone)}.mp4`;
    const directory = join(this.config.recordingsPath, `camera_${cameraId}`);
    const output = join(directory, filename);
    mkdirSync(directory, { recursive: true });

    const process = this.spawner.spawn(
      'ffmpeg',
      [
        '-rtsp_transport',
        'udp',
        '-i',
        camera.rtsp_url,
        '-c:v',
        'copy',
        '-an',
        '-f',
        'mp4',
        '-movflags',
        '+frag_keyframe+empty_moov+default_base_moof',
        '-t',
        String(this.config.fragmentDuration),
        output,
      ],
      { captureStderr: true, detached: true },
    );
    const key = `recording:${cameraId}`;
    this.registry.register(key, process);
    await this.statuses.setRecording(cameraId, true);
    await this.snapshot.start(cameraId, camera.rtsp_url);

    const recording = await this.recordings.create({
      camera: cameraId,
      filename,
      path: output,
      status: 'running',
      start_time: startedAt,
    });

    const exitCode = await process.wait((this.config.fragmentDuration + 300) * 1000);
    this.registry.unregister(key);
    await this.statuses.setRecording(cameraId, false);

    await this.finalize(recording, exitCode, process.stderrText(STDERR_CAPTURE_LIMIT));
    await this.chainNext(cameraId, exitCode);
    return true;
  }

  private async finalize(
    recording: Awaited<ReturnType<RecordingRepository['findById']>>,
    exitCode: number | null,
    errorText: string,
  ): Promise<void> {
    if (recording === null) {
      return;
    }
    const startedAt = asDate(recording.start_time);
    if (exitCode === 0 && existsSync(recording.path)) {
      const endedAt = this.clock.now();
      const finalized = {
        ...recording,
        status: 'completed' as const,
        end_time: endedAt.toISOString(),
        duration: startedAt ? Math.floor((endedAt.getTime() - startedAt.getTime()) / 1000) : null,
        size: statSync(recording.path).size,
      };
      await this.recordings.save(finalized);
      const gifPath = await this.gif.generate(
        finalized.path,
        undefined,
        finalized.duration && finalized.duration > 0 ? finalized.duration : this.config.fragmentDuration,
        this.config.gifTargetDuration,
        this.config.gifFps,
      );
      if (gifPath) {
        await this.recordings.save({ ...finalized, has_gif: true });
      }
      return;
    }
    if (exitCode !== 0) {
      const endedAt = this.clock.now();
      await this.recordings.save({
        ...recording,
        status: 'failed',
        error_message: errorText || 'Unknown error',
        end_time: endedAt.toISOString(),
        duration: startedAt ? Math.floor((endedAt.getTime() - startedAt.getTime()) / 1000) : null,
      });
      return;
    }
    this.logger.warn(`Video file missing for recording ${recording.id}: ${recording.path}`);
  }

  private async chainNext(cameraId: number, exitCode: number | null): Promise<void> {
    if (this.registry.terminating) {
      return;
    }
    if (exitCode !== 0) {
      await this.delay.wait(RETRY_DELAY_MS);
    }
    if (this.registry.terminating) {
      return;
    }
    const camera = await this.cameras.findById(cameraId);
    if (camera?.enabled) {
      await this.queues.enqueue('recordings', START_RECORDING_JOB, { cameraId });
    }
  }

  private async stop(cameraId: number): Promise<boolean> {
    const key = `recording:${cameraId}`;
    const process = this.registry.get(key);
    if (process) {
      await process.terminate();
      this.registry.unregister(key);
    }
    await this.snapshot.stop(cameraId);
    await this.statuses.setRecording(cameraId, false);

    const open = (await this.recordings.findAll(cameraId))
      .filter((recording) => recording.end_time === null)
      .sort((a, b) => Date.parse(b.start_time ?? b.created_at) - Date.parse(a.start_time ?? a.created_at))[0];
    if (open) {
      const endedAt = this.clock.now();
      const startedAt = asDate(open.start_time);
      await this.recordings.save({
        ...open,
        end_time: endedAt.toISOString(),
        duration: startedAt ? Math.floor((endedAt.getTime() - startedAt.getTime()) / 1000) : null,
        size: existsSync(open.path) ? statSync(open.path).size : open.size,
      });
    }
    return process !== undefined;
  }
}
