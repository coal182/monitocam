import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import type { Connection, Model } from 'mongoose';
import { AppConfig, APP_CONFIG } from '../config/config.tokens';
import { MONGOOSE_CONNECTION } from './database.tokens';
import type { CameraDocument, CounterDocument, RecordingDocument } from './mongo/models';
import { CAMERA_MODEL, COUNTER_MODEL, RECORDING_MODEL } from './mongo/mongo.tokens';

const SERVER_SELECTION_TIMEOUT_MS = 5000;

@Injectable()
export class PersistenceInitializer implements OnModuleInit {
  constructor(
    @Inject(MONGOOSE_CONNECTION) private readonly connection: Connection,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(CAMERA_MODEL) private readonly camera: Model<CameraDocument>,
    @Inject(RECORDING_MODEL) private readonly recording: Model<RecordingDocument>,
    @Inject(COUNTER_MODEL) private readonly counter: Model<CounterDocument>,
  ) {}

  async onModuleInit(): Promise<void> {
    // Unit tests replace repositories with fakes and must not dial MongoDB.
    // Some config tests clear NODE_ENV, so detect Jest explicitly as well.
    const jestRunWithoutProduction = process.env.JEST_WORKER_ID !== undefined && process.env.NODE_ENV !== 'production';
    if (process.env.NODE_ENV === 'test' || jestRunWithoutProduction) {
      return;
    }
    if (this.connection.readyState === 0) {
      await this.connection.openUri(this.config.mongoUri, {
        serverSelectionTimeoutMS: SERVER_SELECTION_TIMEOUT_MS,
      });
    }
    await Promise.all([this.camera.init(), this.recording.init(), this.counter.init()]);
  }
}
