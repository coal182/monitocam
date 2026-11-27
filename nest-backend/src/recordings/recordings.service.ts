import { Inject, Injectable } from '@nestjs/common';
import { existsSync, unlinkSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { Recording } from '../database/domain/recording';
import { RECORDING_REPOSITORY, RecordingRepository } from '../database/repository.tokens';

export const RECORDING_NOT_FOUND_DETAIL = 'No Recording matches the given query.';
export const RECORDING_FILE_NOT_FOUND_DETAIL = 'Recording file not found';

export class RecordingNotFoundError extends Error {
  constructor() {
    super(RECORDING_NOT_FOUND_DETAIL);
  }
}

export class RecordingFileNotFoundError extends Error {
  constructor() {
    super(RECORDING_FILE_NOT_FOUND_DETAIL);
  }
}

function siblingGifPath(videoPath: string): string {
  return join(dirname(videoPath), `${basename(videoPath, extname(videoPath))}.gif`);
}

function removeIfExists(filePath: string): void {
  if (existsSync(filePath)) {
    unlinkSync(filePath);
  }
}

@Injectable()
export class RecordingsService {
  constructor(
    @Inject(RECORDING_REPOSITORY) private readonly recordings: RecordingRepository,
  ) {}

  findAll(cameraId?: number): Promise<Recording[]> {
    return this.recordings.findAll(cameraId);
  }

  async findById(id: number): Promise<Recording> {
    const recording = await this.recordings.findById(id);
    if (!recording) {
      throw new RecordingNotFoundError();
    }
    return recording;
  }

  async getFile(id: number): Promise<{ recording: Recording; path: string }> {
    const recording = await this.findById(id);
    if (!existsSync(recording.path)) {
      throw new RecordingFileNotFoundError();
    }
    return { recording, path: recording.path };
  }

  async remove(id: number): Promise<void> {
    const recording = await this.findById(id);
    removeIfExists(recording.path);
    removeIfExists(siblingGifPath(recording.path));
    await this.recordings.delete(id);
  }
}
