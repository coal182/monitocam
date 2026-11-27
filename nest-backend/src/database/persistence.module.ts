import { Module } from '@nestjs/common';
import { DatabaseModule } from './database.module';
import { MONGOOSE_CONNECTION } from './database.tokens';
import { createMongoModels } from './mongo/models';
import { CAMERA_MODEL, COUNTER_MODEL, RECORDING_MODEL } from './mongo/mongo.tokens';
import { MongooseCameraRepository } from './mongo/mongoose-camera.repository';
import { MongooseCounterRepository } from './mongo/mongoose-counter.repository';
import { MongooseRecordingRepository } from './mongo/mongoose-recording.repository';
import { PersistenceInitializer } from './persistence.initializer';
import {
  CAMERA_REPOSITORY,
  COUNTER_REPOSITORY,
  RECORDING_REPOSITORY,
} from './repository.tokens';

/**
 * The only module allowed to bind Mongoose models and adapters. Domain modules
 * inject the repository tokens and receive plain objects, never documents.
 */
@Module({
  imports: [DatabaseModule],
  providers: [
    {
      provide: CAMERA_MODEL,
      useFactory: (connection: Parameters<typeof createMongoModels>[0]) =>
        createMongoModels(connection).camera,
      inject: [MONGOOSE_CONNECTION],
    },
    {
      provide: RECORDING_MODEL,
      useFactory: (connection: Parameters<typeof createMongoModels>[0]) =>
        createMongoModels(connection).recording,
      inject: [MONGOOSE_CONNECTION],
    },
    {
      provide: COUNTER_MODEL,
      useFactory: (connection: Parameters<typeof createMongoModels>[0]) =>
        createMongoModels(connection).counter,
      inject: [MONGOOSE_CONNECTION],
    },
    { provide: COUNTER_REPOSITORY, useClass: MongooseCounterRepository },
    { provide: CAMERA_REPOSITORY, useClass: MongooseCameraRepository },
    { provide: RECORDING_REPOSITORY, useClass: MongooseRecordingRepository },
    PersistenceInitializer,
  ],
  exports: [CAMERA_REPOSITORY, RECORDING_REPOSITORY, COUNTER_REPOSITORY],
})
export class PersistenceModule {}
