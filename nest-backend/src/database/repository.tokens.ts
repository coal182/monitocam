import { Camera, NewCamera } from './domain/camera';
import { NewRecording, Recording } from './domain/recording';

/** Storage seam for cameras. Implementations map documents to plain objects. */
export interface CameraRepository {
  findAll(): Promise<Camera[]>;
  findById(id: number): Promise<Camera | null>;
  create(input: NewCamera): Promise<Camera>;
  save(camera: Camera): Promise<Camera>;
  delete(id: number): Promise<boolean>;
  deleteWithRecordings(id: number): Promise<CameraDeletionResult>;
}

export interface CameraDeletionResult {
  deleted: boolean;
  /** Plain recordings as they existed before deletion. */
  recordings: Recording[];
}

/** Transaction-scoped recording writes; the adapter owns the Mongo session. */
export interface RecordingWriteTransaction {
  findOlderThan(cutoff: Date): Promise<Recording[]>;
  deleteMany(ids: number[]): Promise<number>;
}

/** Read/write seam for recordings; camera names are resolved inside the adapter. */
export interface RecordingRepository {
  findAll(cameraId?: number): Promise<Recording[]>;
  /** Newest failed fragments for one camera, capped at the requested limit. */
  findFailedByCamera(cameraId: number, limit: number): Promise<Recording[]>;
  findById(id: number): Promise<Recording | null>;
  create(input: NewRecording): Promise<Recording>;
  save(recording: Recording): Promise<Recording>;
  delete(id: number): Promise<boolean>;
  deleteByCamera(cameraId: number): Promise<number>;
  withTransaction<T>(work: (transaction: RecordingWriteTransaction) => Promise<T>): Promise<T>;
}

/** Atomic numeric identifier allocator backed by a counter document. */
export interface CounterRepository {
  next(scope: string): Promise<number>;
}

export const CAMERA_REPOSITORY = Symbol('CAMERA_REPOSITORY');
export const RECORDING_REPOSITORY = Symbol('RECORDING_REPOSITORY');
export const COUNTER_REPOSITORY = Symbol('COUNTER_REPOSITORY');
