import { Inject, Injectable } from '@nestjs/common';
import { ClientSession, Connection, Model } from 'mongoose';
import { AppConfig, APP_CONFIG } from '../../config/config.tokens';
import { MONGOOSE_CONNECTION } from '../database.tokens';
import { NewRecording, Recording } from '../domain/recording';
import {
  CounterRepository,
  COUNTER_REPOSITORY,
  RecordingRepository,
  RecordingWriteTransaction,
} from '../repository.tokens';
import { mapRecordingDocument, resolveCameraNames } from './mappers';
import { CameraDocument, RecordingDocument } from './models';
import { CAMERA_MODEL, RECORDING_MODEL } from './mongo.tokens';

@Injectable()
export class MongooseRecordingRepository implements RecordingRepository {
  constructor(
    @Inject(RECORDING_MODEL) private readonly recordings: Model<RecordingDocument>,
    @Inject(CAMERA_MODEL) private readonly cameras: Model<CameraDocument>,
    @Inject(COUNTER_REPOSITORY) private readonly counter: CounterRepository,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(MONGOOSE_CONNECTION) private readonly connection: Connection,
  ) {}

  async findAll(cameraId?: number): Promise<Recording[]> {
    const filter = cameraId === undefined ? {} : { camera: cameraId };
    const documents = await this.recordings.find(filter).sort({ created_at: -1 }).exec();
    return this.mapDocuments(documents);
  }

  async findFailedByCamera(cameraId: number, limit: number): Promise<Recording[]> {
    const documents = await this.recordings
      .find({ camera: cameraId, status: 'failed' })
      .sort({ created_at: -1 })
      .limit(limit)
      .exec();
    return this.mapDocuments(documents);
  }

  async findById(id: number): Promise<Recording | null> {
    const document = await this.recordings.findOne({ id }).exec();
    if (!document) {
      return null;
    }
    const names = await resolveCameraNames(this.cameras, [document.camera]);
    return mapRecordingDocument(document, names.get(document.camera), this.config.timeZone);
  }

  async create(input: NewRecording): Promise<Recording> {
    const id = await this.counter.next('recordings');
    const document = await this.recordings.create({
      ...input,
      id,
      status: input.status ?? 'running',
      error_message: input.error_message ?? '',
      start_time: input.start_time ?? null,
      end_time: input.end_time ?? null,
      duration: input.duration ?? null,
      size: input.size ?? null,
      has_gif: input.has_gif ?? false,
      created_at: new Date(),
    });
    return this.findById(id) as Promise<Recording>;
  }

  async save(recording: Recording): Promise<Recording> {
    const document = await this.recordings
      .findOneAndUpdate(
        { id: recording.id },
        {
          $set: {
            camera: recording.camera,
            filename: recording.filename,
            path: recording.path,
            status: recording.status,
            error_message: recording.error_message,
            start_time: recording.start_time,
            end_time: recording.end_time,
            duration: recording.duration,
            size: recording.size,
            has_gif: recording.has_gif,
          },
        },
        { new: true },
      )
      .exec();
    if (!document) {
      throw new Error(`Recording ${recording.id} not found`);
    }
    const names = await resolveCameraNames(this.cameras, [document.camera]);
    return mapRecordingDocument(document, names.get(document.camera), this.config.timeZone);
  }

  async delete(id: number): Promise<boolean> {
    const result = await this.recordings.deleteOne({ id }).exec();
    return result.deletedCount > 0;
  }

  async deleteByCamera(cameraId: number): Promise<number> {
    const result = await this.recordings.deleteMany({ camera: cameraId }).exec();
    return result.deletedCount;
  }

  /**
   * One session covers the whole unit of work, so a failure in the caller's
   * callback (for example while removing media) aborts every document write.
   */
  async withTransaction<T>(work: (transaction: RecordingWriteTransaction) => Promise<T>): Promise<T> {
    const session = await this.connection.startSession();
    let result!: T;
    try {
      await session.withTransaction(async () => {
        result = await work({
          findOlderThan: (cutoff) => this.findOlderThanWithinSession(cutoff, session),
          deleteMany: (ids) => this.deleteManyWithinSession(ids, session),
        });
      });
    } finally {
      await session.endSession();
    }
    return result;
  }

  private findOlderThanWithinSession(cutoff: Date, session: ClientSession): Promise<Recording[]> {
    const query = this.recordings.find({ created_at: { $lt: cutoff } }).session(session);
    return query.exec().then((documents) => this.mapDocuments(documents, session));
  }

  private async deleteManyWithinSession(ids: number[], session: ClientSession): Promise<number> {
    const result = await this.recordings.deleteMany({ id: { $in: ids } }).session(session).exec();
    return result.deletedCount;
  }

  private async mapDocuments(
    documents: RecordingDocument[],
    session?: ClientSession | null,
  ): Promise<Recording[]> {
    const names = await resolveCameraNames(
      this.cameras,
      documents.map((document) => document.camera),
      session,
    );
    return documents.map((document) =>
      mapRecordingDocument(document, names.get(document.camera), this.config.timeZone),
    );
  }
}
