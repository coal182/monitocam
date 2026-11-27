import { Inject, Injectable } from '@nestjs/common';
import { AppConfig, APP_CONFIG } from '../config/config.tokens';
import { RECORDING_REPOSITORY, RecordingRepository } from '../database/repository.tokens';
import { cleanupCutoff } from './cleanup-cutoff';
import { removeRecordingFiles } from './recording-files';

export interface CleanupResult {
  deleted: number;
  days: number;
}

/** Shared by the HTTP cleanup route and the maintenance processor. */
@Injectable()
export class CleanupService {
  constructor(
    @Inject(RECORDING_REPOSITORY) private readonly recordings: RecordingRepository,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async cleanup(days: number): Promise<CleanupResult> {
    const cutoff = cleanupCutoff(days, this.config.timeZone);
    const deleted = await this.recordings.withTransaction(async (transaction) => {
      const matches = await transaction.findOlderThan(cutoff);
      for (const recording of matches) {
        removeRecordingFiles(recording.path);
      }
      return transaction.deleteMany(matches.map((recording) => recording.id));
    });
    return { deleted, days };
  }
}
