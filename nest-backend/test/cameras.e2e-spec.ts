import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/configure-app';
import { Camera } from '../src/database/domain/camera';
import { CAMERA_REPOSITORY, CameraRepository } from '../src/database/repository.tokens';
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

async function appWithCameras(cameras: Camera[]): Promise<{
  app: INestApplication;
  repository: Pick<CameraRepository, 'findAll' | 'create'>;
  queues: { enqueue: jest.Mock; close: jest.Mock };
}> {
  const repository = {
    findAll: jest.fn().mockResolvedValue(cameras),
    create: jest.fn().mockImplementation(async (input) => ({ ...CAMERA, ...input })),
    findById: jest.fn(),
    save: jest.fn(),
    delete: jest.fn(),
    deleteWithRecordings: jest.fn(),
  };
  const statuses = {
    getAllStatuses: jest.fn().mockResolvedValue([]),
    isRecording: jest.fn().mockResolvedValue(false),
  };
  const queues = { enqueue: jest.fn().mockResolvedValue(undefined), close: jest.fn() };
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(CAMERA_REPOSITORY)
    .useValue(repository)
    .overrideProvider(RECORDING_STATUS_STORE)
    .useValue(statuses)
    .overrideProvider(JOB_QUEUES)
    .useValue(queues)
    .compile();
  const app = moduleRef.createNestApplication();
  configureApp(app);
  await app.init();
  return { app, repository, queues };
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
