import { existsSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { AppConfig, APP_CONFIG } from '../config/config.tokens';
import { ProcessSpawner } from './process-spawner';
import { PROCESS_SPAWNER } from './worker.tokens';

/**
 * Reusable GIF core. Ticket #15 can call this from the media processor and the
 * GIF endpoints; the recorder calls it inline after a successful fragment.
 */
export interface GifService {
  generate(
    videoPath: string,
    outputPath?: string,
    videoDuration?: number,
    gifTargetDuration?: number,
    fps?: number,
  ): Promise<string | null>;
}

/** Match Django's `Path.with_suffix('.gif')`. */
export function gifPathFor(videoPath: string): string {
  const extension = extname(videoPath);
  return join(dirname(videoPath), `${basename(videoPath, extension)}.gif`);
}

@Injectable()
export class NodeGifService implements GifService {
  private readonly logger = new Logger(NodeGifService.name);

  constructor(
    @Inject(PROCESS_SPAWNER) private readonly spawner: ProcessSpawner,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async generate(
    videoPath: string,
    outputPath: string = gifPathFor(videoPath),
    videoDuration = 0,
    gifTargetDuration: number = this.config.gifTargetDuration,
    fps: number = this.config.gifFps,
  ): Promise<string | null> {
    if (!existsSync(videoPath) || videoDuration <= 0) {
      return null;
    }
    const speed = Math.max(1, Math.floor(videoDuration / gifTargetDuration));
    const timeoutSeconds = Math.max(180, Math.floor(videoDuration / 5)) + 120;
    const filter =
      `setpts=PTS/${speed},fps=${fps},scale=320:-1:flags=lanczos,` +
      'split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse';
    const process = this.spawner.spawn(
      'ffmpeg',
      ['-i', videoPath, '-filter:v', filter, '-loop', '0', outputPath],
      { captureStderr: true },
    );
    const exitCode = await process.wait(timeoutSeconds * 1000);
    if (exitCode === 0 && existsSync(outputPath)) {
      this.logger.log(`Generated GIF ${outputPath}`);
      return outputPath;
    }
    if (exitCode === null) {
      this.logger.warn(`GIF generation timed out after ${timeoutSeconds}s`);
    } else {
      this.logger.warn(
        `GIF generation failed for ${videoPath}: ${process.stderrText(1000).slice(-1000)}`,
      );
    }
    return null;
  }
}
