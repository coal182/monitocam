import { Controller, Get, Inject, OnModuleDestroy, Res } from '@nestjs/common';
import { Response } from 'express';
import { CAMERA_REPOSITORY, CameraRepository } from '../database/repository.tokens';
import { RECORDING_STATUS_STORE, RecordingStatusStore } from '../state/state.tokens';

const KEEPALIVE_INTERVAL_MS = 30_000;
const KEEPALIVE = ': keepalive\n\n';

/** json.dumps' default separators, which the Angular SSE parser consumes verbatim. */
function pythonJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(pythonJson).join(', ')}]`;
  }
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value)
      .map(([key, item]) => `${JSON.stringify(key)}: ${pythonJson(item)}`)
      .join(', ')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Dedicated SSE route. It lives outside CamerasController so the streaming
 * response cannot be captured by that controller's `:id/` route.
 */
@Controller('cameras')
export class CameraEventsController implements OnModuleDestroy {
  private readonly streams = new Set<() => void>();

  constructor(
    @Inject(CAMERA_REPOSITORY) private readonly cameras: CameraRepository,
    @Inject(RECORDING_STATUS_STORE) private readonly statuses: RecordingStatusStore,
  ) {}

  @Get('events/')
  async events(@Res() response: Response): Promise<void> {
    let unsubscribe: (() => Promise<void>) | undefined;
    let timer: NodeJS.Timeout | undefined;
    let disconnected = false;
    let stopped = false;

    const stop = async (): Promise<void> => {
      if (stopped) {
        return;
      }
      stopped = true;
      if (timer) {
        clearInterval(timer);
      }
      this.streams.delete(stop);
      await unsubscribe?.();
    };
    this.streams.add(stop);

    response.on('close', () => {
      disconnected = true;
      void stop();
    });

    const subscription = await this.statuses.subscribe((event) => {
      if (disconnected) {
        return;
      }
      const payload = pythonJson({
        camera_id: Number(event.cameraId),
        is_recording: event.isRecording,
      });
      response.write(`data: ${payload}\n\n`);
    });
    unsubscribe = subscription;
    if (disconnected || stopped) {
      await subscription();
      return;
    }

    const cameras = await this.cameras.findAll();
    const active = await this.statuses.getAllStatuses(cameras.map((camera) => camera.id));
    const recordingIds = new Set(
      active.filter((event) => event.isRecording).map((event) => event.cameraId),
    );
    const snapshot = cameras.map((camera) => ({
      id: camera.id,
      is_recording: recordingIds.has(camera.id),
    }));

    response.setHeader('Content-Type', 'text/event-stream');
    response.setHeader('Cache-Control', 'no-cache');
    response.setHeader('X-Accel-Buffering', 'no');
    response.write(`data: ${pythonJson(snapshot)}\n\n`);

    timer = setInterval(() => {
      if (!disconnected) {
        response.write(KEEPALIVE);
      }
    }, KEEPALIVE_INTERVAL_MS);
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.all([...this.streams].map((stop) => stop()));
  }
}
