import { Inject, Injectable, Logger } from '@nestjs/common';
import { rm } from 'fs/promises';
import { Camera } from '../database/domain/camera';
import {
  CAMERA_REPOSITORY,
  CameraRepository,
  RECORDING_REPOSITORY,
  RecordingRepository,
} from '../database/repository.tokens';
import { siblingGifPath } from '../recordings/recording-files';
import {
  START_RECORDING_JOB,
  STOP_RECORDING_JOB,
} from '../state/job-names';
import { JOB_QUEUES, JobQueues, RECORDING_STATUS_STORE, RecordingStatusStore } from '../state/state.tokens';
import { recordingIdSet } from './status-snapshot';

/** Bound the delete request so an unavailable recorder cannot block it forever. */
const STOP_JOB_TIMEOUT_MS = 5000;

export type CameraStatus = 'recording' | 'stopped' | 'disabled';
export type CameraWithStatus = Camera & { status: CameraStatus };

export interface CameraStatusPayload {
  id: number;
  name: string;
  status: 'recording' | 'stopped';
  is_recording: boolean;
}

export interface CameraStatusSummary {
  id: number;
  name: string;
  is_recording: boolean;
}

export interface CameraErrorRecord {
  id: number;
  filename: string;
  error_message: string;
  created_at: string;
}

function rawUtcIso(value: string): string {
  return value.endsWith('Z') ? `${value.slice(0, -1)}+00:00` : value;
}

async function removeMediaFiles(videoPath: string): Promise<void> {
  await rm(videoPath, { force: true });
  await rm(siblingGifPath(videoPath), { force: true });
}

export class CameraValidationError extends Error {
  constructor(
    readonly field: 'name' | 'rtsp_url' | 'enabled',
    message: string,
  ) {
    super(message);
  }
}

function validateName(value: string): string {
  if (typeof value !== 'string') {
    throw new CameraValidationError('name', 'This field may not be blank.');
  }
  const name = value.trim();
  if (!name) {
    throw new CameraValidationError('name', 'This field may not be blank.');
  }
  if (name.length > 100) {
    throw new CameraValidationError('name', 'Ensure this field has no more than 100 characters.');
  }
  return name;
}

function validateRtspUrl(value: string): string {
  if (typeof value !== 'string') {
    throw new CameraValidationError('rtsp_url', 'This field may not be blank.');
  }
  const rtspUrl = value.trim();
  if (!rtspUrl) {
    throw new CameraValidationError('rtsp_url', 'This field may not be blank.');
  }
  if (rtspUrl.length > 500) {
    throw new CameraValidationError('rtsp_url', 'Ensure this field has no more than 500 characters.');
  }
  if (!rtspUrl.startsWith('rtsp://')) {
    throw new CameraValidationError('rtsp_url', 'URL must start with rtsp://');
  }
  return rtspUrl;
}

function validateEnabled(value: unknown): boolean {
  if (typeof value !== 'boolean') {
    throw new CameraValidationError('enabled', 'Must be a valid boolean.');
  }
  return value;
}

@Injectable()
export class CameraService {
  private readonly logger = new Logger(CameraService.name);

  constructor(
    @Inject(CAMERA_REPOSITORY) private readonly cameras: CameraRepository,
    @Inject(RECORDING_REPOSITORY) private readonly recordings: RecordingRepository,
    @Inject(RECORDING_STATUS_STORE) private readonly statuses: RecordingStatusStore,
    @Inject(JOB_QUEUES) private readonly queues: JobQueues,
  ) {}

  async create(input: {
    name: string;
    rtsp_url: string;
    enabled?: boolean;
  }): Promise<CameraWithStatus> {
    if (input.name === undefined || input.name === null) {
      throw new CameraValidationError('name', 'This field is required.');
    }
    if (input.rtsp_url === undefined || input.rtsp_url === null) {
      throw new CameraValidationError('rtsp_url', 'This field is required.');
    }
    const name = validateName(input.name);
    const rtspUrl = validateRtspUrl(input.rtsp_url);
    const enabled = input.enabled === undefined ? true : validateEnabled(input.enabled);

    const created = await this.cameras.create({ name, rtsp_url: rtspUrl, enabled });
    if (created.enabled) {
      await this.queues.enqueue('recordings', START_RECORDING_JOB, { cameraId: created.id });
    }
    const isRecording = await this.statuses.isRecording(created.id);
    return { ...created, status: this.deriveStatus(created, isRecording) };
  }

  async findAll(): Promise<CameraWithStatus[]> {
    const cameras = await this.cameras.findAll();
    if (cameras.length === 0) {
      return [];
    }
    const events = await this.statuses.getAllStatuses(cameras.map((camera) => camera.id));
    const recordingIds = recordingIdSet(events);
    return cameras.map((camera) => ({
      ...camera,
      status: this.deriveStatus(camera, recordingIds.has(camera.id)),
    }));
  }

  async findById(id: number): Promise<CameraWithStatus | null> {
    const camera = await this.cameras.findById(id);
    if (!camera) {
      return null;
    }
    const isRecording = await this.statuses.isRecording(camera.id);
    return { ...camera, status: this.deriveStatus(camera, isRecording) };
  }

  async update(
    id: number,
    input: { name?: string; rtsp_url?: string; enabled?: boolean },
  ): Promise<CameraWithStatus | null> {
    const camera = await this.cameras.findById(id);
    if (!camera) {
      return null;
    }
    const updated: Camera = { ...camera };
    if (input.name !== undefined) {
      updated.name = validateName(input.name);
    }
    if (input.rtsp_url !== undefined) {
      updated.rtsp_url = validateRtspUrl(input.rtsp_url);
    }
    if (input.enabled !== undefined) {
      updated.enabled = validateEnabled(input.enabled);
    }

    const saved = await this.cameras.save(updated);
    // Django's post_save signal re-evaluates recording state on every save.
    await this.queues.enqueue(
      'recordings',
      saved.enabled ? START_RECORDING_JOB : STOP_RECORDING_JOB,
      { cameraId: saved.id },
    );
    const isRecording = await this.statuses.isRecording(saved.id);
    return { ...saved, status: this.deriveStatus(saved, isRecording) };
  }

  async remove(id: number): Promise<boolean> {
    const camera = await this.cameras.findById(id);
    if (!camera) {
      return false;
    }
    const stopped = await this.queues.enqueueAndWait(
      'recordings',
      STOP_RECORDING_JOB,
      { cameraId: camera.id },
      STOP_JOB_TIMEOUT_MS,
    );
    if (!stopped) {
      this.logger.warn(
        `Stop job for camera ${camera.id} did not finish within ${STOP_JOB_TIMEOUT_MS}ms; ` +
          'deleting metadata and files without a confirmed ffmpeg shutdown',
      );
    }
    const recordings = await this.recordings.findAll(camera.id);
    for (const recording of recordings) {
      await removeMediaFiles(recording.path);
    }
    return this.cameras.deleteWithRecordings(camera.id);
  }

  async errorsFor(id: number): Promise<CameraErrorRecord[] | null> {
    const camera = await this.cameras.findById(id);
    if (!camera) {
      return null;
    }
    const failures = await this.recordings.findFailedByCamera(camera.id, 10);
    return failures.map((recording) => ({
      id: recording.id,
      filename: recording.filename,
      error_message: recording.error_message,
      created_at: rawUtcIso(recording.created_at),
    }));
  }

  async statusFor(id: number): Promise<CameraStatusPayload | null> {
    const camera = await this.cameras.findById(id);
    if (!camera) {
      return null;
    }
    const isRecording = await this.statuses.isRecording(camera.id);
    return {
      id: camera.id,
      name: camera.name,
      status: isRecording ? 'recording' : 'stopped',
      is_recording: isRecording,
    };
  }

  async enqueueStart(id: number): Promise<number | null> {
    const camera = await this.cameras.findById(id);
    if (!camera) {
      return null;
    }
    await this.queues.enqueue('recordings', START_RECORDING_JOB, { cameraId: camera.id });
    return camera.id;
  }

  async enqueueStop(id: number): Promise<number | null> {
    const camera = await this.cameras.findById(id);
    if (!camera) {
      return null;
    }
    await this.queues.enqueue('recordings', STOP_RECORDING_JOB, { cameraId: camera.id });
    return camera.id;
  }

  async statusesForAll(): Promise<CameraStatusSummary[]> {
    const cameras = await this.cameras.findAll();
    if (cameras.length === 0) {
      return [];
    }
    const events = await this.statuses.getAllStatuses(cameras.map((camera) => camera.id));
    const recordingIds = recordingIdSet(events);
    return cameras.map((camera) => ({
      id: camera.id,
      name: camera.name,
      is_recording: recordingIds.has(camera.id),
    }));
  }

  private deriveStatus(camera: Camera, isRecording: boolean): CameraStatus {
    if (isRecording) {
      return 'recording';
    }
    return camera.enabled ? 'stopped' : 'disabled';
  }
}
