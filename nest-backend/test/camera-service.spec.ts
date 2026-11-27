import { Test } from '@nestjs/testing';
import { CameraService } from '../src/cameras/camera.service';
import { Camera } from '../src/database/domain/camera';
import {
  CAMERA_REPOSITORY,
  CameraRepository,
  RECORDING_REPOSITORY,
} from '../src/database/repository.tokens';
import { RecordingStatusStore } from '../src/state/state.tokens';
import { JOB_QUEUES, RECORDING_STATUS_STORE } from '../src/state/state.tokens';

const CREATED_AT = '2026-11-27T20:37:14.886Z';

function camera(overrides: Partial<Camera> = {}): Camera {
  return {
    id: 7,
    name: 'Front Door',
    rtsp_url: 'rtsp://camera.local/stream',
    enabled: true,
    created_at: CREATED_AT,
    ...overrides,
  };
}

function repositoryWith(cameras: Camera[] = []): jest.Mocked<CameraRepository> {
  return {
    findAll: jest.fn().mockResolvedValue(cameras),
    findById: jest.fn().mockImplementation(async (id: number) => cameras.find((c) => c.id === id) ?? null),
    create: jest.fn().mockImplementation(async (input) => camera({ ...input, id: 8 })),
    save: jest.fn().mockImplementation(async (value) => value),
    delete: jest.fn().mockResolvedValue(true),
    deleteWithRecordings: jest.fn().mockResolvedValue(true),
  };
}

function statusStoreWith(recordingIds: number[] = []): jest.Mocked<RecordingStatusStore> {
  return {
    setRecording: jest.fn().mockResolvedValue(undefined),
    isRecording: jest.fn().mockImplementation(async (id: number) => recordingIds.includes(id)),
    getAllStatuses: jest.fn().mockImplementation(async (ids: number[]) =>
      ids.filter((id) => recordingIds.includes(id)).map((cameraId) => ({ cameraId, isRecording: true })),
    ),
    subscribe: jest.fn(),
    clearAll: jest.fn().mockResolvedValue(undefined),
    close: jest.fn().mockResolvedValue(undefined),
  };
}

async function serviceWith(
  cameras: Camera[] = [],
  recordingIds: number[] = [],
): Promise<{
  service: CameraService;
  repository: jest.Mocked<CameraRepository>;
  statuses: jest.Mocked<RecordingStatusStore>;
  recordings: { findFailedByCamera: jest.Mock; findAll: jest.Mock };
  queues: { enqueue: jest.Mock; enqueueAndWait: jest.Mock; close: jest.Mock };
}> {
  const repository = repositoryWith(cameras);
  const statuses = statusStoreWith(recordingIds);
  const recordings = {
    findFailedByCamera: jest.fn().mockResolvedValue([]),
    findAll: jest.fn().mockResolvedValue([]),
  };
  const queues = {
    enqueue: jest.fn().mockResolvedValue(undefined),
    enqueueAndWait: jest.fn().mockResolvedValue(true),
    close: jest.fn(),
  };
  const moduleRef = await Test.createTestingModule({
    providers: [
      CameraService,
      { provide: CAMERA_REPOSITORY, useValue: repository },
      { provide: RECORDING_REPOSITORY, useValue: recordings },
      { provide: RECORDING_STATUS_STORE, useValue: statuses },
      { provide: JOB_QUEUES, useValue: queues },
    ],
  }).compile();
  return { service: moduleRef.get(CameraService), repository, statuses, recordings, queues };
}

describe('CameraService', () => {
  it('creates a validated camera with a numeric id and enqueues exactly one start job', async () => {
    const { service, repository, queues } = await serviceWith();

    const created = await service.create({ name: 'Front Door', rtsp_url: 'rtsp://camera.local/stream' });

    expect(created).toEqual({
      id: 8,
      name: 'Front Door',
      rtsp_url: 'rtsp://camera.local/stream',
      enabled: true,
      created_at: CREATED_AT,
      status: 'stopped',
    });
    expect(typeof created.id).toBe('number');
    expect(created.created_at).toBe(CREATED_AT);
    expect(repository.create).toHaveBeenCalledWith({
      name: 'Front Door',
      rtsp_url: 'rtsp://camera.local/stream',
      enabled: true,
    });
    expect(queues.enqueue).toHaveBeenCalledTimes(1);
    expect(queues.enqueue).toHaveBeenCalledWith('recordings', 'start-recording', { cameraId: 8 });
  });

  it('does not enqueue recording for a disabled camera', async () => {
    const { service, repository, queues } = await serviceWith();
    repository.create.mockResolvedValue(camera({ id: 8, enabled: false }));

    await service.create({ name: 'Front Door', rtsp_url: 'rtsp://camera.local/stream', enabled: false });

    expect(queues.enqueue).not.toHaveBeenCalled();
  });

  it.each([
    ['name', ''.padEnd(101, 'x'), 'rtsp://camera.local/stream'],
    ['rtsp_url', '', 'http://camera.local/stream'],
    ['rtsp_url', '', `rtsp://${'x'.repeat(497)}`],
  ])('rejects an invalid %s before allocating an id', async (field, value, url) => {
    const { service, repository, queues } = await serviceWith();
    const input =
      field === 'name'
        ? { name: value, rtsp_url: url }
        : { name: 'Front Door', rtsp_url: url };

    await expect(service.create(input)).rejects.toMatchObject({ field });
    expect(repository.create).not.toHaveBeenCalled();
    expect(queues.enqueue).not.toHaveBeenCalled();
  });

  it('returns an empty array and does not ask Redis for statuses when there are no cameras', async () => {
    const { service, statuses } = await serviceWith();

    await expect(service.findAll()).resolves.toEqual([]);
    expect(statuses.getAllStatuses).not.toHaveBeenCalled();
  });

  it.each([
    [true, 'start-recording'],
    [false, 'stop-recording'],
  ])('re-evaluates recording state on every save of a camera (enabled=%s)', async (enabled, jobName) => {
    const { service, repository, queues } = await serviceWith([camera({ enabled })]);
    const saved = camera({ enabled, name: 'Renamed Door' });

    await service.update(7, { name: 'Renamed Door' });

    expect(repository.save).toHaveBeenCalledWith(saved);
    expect(queues.enqueue).toHaveBeenCalledTimes(1);
    expect(queues.enqueue).toHaveBeenCalledWith('recordings', jobName, { cameraId: 7 });
  });

  it('waits for the stop job before removing files and camera metadata', async () => {
    const { service, queues, repository } = await serviceWith([camera()]);
    const events: string[] = [];
    queues.enqueueAndWait.mockImplementation(async () => {
      events.push('stop-finished');
      return true;
    });
    repository.deleteWithRecordings.mockImplementation(async () => {
      events.push('metadata-deleted');
      return true;
    });

    await expect(service.remove(7)).resolves.toBe(true);

    expect(queues.enqueueAndWait).toHaveBeenCalledWith('recordings', 'stop-recording', { cameraId: 7 }, 5000);
    expect(queues.enqueue).not.toHaveBeenCalled();
    expect(events).toEqual(['stop-finished', 'metadata-deleted']);
  });

  it('derives recording status before the enabled flag for each plain camera object', async () => {
    const cameras = [
      camera({ id: 1, enabled: true }),
      camera({ id: 2, enabled: false }),
      camera({ id: 3, enabled: false }),
    ];
    const { service, statuses } = await serviceWith(cameras, [1, 3]);

    const result = await service.findAll();

    expect(statuses.getAllStatuses).toHaveBeenCalledWith([1, 2, 3]);
    expect(result.map((item) => item.status)).toEqual(['recording', 'disabled', 'recording']);
    expect(result[0]).toEqual({
      id: 1,
      name: 'Front Door',
      rtsp_url: 'rtsp://camera.local/stream',
      enabled: true,
      created_at: CREATED_AT,
      status: 'recording',
    });
  });
});
