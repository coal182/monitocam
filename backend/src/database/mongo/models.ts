import { Connection, Document, Model } from 'mongoose';
import { RecordingStatus } from '../domain/recording';
import { cameraSchema, counterSchema, recordingSchema } from './schemas';

export interface CameraDocument extends Document {
  id: number;
  name: string;
  rtsp_url: string;
  enabled: boolean;
  created_at: Date;
}

export interface RecordingDocument extends Document {
  id: number;
  camera: number;
  filename: string;
  path: string;
  status: RecordingStatus;
  error_message: string;
  start_time: Date | null;
  end_time: Date | null;
  duration: number | null;
  size: number | null;
  has_gif: boolean;
  created_at: Date;
}

export interface CounterDocument extends Document<string> {
  value: number;
}

export interface MongoModels {
  camera: Model<CameraDocument>;
  recording: Model<RecordingDocument>;
  counter: Model<CounterDocument>;
}

/** Models are bound to the injected connection instead of a global mongoose singleton. */
export function createMongoModels(connection: Connection): MongoModels {
  return {
    camera:
      (connection.models.Camera as Model<CameraDocument> | undefined) ??
      connection.model<CameraDocument>('Camera', cameraSchema),
    recording:
      (connection.models.Recording as Model<RecordingDocument> | undefined) ??
      connection.model<RecordingDocument>('Recording', recordingSchema),
    counter:
      (connection.models.Counter as Model<CounterDocument> | undefined) ??
      connection.model<CounterDocument>('Counter', counterSchema),
  };
}

/** Index creation happens at startup; no migration step is required. */
export async function ensureMongoIndexes(connection: Connection): Promise<void> {
  const models = createMongoModels(connection);
  await Promise.all([models.camera.init(), models.recording.init(), models.counter.init()]);
}
