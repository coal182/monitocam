import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { loadConfig } from '../src/config/app-config';
import { APP_CONFIG } from '../src/config/config.tokens';
import { configureApp } from '../src/configure-app';
import { Recording } from '../src/database/domain/recording';
import { RECORDING_REPOSITORY, RecordingRepository } from '../src/database/repository.tokens';
import { JOB_QUEUES } from '../src/state/state.tokens';

const AUTH_ENV_KEYS = ['AUTH_USERNAME', 'AUTH_PASSWORD', 'NEST_JWT_SECRET_KEY'] as const;
const originalEnv = new Map(AUTH_ENV_KEYS.map((key) => [key, process.env[key]]));
for (const key of AUTH_ENV_KEYS) {
  delete process.env[key];
}
process.env.AUTH_USERNAME = 'testuser';
process.env.AUTH_PASSWORD = 'testpass';
process.env.NEST_JWT_SECRET_KEY = 'nest-test-signing-key';

const tempDirs: string[] = [];

afterAll(() => {
  for (const [key, value] of originalEnv) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'monitocam-gif-endpoints-'));
  tempDirs.push(dir);
  return dir;
}

function recording(id: number, path: string, overrides: Partial<Recording> = {}): Recording {
  return {
    id,
    camera: 4,
    camera_name: 'Front Door',
    filename: `TestCamera_${id}.mp4`,
    path,
    status: 'completed',
    error_message: '',
    start_time: '2026-06-10T10:00:00.000Z',
    end_time: '2026-06-10T10:30:00.000Z',
    duration: 1800,
    size: 1024,
    has_gif: false,
    created_at: '2026-11-27T20:00:00.000Z',
    timestamp: '2026-06-10T12:00:00+02:00',
    ...overrides,
  };
}

async function appWithGifs(
  recordings: Recording[],
  recordingsPath: string,
): Promise<{ app: INestApplication; queues: { enqueue: jest.Mock }; repository: Record<keyof RecordingRepository, jest.Mock> }> {
  const repository: Record<keyof RecordingRepository, jest.Mock> = {
    findAll: jest.fn().mockImplementation(async (cameraId?: number) =>
      recordings.filter((item) => cameraId === undefined || item.camera === cameraId),
    ),
    findFailedByCamera: jest.fn().mockResolvedValue([]),
    findById: jest.fn().mockImplementation(async (id: number) => recordings.find((item) => item.id === id) ?? null),
    create: jest.fn(),
    save: jest.fn(),
    delete: jest.fn().mockResolvedValue(true),
    deleteByCamera: jest.fn(),
    withTransaction: jest.fn(),
  };
  const queues = { enqueue: jest.fn().mockResolvedValue(undefined), close: jest.fn() };
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(APP_CONFIG)
    .useValue({ ...loadConfig(), recordingsPath })
    .overrideProvider(RECORDING_REPOSITORY)
    .useValue(repository)
    .overrideProvider(JOB_QUEUES)
    .useValue(queues)
    .compile();
  const app = moduleRef.createNestApplication();
  configureApp(app);
  await app.init();
  return { app, queues, repository };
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

describe('GET /api/recordings/:id/get_gif/', () => {
  it('enqueues generation and returns the exact generating response when the GIF is absent', async () => {
    const root = tempRoot();
    const item = recording(7, join(root, 'camera_4', 'TestCamera_7.mp4'));
    const { app, queues } = await appWithGifs([item], root);
    try {
      const agent = await login(app);
      const response = await agent.get('/api/recordings/7/get_gif/').expect(200);

      expect(response.text).toBe('{"status":"generating","message":"GIF generation started"}');
      expect(queues.enqueue).toHaveBeenCalledWith('media', 'generate-gif', { recordingId: 7 });
      expect(queues.enqueue).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it('uses the internal redirect and an empty body for a GIF inside RECORDINGS_PATH', async () => {
    const root = tempRoot();
    const directory = join(root, 'camera_4');
    mkdirSync(directory, { recursive: true });
    const item = recording(7, join(directory, 'TestCamera_7.mp4'));
    writeFileSync(join(directory, 'TestCamera_7.gif'), Buffer.from('GIF89a'));
    const { app, queues } = await appWithGifs([item], root);
    try {
      const agent = await login(app);
      const response = await agent.get('/api/recordings/7/get_gif/').expect(200);

      expect(response.text ?? '').toBe('');
      expect(response.headers['content-type']).toBe('image/gif');
      expect(response.headers['x-accel-redirect']).toBe('/internal-gifs/camera_4/TestCamera_7.gif');
      expect(queues.enqueue).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('reports the expected not-found detail for a missing recording', async () => {
    const root = tempRoot();
    const { app } = await appWithGifs([], root);
    try {
      const agent = await login(app);
      const response = await agent.get('/api/recordings/999/get_gif/').expect(404);
      expect(response.text).toBe('{"detail":"No Recording matches the given query."}');
    } finally {
      await app.close();
    }
  });
});

describe('GET /api/recordings/gifs/:id/file/', () => {
  it('redirects internally when the GIF lives under RECORDINGS_PATH', async () => {
    const root = tempRoot();
    const directory = join(root, 'camera_4');
    mkdirSync(directory, { recursive: true });
    const item = recording(7, join(directory, 'TestCamera_7.mp4'));
    writeFileSync(join(directory, 'TestCamera_7.gif'), Buffer.from('GIF89a'));
    const { app, queues } = await appWithGifs([item], root);
    try {
      const agent = await login(app);
      const response = await agent.get('/api/recordings/gifs/7/file/').expect(200);

      expect(response.text ?? '').toBe('');
      expect(response.headers['content-type']).toBe('image/gif');
      expect(response.headers['x-accel-redirect']).toBe('/internal-gifs/camera_4/TestCamera_7.gif');
      expect(queues.enqueue).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('serves raw GIF bytes when the file is outside RECORDINGS_PATH', async () => {
    const root = tempRoot();
    const outside = tempRoot();
    const item = recording(7, join(outside, 'TestCamera_7.mp4'));
    writeFileSync(join(outside, 'TestCamera_7.gif'), Buffer.from('GIF89a-test'));
    const { app } = await appWithGifs([item], root);
    try {
      const agent = await login(app);
      const response = await agent.get('/api/recordings/gifs/7/file/').expect(200);

      expect(response.headers['content-type']).toBe('image/gif');
      expect(response.headers['content-disposition']).toBe('inline; filename="TestCamera_7.gif"');
      expect(response.headers['x-accel-redirect']).toBeUndefined();
      expect(response.body.toString()).toBe('GIF89a-test');
    } finally {
      await app.close();
    }
  });

  it('enqueues generation when the GIF file does not exist', async () => {
    const root = tempRoot();
    const item = recording(7, join(root, 'camera_4', 'TestCamera_7.mp4'));
    const { app, queues } = await appWithGifs([item], root);
    try {
      const agent = await login(app);
      const response = await agent.get('/api/recordings/gifs/7/file/').expect(200);

      expect(response.text).toBe('{"status":"generating","message":"GIF generation started"}');
      expect(queues.enqueue).toHaveBeenCalledWith('media', 'generate-gif', { recordingId: 7 });
    } finally {
      await app.close();
    }
  });

  it('reports the dedicated not-found detail for a missing recording', async () => {
    const root = tempRoot();
    const { app } = await appWithGifs([], root);
    try {
      const agent = await login(app);
      const response = await agent.get('/api/recordings/gifs/999/file/').expect(404);
      expect(response.text).toBe('{"detail":"Recording not found"}');
    } finally {
      await app.close();
    }
  });

  it('does not match a non-numeric GIF id', async () => {
    const root = tempRoot();
    const { app } = await appWithGifs([], root);
    try {
      const agent = await login(app);
      const response = await agent.get('/api/recordings/gifs/not-a-number/file/').expect(404);
      expect(response.text).toBe('{"detail":"Not found."}');
    } finally {
      await app.close();
    }
  });
});

describe('GET /api/recordings/gifs/list/', () => {
  function gifs(root: string): Recording[] {
    return [
      recording(1, join(root, 'one.mp4'), { has_gif: true, filename: 'one.mp4', camera: 4 }),
      recording(2, join(root, 'two.mp4'), { has_gif: false, filename: 'two.mp4', camera: 4 }),
      recording(3, join(root, 'three.mp4'), { has_gif: true, filename: 'three.mp4', camera: 9 }),
      recording(4, join(root, 'four.mp4'), { has_gif: true, filename: 'four.mp4', camera: 4 }),
    ];
  }

  it('returns a DRF-style envelope with only GIF recordings and absolute links', async () => {
    const root = tempRoot();
    const all = gifs(root);
    const { app, repository } = await appWithGifs(all, root);
    try {
      const agent = await login(app);
      const response = await agent.get('/api/recordings/gifs/list/?page=1&page_size=1').expect(200);

      expect(Object.keys(response.body)).toEqual(['count', 'next', 'previous', 'results']);
      expect(response.body.count).toBe(3);
      expect(response.body.previous).toBeNull();
      expect(response.body.next).toMatch(
        /^http:\/\/[^/]+\/api\/recordings\/gifs\/list\/\?page=2&page_size=1$/,
      );
      expect(response.body.results).toHaveLength(1);
      expect(response.body.results[0].id).toBe(1);
      expect(response.body.results[0].has_gif).toBe(true);
      expect(Object.keys(response.body.results[0])).toEqual([
        'id',
        'camera',
        'camera_name',
        'filename',
        'path',
        'status',
        'error_message',
        'start_time',
        'end_time',
        'duration',
        'size',
        'has_gif',
        'created_at',
        'timestamp',
      ]);
      expect(repository.findAll).toHaveBeenCalledWith(undefined);
    } finally {
      await app.close();
    }
  });

  it('keeps the camera filter in the navigation links and returns previous on later pages', async () => {
    const root = tempRoot();
    const { app, repository } = await appWithGifs(gifs(root), root);
    try {
      const agent = await login(app);
      const response = await agent
        .get('/api/recordings/gifs/list/?camera_id=4&page=2&page_size=1')
        .expect(200);

      expect(repository.findAll).toHaveBeenCalledWith(4);
      expect(response.body.count).toBe(2);
      expect(response.body.results.map((item: Recording) => item.id)).toEqual([4]);
      expect(response.body.previous).toMatch(
        /^http:\/\/[^/]+\/api\/recordings\/gifs\/list\/\?camera_id=4&page_size=1$/,
      );
      expect(response.body.next).toBeNull();
    } finally {
      await app.close();
    }
  });

  it('defaults to 20 results and caps page_size at 100 in the links', async () => {
    const root = tempRoot();
    const many: Recording[] = Array.from({ length: 105 }, (_unused, index) =>
      recording(index + 1, join(root, `clip-${index + 1}.mp4`), {
        has_gif: true,
        filename: `clip-${index + 1}.mp4`,
        created_at: `2026-11-27T20:${String(index % 60).padStart(2, '0')}:00.000Z`,
      }),
    );
    const { app } = await appWithGifs(many, root);
    try {
      const agent = await login(app);
      const first = await agent.get('/api/recordings/gifs/list/').expect(200);
      expect(first.body.count).toBe(105);
      expect(first.body.results).toHaveLength(20);
      expect(first.body.next).toMatch(/page=2$/);

      const capped = await agent.get('/api/recordings/gifs/list/?page_size=1000').expect(200);
      expect(capped.body.results).toHaveLength(100);
      expect(capped.body.next).toMatch(/page_size=1000&page=2$/);
    } finally {
      await app.close();
    }
  });
});
