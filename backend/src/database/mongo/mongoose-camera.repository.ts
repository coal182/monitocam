import { Inject, Injectable } from '@nestjs/common';
import { ClientSession, Connection, Model } from 'mongoose';
import { MONGOOSE_CONNECTION } from '../database.tokens';
import { Camera, NewCamera } from '../domain/camera';
import {
  CameraRepository,
  CounterRepository,
  COUNTER_REPOSITORY,
} from '../repository.tokens';
import { mapCameraDocument } from './mappers';
import { CameraDocument, RecordingDocument } from './models';
import { CAMERA_MODEL, RECORDING_MODEL } from './mongo.tokens';

@Injectable()
export class MongooseCameraRepository implements CameraRepository {
  constructor(
    @Inject(CAMERA_MODEL) private readonly cameras: Model<CameraDocument>,
    @Inject(RECORDING_MODEL) private readonly recordings: Model<RecordingDocument>,
    @Inject(COUNTER_REPOSITORY) private readonly counter: CounterRepository,
    @Inject(MONGOOSE_CONNECTION) private readonly connection: Connection,
  ) {}

  async findAll(): Promise<Camera[]> {
    const documents = await this.cameras.find().sort({ created_at: -1 }).exec();
    return documents.map(mapCameraDocument);
  }

  async findById(id: number): Promise<Camera | null> {
    const document = await this.cameras.findOne({ id }).exec();
    return document ? mapCameraDocument(document) : null;
  }

  async create(input: NewCamera): Promise<Camera> {
    const id = await this.counter.next('cameras');
    const document = await this.cameras.create({ ...input, id, created_at: new Date() });
    return mapCameraDocument(document);
  }

  async save(camera: Camera): Promise<Camera> {
    const document = await this.cameras
      .findOneAndUpdate(
        { id: camera.id },
        { $set: { name: camera.name, rtsp_url: camera.rtsp_url, enabled: camera.enabled } },
        { new: true },
      )
      .exec();
    if (!document) {
      throw new Error(`Camera ${camera.id} not found`);
    }
    return mapCameraDocument(document);
  }

  async delete(id: number): Promise<boolean> {
    const result = await this.cameras.deleteOne({ id }).exec();
    return result.deletedCount > 0;
  }

  /** Metadata-only deletion is atomic; media files are handled by the service. */
  async deleteWithRecordings(id: number): Promise<boolean> {
    const session = await this.connection.startSession();
    let deleted = false;
    try {
      await session.withTransaction(async () => {
        deleted = await this.deleteWithinSession(id, session);
      });
    } finally {
      await session.endSession();
    }
    return deleted;
  }

  private async deleteWithinSession(id: number, session: ClientSession): Promise<boolean> {
    const camera = await this.cameras.findOne({ id }).session(session).exec();
    if (!camera) {
      return false;
    }

    await this.recordings.deleteMany({ camera: id }).session(session).exec();
    await this.cameras.deleteOne({ _id: camera._id }).session(session).exec();
    return true;
  }
}
