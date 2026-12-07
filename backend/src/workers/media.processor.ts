import { existsSync } from 'node:fs';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { positiveId } from '../common/positive-id';
import { AppConfig, APP_CONFIG } from '../config/config.tokens';
import { RECORDING_REPOSITORY, RecordingRepository } from '../database/repository.tokens';
import { siblingGifPath } from '../recordings/recording-files';
import { GENERATE_GIF_JOB } from '../state/job-names';
import { QueueJob } from '../state/state.tokens';
import { GifService } from './gif.service';
import { GIF_SERVICE } from './worker.tokens';

function recordingIdFrom(data: unknown): number | null {
  if (typeof data !== 'object' || data === null) {
    return null;
  }
  return positiveId((data as { recordingId: unknown }).recordingId);
}

/** Media queue processor: on-demand GIF generation for one recording. */
@Injectable()
export class MediaProcessor {
  private readonly logger = new Logger(MediaProcessor.name);

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(RECORDING_REPOSITORY) private readonly recordings: RecordingRepository,
    @Inject(GIF_SERVICE) private readonly gif: GifService,
  ) {}

  async process(job: QueueJob): Promise<boolean> {
    if (job.name !== GENERATE_GIF_JOB) {
      this.logger.warn(`Unknown media job ${job.name}`);
      return false;
    }
    const recordingId = recordingIdFrom(job.data);
    if (recordingId === null) {
      this.logger.warn('Invalid media job data');
      return false;
    }

    const recording = await this.recordings.findById(recordingId);
    if (!recording) {
      this.logger.warn(`Recording ${recordingId} not found`);
      return false;
    }
    if (existsSync(siblingGifPath(recording.path))) {
      return true;
    }

    const duration =
      recording.duration !== null && recording.duration > 0
        ? recording.duration
        : this.config.fragmentDuration;
    const generated = await this.gif.generate(
      recording.path,
      undefined,
      duration,
      this.config.gifTargetDuration,
      this.config.gifFps,
    );
    if (!generated) {
      return false;
    }

    await this.recordings.save({ ...recording, has_gif: true });
    return true;
  }
}
