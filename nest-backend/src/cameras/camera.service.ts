import { Inject, Injectable } from '@nestjs/common';
import { Camera, NewCamera } from '../database/domain/camera';
import { CAMERA_REPOSITORY, CameraRepository } from '../database/repository.tokens';
import { JOB_QUEUES, JobQueues, RECORDING_STATUS_STORE, RecordingStatusStore } from '../state/state.tokens';

export type CameraStatus = 'recording' | 'stopped' | 'disabled';
export type CameraWithStatus = Camera & { status: CameraStatus };

export class CameraValidationError extends Error {
  constructor(
    readonly field: 'name' | 'rtsp_url',
    message: string,
  ) {
    super(message);
  }
}

@Injectable()
export class CameraService {
  constructor(
    @Inject(CAMERA_REPOSITORY) private readonly cameras: CameraRepository,
    @Inject(RECORDING_STATUS_STORE) private readonly statuses: RecordingStatusStore,
    @Inject(JOB_QUEUES) private readonly queues: JobQueues,
  ) {}

  async create(input: {
    name: string;
    rtsp_url: string;
    enabled?: boolean;
  }): Promise<CameraWithStatus> {
    if (input.name === undefined) {
      throw new CameraValidationError('name', 'This field is required.');
    }
    if (input.rtsp_url === undefined) {
      throw new CameraValidationError('rtsp_url', 'This field is required.');
    }
    const name = input.name.trim();
    const rtspUrl = input.rtsp_url.trim();
    if (!name) {
      throw new CameraValidationError('name', 'This field may not be blank.');
    }
    if (name.length > 100) {
      throw new CameraValidationError('name', 'Ensure this field has no more than 100 characters.');
    }
    if (!rtspUrl) {
      throw new CameraValidationError('rtsp_url', 'This field may not be blank.');
    }
    if (rtspUrl.length > 500) {
      throw new CameraValidationError('rtsp_url', 'Ensure this field has no more than 500 characters.');
    }
    if (!rtspUrl.startsWith('rtsp://')) {
      throw new CameraValidationError('rtsp_url', 'URL must start with rtsp://');
    }

    const created = await this.cameras.create({ name, rtsp_url: rtspUrl, enabled: input.enabled ?? true });
    if (created.enabled) {
      await this.queues.enqueue('recordings', 'start-recording', { cameraId: created.id });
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
    const recordingIds = new Set(events.filter((event) => event.isRecording).map((event) => event.cameraId));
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

  private deriveStatus(camera: Camera, isRecording: boolean): CameraStatus {
    if (isRecording) {
      return 'recording';
    }
    return camera.enabled ? 'stopped' : 'disabled';
  }
}
