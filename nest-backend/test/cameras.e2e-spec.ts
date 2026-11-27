import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { loadConfig } from '../src/config/app-config';
import { APP_CONFIG } from '../src/config/config.tokens';
import { configureApp } from '../src/configure-app';
import { Camera } from '../src/database/domain/camera';
import { Recording } from '../src/database/domain/recording';
import {
  CAMERA_REPOSITORY,
  CameraRepository,
  RECORDING_REPOSITORY,
} from '../src/database/repository.tokens';
import { JOB_QUEUES, RECORDING_STATUS_STORE } from '../src/state/state.tokens';

const AUTH_ENV_KEYS = ['AUTH_USERNAME', 'AUTH_PASSWORD', 'NEST_JWT_SECRET_KEY'] as const;
const originalEnv = new Map(AUTH_ENV_KEYS.map((key) => [key, process.env[key]]));
for (const key of AUTH_ENV_KEYS) {
  delete process.env[key];
}
process.env.AUTH_USERNAME = 'testuser';
process.env.AUTH_PASSWORD = 'testpass';
process.env.NEST_JWT_SECRET_KEY = 'nest-test-signing-key';

afterAll(() => {
  for (const [key, value] of originalEnv) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
});

const CAMERA: Camera = {
  id: 4,
  name: 'Front Door',
  rtsp_url: 'rtsp://camera.local/stream',
  enabled: true,
  created_at: '2026-11-27T20:37:14.886Z',
};

function failedRecording(overrides: Partial<Recording> = {}): Recording {
  return {
    id: 11,
    camera: 4,
    camera_name: 'Front Door',
    filename: 'FrontDoor_2026-11-27_20-37.mp4',
    path: '/recordings/camera_4/FrontDoor_2026-11-27_20-37.mp4',
    status: 'failed',
    error_message: 'Connection refused',
    start_time: '2026-11-27T20:37:14.886Z',
    end_time: '2026-11-27T20:37:15.886Z',
    duration: 1,
    size: 1024,
    has_gif: false,
    created_at: '2026-11-27T20:37:16.886Z',
    timestamp: '2026-11-27T21:37:14.886+01:00',
    ...overrides,
  };
}

interface CameraAppOptions {
  failedRecordings?: Recording[];
  recordings?: Recording[];
  recordingIds?: number[];
  recordingsPath?: string;
}

async function appWithCameras(
  cameras: Camera[],
  options: CameraAppOptions = {},
): Promise<{
  app: INestApplication;
  repository: Pick<CameraRepository, 'findAll' | 'create'> & {
    findById: jest.Mock;
    save: jest.Mock;
    deleteWithRecordings: jest.Mock;
  };
  recordings: { findFailedByCamera: jest.Mock; findAll: jest.Mock };
  statuses: { getAllStatuses: jest.Mock; isRecording: jest.Mock; setRecording: jest.Mock };
  queues: { enqueue: jest.Mock; enqueueAndWait: jest.Mock; close: jest.Mock };
}> {
  const repository = {
    findAll: jest.fn().mockResolvedValue(cameras),
    create: jest.fn().mockImplementation(async (input) => ({ ...CAMERA, ...input })),
    findById: jest.fn().mockImplementation(async (id: number) => cameras.find((c) => c.id === id) ?? null),
    save: jest.fn().mockImplementation(async (value: Camera) => {
      const index = cameras.findIndex((candidate) => candidate.id === value.id);
      if (index >= 0) {
        cameras[index] = value;
      }
      return value;
    }),
    delete: jest.fn(),
    deleteWithRecordings: jest.fn(),
  };
  const recordings = {
    findFailedByCamera: jest.fn().mockImplementation(async (cameraId: number, limit: number) =>
      (options.failedRecordings ?? [])
        .filter((recording) => recording.camera === cameraId && recording.status === 'failed')
        .sort((a, b) => b.created_at.localeCompare(a.created_at))
        .slice(0, limit),
    ),
    findAll: jest.fn().mockImplementation(async (cameraId?: number) =>
      (options.recordings ?? [])
        .filter((recording) => cameraId === undefined || recording.camera === cameraId)
        .map((recording) => ({
          ...recording,
          camera_name: cameras.find((camera) => camera.id === recording.camera)?.name ?? recording.camera_name,
        })),
    ),
    findById: jest.fn(),
    create: jest.fn(),
    save: jest.fn(),
    delete: jest.fn(),
    deleteByCamera: jest.fn(),
  };
  const statuses = {
    getAllStatuses: jest.fn().mockImplementation(async (ids: number[]) =>
      (options.recordingIds ?? []).filter((id) => ids.includes(id)).map((cameraId) => ({ cameraId, isRecording: true })),
    ),
    isRecording: jest.fn().mockImplementation(async (id: number) => (options.recordingIds ?? []).includes(id)),
    setRecording: jest.fn().mockResolvedValue(undefined),
  };
  const queues = {
    enqueue: jest.fn().mockResolvedValue(undefined),
    enqueueAndWait: jest.fn().mockResolvedValue(true),
    close: jest.fn(),
  };
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(APP_CONFIG)
    .useValue({ ...loadConfig(), recordingsPath: options.recordingsPath ?? loadConfig().recordingsPath })
    .overrideProvider(CAMERA_REPOSITORY)
    .useValue(repository)
    .overrideProvider(RECORDING_REPOSITORY)
    .useValue(recordings)
    .overrideProvider(RECORDING_STATUS_STORE)
    .useValue(statuses)
    .overrideProvider(JOB_QUEUES)
    .useValue(queues)
    .compile();
  const app = moduleRef.createNestApplication();
  configureApp(app);
  await app.init();
  return { app, repository, recordings, statuses, queues };
}

async function login(app: INestApplication): Promise<ReturnType<typeof request.agent>> {
  const agent = request.agent(app.getHttpServer());
  await agent
    .post('/api/auth/login/')
    .type('form')
    .send({ username: 'testuser', password: 'testpass' })
    .expect(200);
  return agent;
}

describe('GET and POST /api/cameras/', () => {
  it('requires a Session', async () => {
    const { app } = await appWithCameras([]);
    try {
      const response = await request(app.getHttpServer()).get('/api/cameras/').expect(401);
      expect(response.text).toBe('{"detail":"Authentication credentials were not provided."}');
    } finally {
      await app.close();
    }
  });

  it('returns an empty array for a fresh database', async () => {
    const { app } = await appWithCameras([]);
    try {
      const agent = await login(app);
      const response = await agent.get('/api/cameras/').expect(200);
      expect(response.text).toBe('[]');
    } finally {
      await app.close();
    }
  });

  it('returns cameras in the contract field order with derived status', async () => {
    const { app } = await appWithCameras([CAMERA]);
    try {
      const agent = await login(app);
      const response = await agent.get('/api/cameras/').expect(200);
      expect(Object.keys(response.body[0])).toEqual([
        'id',
        'name',
        'rtsp_url',
        'enabled',
        'status',
        'created_at',
      ]);
      expect(response.body[0]).toEqual({
        id: 4,
        name: 'Front Door',
        rtsp_url: 'rtsp://camera.local/stream',
        enabled: true,
        status: 'stopped',
        created_at: CAMERA.created_at,
      });
    } finally {
      await app.close();
    }
  });

  it('creates a camera, returns 201 and enqueues exactly one start job', async () => {
    const { app, queues } = await appWithCameras([]);
    try {
      const agent = await login(app);
      const response = await agent
        .post('/api/cameras/')
        .send({ name: 'Front Door', rtsp_url: 'rtsp://camera.local/stream' })
        .expect(201);

      expect(response.body).toEqual({
        id: 4,
        name: 'Front Door',
        rtsp_url: 'rtsp://camera.local/stream',
        enabled: true,
        status: 'stopped',
        created_at: CAMERA.created_at,
      });
      expect(queues.enqueue).toHaveBeenCalledTimes(1);
      expect(queues.enqueue).toHaveBeenCalledWith('recordings', 'start-recording', { cameraId: 4 });
    } finally {
      await app.close();
    }
  });

  it('reports the first missing field when both create fields are absent', async () => {
    const { app, queues } = await appWithCameras([]);
    try {
      const agent = await login(app);
      const response = await agent.post('/api/cameras/').send({}).expect(400);

      // DRF reports both fields; partial error-body coverage is an approved deviation.
      expect(response.text).toBe('{"name":["This field is required."]}');
      expect(queues.enqueue).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('does not enqueue recording when an enabled=false camera is created', async () => {
    const { app, queues } = await appWithCameras([]);
    try {
      const agent = await login(app);
      const response = await agent
        .post('/api/cameras/')
        .send({
          name: 'Disabled Camera',
          rtsp_url: 'rtsp://camera.local/disabled',
          enabled: false,
        })
        .expect(201);

      expect(response.body.enabled).toBe(false);
      expect(response.body.status).toBe('disabled');
      expect(queues.enqueue).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('rejects a non-RTSP URL with the unchanged 400 body', async () => {
    const { app, queues } = await appWithCameras([]);
    try {
      const agent = await login(app);
      const response = await agent
        .post('/api/cameras/')
        .send({ name: 'Front Door', rtsp_url: 'http://camera.local/stream' })
        .expect(400);

      expect(response.text).toBe('{"rtsp_url":["URL must start with rtsp://"]}');
      expect(queues.enqueue).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});

describe('GET /api/cameras/{id}/', () => {
  it('returns the serialized camera with its derived status', async () => {
    const { app } = await appWithCameras([CAMERA], { recordingIds: [4] });
    try {
      const agent = await login(app);
      const response = await agent.get('/api/cameras/4/').expect(200);

      expect(response.body).toEqual({
        id: 4,
        name: 'Front Door',
        rtsp_url: 'rtsp://camera.local/stream',
        enabled: true,
        status: 'recording',
        created_at: CAMERA.created_at,
      });
    } finally {
      await app.close();
    }
  });

  it('returns the exact Django not-found body for a missing camera', async () => {
    const { app } = await appWithCameras([]);
    try {
      const agent = await login(app);
      const response = await agent.get('/api/cameras/999/').expect(404);

      expect(response.text).toBe('{"detail":"No Camera matches the given query."}');
    } finally {
      await app.close();
    }
  });
});

describe('DELETE /api/cameras/{id}/', () => {
  it('returns the exact Django not-found body without side effects for a missing camera', async () => {
    const { app, repository, queues, recordings } = await appWithCameras([]);
    try {
      const agent = await login(app);
      const response = await agent.delete('/api/cameras/999/').expect(404);

      expect(response.text).toBe('{"detail":"No Camera matches the given query."}');
      expect(queues.enqueueAndWait).not.toHaveBeenCalled();
      expect(recordings.findAll).not.toHaveBeenCalled();
      expect(repository.deleteWithRecordings).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('waits for the stop job, removes MP4 and GIF files, then deletes metadata transactionally', async () => {
    const recordingsPath = await mkdtemp(join(tmpdir(), 'monitocam-camera-delete-'));
    const cameraDir = join(recordingsPath, 'camera_4');
    const mp4Path = join(cameraDir, 'FrontDoor_2026-11-27_20-37.mp4');
    const gifPath = join(cameraDir, 'FrontDoor_2026-11-27_20-37.gif');
    await mkdir(cameraDir, { recursive: true });
    await writeFile(mp4Path, 'mp4 bytes');
    await writeFile(gifPath, 'gif bytes');
    const recording = failedRecording({
      status: 'completed',
      error_message: '',
      path: mp4Path,
      has_gif: true,
    });

    const { app, repository, recordings, queues } = await appWithCameras([CAMERA], { recordingsPath });
    const events: string[] = [];
    queues.enqueueAndWait.mockImplementation(async () => {
      events.push('stop-finished');
      return true;
    });
    recordings.findAll.mockImplementation(async (cameraId?: number) => {
      events.push('findAll');
      return cameraId === 4 ? [recording] : [];
    });
    repository.deleteWithRecordings.mockImplementation(async (cameraId: number) => {
      events.push('deleteWithRecordings');
      return true;
    });

    try {
      const agent = await login(app);
      const response = await agent.delete('/api/cameras/4/').expect(204);

      expect(response.text).toBe('');
      expect(events).toEqual(['stop-finished', 'findAll', 'deleteWithRecordings']);
      expect(queues.enqueueAndWait).toHaveBeenCalledWith('recordings', 'stop-recording', { cameraId: 4 }, 5000);
      expect(recordings.findAll).toHaveBeenCalledWith(4);
      expect(repository.deleteWithRecordings).toHaveBeenCalledWith(4);
      expect(existsSync(mp4Path)).toBe(false);
      expect(existsSync(gifPath)).toBe(false);
    } finally {
      await app.close();
      await rm(recordingsPath, { recursive: true, force: true });
    }
  });
});

describe('camera status endpoints', () => {
  it('returns recording state ahead of the enabled flag for one camera', async () => {
    const disabledButRecording = { ...CAMERA, id: 5, enabled: false };
    const { app } = await appWithCameras([disabledButRecording], { recordingIds: [5] });
    try {
      const agent = await login(app);
      const response = await agent.get('/api/cameras/5/status/').expect(200);

      expect(Object.keys(response.body)).toEqual(['id', 'name', 'status', 'is_recording']);
      expect(response.body).toEqual({
        id: 5,
        name: 'Front Door',
        status: 'recording',
        is_recording: true,
      });
    } finally {
      await app.close();
    }
  });

  it('reports stopped for an enabled camera that is not recording', async () => {
    const { app } = await appWithCameras([CAMERA]);
    try {
      const agent = await login(app);
      const response = await agent.get('/api/cameras/4/status/').expect(200);

      expect(response.body).toEqual({
        id: 4,
        name: 'Front Door',
        status: 'stopped',
        is_recording: false,
      });
    } finally {
      await app.close();
    }
  });

  it('rejects a status request for a missing camera with the Django 404 body', async () => {
    const { app } = await appWithCameras([]);
    try {
      const agent = await login(app);
      const response = await agent.get('/api/cameras/999/status/').expect(404);

      expect(response.text).toBe('{"detail":"No Camera matches the given query."}');
    } finally {
      await app.close();
    }
  });

  it('returns a plain array of numeric ids and recording flags for all cameras', async () => {
    const cameras = [CAMERA, { ...CAMERA, id: 5, name: 'Back Yard', enabled: false }];
    const { app, statuses } = await appWithCameras(cameras, { recordingIds: [5] });
    try {
      const agent = await login(app);
      const response = await agent.get('/api/cameras/statuses/').expect(200);

      expect(response.body).toEqual([
        { id: 4, name: 'Front Door', is_recording: false },
        { id: 5, name: 'Back Yard', is_recording: true },
      ]);
      expect(statuses.getAllStatuses).toHaveBeenCalledWith([4, 5]);
    } finally {
      await app.close();
    }
  });
});

describe('camera start and stop actions', () => {
  it('enqueues a start job and returns the optimistic recording payload', async () => {
    const { app, queues } = await appWithCameras([CAMERA]);
    try {
      const agent = await login(app);
      const response = await agent.post('/api/cameras/4/start/').send({}).expect(200);

      expect(response.body).toEqual({ status: 'recording', camera_id: 4 });
      expect(queues.enqueue).toHaveBeenCalledWith('recordings', 'start-recording', { cameraId: 4 });
    } finally {
      await app.close();
    }
  });

  it('enqueues a stop job and returns the optimistic stopped payload', async () => {
    const { app, queues } = await appWithCameras([CAMERA]);
    try {
      const agent = await login(app);
      const response = await agent.post('/api/cameras/4/stop/').send({}).expect(200);

      expect(response.body).toEqual({ status: 'stopped', camera_id: 4 });
      expect(queues.enqueue).toHaveBeenCalledWith('recordings', 'stop-recording', { cameraId: 4 });
    } finally {
      await app.close();
    }
  });

  it('starts a disabled camera without checking the enabled flag', async () => {
    const { app, queues } = await appWithCameras([{ ...CAMERA, enabled: false }]);
    try {
      const agent = await login(app);
      const response = await agent.post('/api/cameras/4/start/').send({}).expect(200);

      expect(response.body).toEqual({ status: 'recording', camera_id: 4 });
      expect(queues.enqueue).toHaveBeenCalledWith('recordings', 'start-recording', { cameraId: 4 });
    } finally {
      await app.close();
    }
  });

  it('rejects start and stop for a missing camera with the Django 404 body', async () => {
    const { app, queues } = await appWithCameras([]);
    try {
      const agent = await login(app);
      for (const action of ['start', 'stop']) {
        const response = await agent.post(`/api/cameras/999/${action}/`).send({}).expect(404);
        expect(response.text).toBe('{"detail":"No Camera matches the given query."}');
      }
      expect(queues.enqueue).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('enqueues only and leaves recording status mutations to the worker', async () => {
    const { app, statuses, queues } = await appWithCameras([CAMERA]);
    try {
      const agent = await login(app);
      await agent.post('/api/cameras/4/start/').send({}).expect(200);
      await agent.post('/api/cameras/4/stop/').send({}).expect(200);

      expect(queues.enqueue).toHaveBeenCalledTimes(2);
      expect(statuses.setRecording).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});

describe('PUT and PATCH /api/cameras/{id}/', () => {
  it('stops recording when an enabled camera is disabled', async () => {
    const { app, repository, queues } = await appWithCameras([CAMERA]);
    try {
      const agent = await login(app);
      const response = await agent.patch('/api/cameras/4/').send({ enabled: false }).expect(200);

      expect(response.body).toEqual({
        id: 4,
        name: 'Front Door',
        rtsp_url: 'rtsp://camera.local/stream',
        enabled: false,
        status: 'disabled',
        created_at: CAMERA.created_at,
      });
      expect(repository.save).toHaveBeenCalledWith({ ...CAMERA, enabled: false });
      expect(queues.enqueue).toHaveBeenCalledTimes(1);
      expect(queues.enqueue).toHaveBeenCalledWith('recordings', 'stop-recording', { cameraId: 4 });
    } finally {
      await app.close();
    }
  });

  it('starts recording when a disabled camera is enabled', async () => {
    const disabled = { ...CAMERA, enabled: false };
    const { app, queues } = await appWithCameras([disabled]);
    try {
      const agent = await login(app);
      const response = await agent.patch('/api/cameras/4/').send({ enabled: true }).expect(200);

      expect(response.body.enabled).toBe(true);
      expect(response.body.status).toBe('stopped');
      expect(queues.enqueue).toHaveBeenCalledTimes(1);
      expect(queues.enqueue).toHaveBeenCalledWith('recordings', 'start-recording', { cameraId: 4 });
    } finally {
      await app.close();
    }
  });

  it('re-evaluates recording state on a plain metadata save and enqueues start', async () => {
    const { app, repository, queues } = await appWithCameras([CAMERA]);
    try {
      const agent = await login(app);
      const response = await agent
        .put('/api/cameras/4/')
        .send({ name: 'Renamed Door', rtsp_url: 'rtsp://camera.local/new' })
        .expect(200);

      expect(response.body).toMatchObject({ name: 'Renamed Door', rtsp_url: 'rtsp://camera.local/new' });
      expect(repository.save).toHaveBeenCalledWith({
        ...CAMERA,
        name: 'Renamed Door',
        rtsp_url: 'rtsp://camera.local/new',
      });
      expect(queues.enqueue).toHaveBeenCalledTimes(1);
      expect(queues.enqueue).toHaveBeenCalledWith('recordings', 'start-recording', { cameraId: 4 });
    } finally {
      await app.close();
    }
  });

  it('re-evaluates a disabled camera on a plain metadata save and enqueues stop', async () => {
    const { app, queues } = await appWithCameras([{ ...CAMERA, enabled: false }]);
    try {
      const agent = await login(app);
      const response = await agent.patch('/api/cameras/4/').send({ name: 'Renamed Door' }).expect(200);

      expect(response.body.enabled).toBe(false);
      expect(queues.enqueue).toHaveBeenCalledTimes(1);
      expect(queues.enqueue).toHaveBeenCalledWith('recordings', 'stop-recording', { cameraId: 4 });
    } finally {
      await app.close();
    }
  });

  it('re-evaluates the derived status after every save', async () => {
    const { app } = await appWithCameras([CAMERA], { recordingIds: [4] });
    try {
      const agent = await login(app);
      const response = await agent.patch('/api/cameras/4/').send({ name: 'Renamed Door' }).expect(200);

      expect(response.body.status).toBe('recording');
    } finally {
      await app.close();
    }
  });

  it('applies creation-equivalent URL and name validation to updates', async () => {
    const { app, repository, queues } = await appWithCameras([CAMERA]);
    try {
      const agent = await login(app);
      const invalidUrl = await agent
        .patch('/api/cameras/4/')
        .send({ rtsp_url: 'http://camera.local/stream' })
        .expect(400);
      const longName = await agent.patch('/api/cameras/4/').send({ name: 'x'.repeat(101) }).expect(400);

      expect(invalidUrl.text).toBe('{"rtsp_url":["URL must start with rtsp://"]}');
      expect(longName.text).toBe('{"name":["Ensure this field has no more than 100 characters."]}');
      expect(repository.save).not.toHaveBeenCalled();
      expect(queues.enqueue).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('rejects a non-boolean enabled value with the Django error body', async () => {
    const { app } = await appWithCameras([CAMERA]);
    try {
      const agent = await login(app);
      const response = await agent.patch('/api/cameras/4/').send({ enabled: 'yes' }).expect(400);

      expect(response.text).toBe('{"enabled":["Must be a valid boolean."]}');
    } finally {
      await app.close();
    }
  });

  it('returns the Django 404 body for an update to a missing camera', async () => {
    const { app, repository, queues } = await appWithCameras([]);
    try {
      const agent = await login(app);
      const response = await agent.patch('/api/cameras/999/').send({ enabled: false }).expect(404);

      expect(response.text).toBe('{"detail":"No Camera matches the given query."}');
      expect(repository.save).not.toHaveBeenCalled();
      expect(queues.enqueue).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});

describe('Recording metadata after a Camera rename', () => {
  it('resolves the current camera_name at read time instead of storing a denormalized name', async () => {
    const existing = failedRecording({ status: 'completed', error_message: '' });
    const { app } = await appWithCameras([CAMERA], { recordings: [existing] });
    try {
      const agent = await login(app);
      await agent.patch('/api/cameras/4/').send({ name: 'Renamed Door' }).expect(200);

      const response = await agent.get('/api/recordings/?camera_id=4').expect(200);

      expect(response.body).toHaveLength(1);
      expect(response.body[0].camera_name).toBe('Renamed Door');
    } finally {
      await app.close();
    }
  });
});

describe('GET /api/cameras/{id}/errors/', () => {
  it('returns an empty array when a camera has no failed fragments', async () => {
    const { app } = await appWithCameras([CAMERA]);
    try {
      const agent = await login(app);
      const response = await agent.get('/api/cameras/4/errors/').expect(200);

      expect(response.text).toBe('[]');
    } finally {
      await app.close();
    }
  });

  it('returns the ten newest failed fragments in the exact error shape', async () => {
    const failures = Array.from({ length: 12 }, (_, index) =>
      failedRecording({
        id: 20 + index,
        error_message: `failure-${index}`,
        created_at: `2026-11-27T20:${String(37 + index).padStart(2, '0')}:00.000Z`,
      }),
    );
    const completed = failedRecording({
      id: 99,
      status: 'completed',
      error_message: 'ignored',
      created_at: '2026-11-28T00:00:00.000Z',
    });
    const { app, recordings } = await appWithCameras([CAMERA], {
      failedRecordings: [...failures, completed],
    });
    try {
      const agent = await login(app);
      const response = await agent.get('/api/cameras/4/errors/').expect(200);

      expect(recordings.findFailedByCamera).toHaveBeenCalledWith(4, 10);
      expect(response.body).toHaveLength(10);
      expect(response.body.map((item: { id: number }) => item.id)).toEqual([
        31, 30, 29, 28, 27, 26, 25, 24, 23, 22,
      ]);
      expect(Object.keys(response.body[0])).toEqual(['id', 'filename', 'error_message', 'created_at']);
      expect(response.body[0]).toEqual({
        id: 31,
        filename: 'FrontDoor_2026-11-27_20-37.mp4',
        error_message: 'failure-11',
        created_at: '2026-11-27T20:48:00.000+00:00',
      });
    } finally {
      await app.close();
    }
  });

  it('returns the Django 404 body for a missing camera', async () => {
    const { app } = await appWithCameras([]);
    try {
      const agent = await login(app);
      const response = await agent.get('/api/cameras/999/errors/').expect(404);

      expect(response.text).toBe('{"detail":"No Camera matches the given query."}');
    } finally {
      await app.close();
    }
  });
});

describe('GET /api/cameras/{id}/snapshot/', () => {
  let recordingsPath: string;

  beforeAll(async () => {
    recordingsPath = await mkdtemp(join(tmpdir(), 'monitocam-snapshot-'));
  });

  afterAll(async () => {
    await rm(recordingsPath, { recursive: true, force: true });
  });

  it('serves the per-camera JPEG and ignores the cache-busting t parameter', async () => {
    await mkdir(join(recordingsPath, 'camera_4'), { recursive: true });
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
    await writeFile(join(recordingsPath, 'camera_4', 'snapshot.jpg'), jpeg);
    const { app } = await appWithCameras([CAMERA], { recordingsPath });
    try {
      const agent = await login(app);
      const response = await agent.get('/api/cameras/4/snapshot/?t=1764288000000').expect(200);

      expect(response.headers['content-type']).toBe('image/jpeg');
      expect(Buffer.from(response.body)).toEqual(jpeg);
    } finally {
      await app.close();
    }
  });

  it('returns the unchanged not-found body when the JPEG is absent', async () => {
    await rm(join(recordingsPath, 'camera_4', 'snapshot.jpg'), { force: true });
    const { app } = await appWithCameras([CAMERA], { recordingsPath });
    try {
      const agent = await login(app);
      const response = await agent.get('/api/cameras/4/snapshot/').expect(404);

      expect(response.text).toBe('{"detail":"No snapshot available"}');
    } finally {
      await app.close();
    }
  });

  it('requires a Session', async () => {
    const { app } = await appWithCameras([CAMERA], { recordingsPath });
    try {
      const response = await request(app.getHttpServer()).get('/api/cameras/4/snapshot/').expect(401);

      expect(response.text).toBe('{"detail":"Authentication credentials were not provided."}');
    } finally {
      await app.close();
    }
  });

  it('returns the camera not-found body before reading any file', async () => {
    const { app } = await appWithCameras([], { recordingsPath });
    try {
      const agent = await login(app);
      const response = await agent.get('/api/cameras/999/snapshot/').expect(404);

      expect(response.text).toBe('{"detail":"No Camera matches the given query."}');
    } finally {
      await app.close();
    }
  });
});
