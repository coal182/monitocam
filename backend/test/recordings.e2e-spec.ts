import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/configure-app';
import { Recording } from '../src/database/domain/recording';
import { RECORDING_REPOSITORY, RecordingRepository } from '../src/database/repository.tokens';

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

function recording(id: number, createdAt: string): Recording {
  return {
    timestamp: '2026-06-10T12:00:00+02:00',
    created_at: createdAt,
    has_gif: id === 7,
    size: 1024,
    duration: 1800,
    end_time: '2026-06-10T10:30:00.000Z',
    start_time: '2026-06-10T10:00:00.000Z',
    error_message: '',
    status: 'completed',
    path: '',
    filename: `TestCamera_${id}.mp4`,
    camera_name: 'Front Door',
    camera: 4,
    id,
  };
}

async function appWithRecordings(recordings: Recording[]): Promise<{
  app: INestApplication;
  repository: Record<keyof RecordingRepository, jest.Mock>;
  dir: string;
  stored: Recording[];
}> {
  const dir = mkdtempSync(join(tmpdir(), 'monitocam-recordings-'));
  tempDirs.push(dir);
  const withPaths = recordings.map((recording) => ({
    ...recording,
    path: join(dir, recording.filename),
  }));
  const repository = {
    findAll: jest.fn().mockResolvedValue(withPaths),
    findFailedByCamera: jest.fn().mockResolvedValue([]),
    findById: jest.fn().mockImplementation(async (id: number) => withPaths.find((r) => r.id === id) ?? null),
    delete: jest.fn().mockResolvedValue(true),
    create: jest.fn(),
    save: jest.fn(),
    deleteByCamera: jest.fn(),
    withTransaction: jest.fn(),
  };
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(RECORDING_REPOSITORY)
    .useValue(repository)
    .compile();
  const app = moduleRef.createNestApplication();
  configureApp(app);
  await app.init();
  return { app, repository, dir, stored: withPaths };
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

describe('GET /api/recordings/', () => {
  it('requires a Session and returns a plain empty array', async () => {
    const { app } = await appWithRecordings([]);
    try {
      const unauthorized = await request(app.getHttpServer()).get('/api/recordings/').expect(401);
      expect(unauthorized.text).toBe('{"detail":"Authentication credentials were not provided."}');

      const agent = await login(app);
      const response = await agent.get('/api/recordings/').expect(200);
      expect(response.text).toBe('[]');
    } finally {
      await app.close();
    }
  });

  it('serializes in contract order, filters only by camera_id and ignores paging/date parameters', async () => {
    const { app, repository, stored } = await appWithRecordings([
      recording(7, '2026-11-27T20:00:00.000Z'),
      recording(6, '2026-11-26T20:00:00.000Z'),
    ]);
    try {
      const agent = await login(app);
      const response = await agent
        .get('/api/recordings/?camera_id=4&date=2026-06-10&page=2&page_size=1')
        .expect(200);

      expect(Object.keys(response.body[0])).toEqual([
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
      expect(response.body).toEqual([
        {
          id: 7,
          camera: 4,
          camera_name: 'Front Door',
          filename: 'TestCamera_7.mp4',
          path: stored[0].path,
          status: 'completed',
          error_message: '',
          start_time: '2026-06-10T10:00:00.000Z',
          end_time: '2026-06-10T10:30:00.000Z',
          duration: 1800,
          size: 1024,
          has_gif: true,
          created_at: '2026-11-27T20:00:00.000Z',
          timestamp: '2026-06-10T12:00:00+02:00',
        },
        {
          id: 6,
          camera: 4,
          camera_name: 'Front Door',
          filename: 'TestCamera_6.mp4',
          path: stored[1].path,
          status: 'completed',
          error_message: '',
          start_time: '2026-06-10T10:00:00.000Z',
          end_time: '2026-06-10T10:30:00.000Z',
          duration: 1800,
          size: 1024,
          has_gif: false,
          created_at: '2026-11-26T20:00:00.000Z',
          timestamp: '2026-06-10T12:00:00+02:00',
        },
      ]);
      expect(repository.findAll).toHaveBeenCalledWith(4);
    } finally {
      await app.close();
    }
  });
});

describe('GET /api/recordings/:id/', () => {
  it('returns one recording in the contract field order', async () => {
    const { app, stored } = await appWithRecordings([recording(7, '2026-11-27T20:00:00.000Z')]);
    try {
      const agent = await login(app);
      const response = await agent.get('/api/recordings/7/').expect(200);
      expect(Object.keys(response.body)).toEqual([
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
      expect(response.body.id).toBe(7);
      expect(response.body.path).toBe(stored[0].path);
    } finally {
      await app.close();
    }
  });

  it('returns the expected not-found message for a missing recording', async () => {
    const { app } = await appWithRecordings([]);
    try {
      const agent = await login(app);
      const response = await agent.get('/api/recordings/999/').expect(404);
      expect(response.text).toBe('{"detail":"No Recording matches the given query."}');
    } finally {
      await app.close();
    }
  });
});

describe('DELETE /api/recordings/:id/', () => {
  it('removes the MP4 and its sibling GIF before the document and returns 204', async () => {
    const { app, repository, stored, dir } = await appWithRecordings([
      recording(7, '2026-11-27T20:00:00.000Z'),
    ]);
    const mp4 = stored[0].path;
    const gif = join(dir, 'TestCamera_7.gif');
    writeFileSync(mp4, 'mp4 bytes');
    writeFileSync(gif, 'GIF89a');
    repository.delete.mockImplementation(async () => {
      if (existsSync(mp4) || existsSync(gif)) {
        throw new Error('Files must be removed before the document');
      }
      return true;
    });

    try {
      const agent = await login(app);
      const response = await agent.delete('/api/recordings/7/').expect(204);
      expect(response.text).toBe('');
      expect(existsSync(mp4)).toBe(false);
      expect(existsSync(gif)).toBe(false);
      expect(repository.delete).toHaveBeenCalledWith(7);
    } finally {
      await app.close();
    }
  });

  it('returns the known 404 when the recording does not exist', async () => {
    const { app, repository } = await appWithRecordings([]);
    try {
      const agent = await login(app);
      const response = await agent.delete('/api/recordings/999/').expect(404);
      expect(response.text).toBe('{"detail":"No Recording matches the given query."}');
      expect(repository.delete).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});

describe('GET /api/recordings/:id/stream/', () => {
  it('serves the complete MP4 inline with streaming headers', async () => {
    const { app, stored } = await appWithRecordings([recording(7, '2026-11-27T20:00:00.000Z')]);
    writeFileSync(stored[0].path, '0123456789');
    try {
      const agent = await login(app);
      const response = await agent.get('/api/recordings/7/stream/').expect(200);

      expect(response.headers['content-type']).toBe('video/mp4');
      expect(response.headers['content-disposition']).toBe('inline; filename="TestCamera_7.mp4"');
      expect(response.headers['content-length']).toBe('10');
      expect(response.headers['accept-ranges']).toBe('bytes');
      expect(response.body.toString()).toBe('0123456789');
    } finally {
      await app.close();
    }
  });

  it('answers a byte range with 206, Content-Range and only the requested bytes', async () => {
    const { app, stored } = await appWithRecordings([recording(7, '2026-11-27T20:00:00.000Z')]);
    writeFileSync(stored[0].path, '0123456789');
    try {
      const agent = await login(app);
      const response = await agent
        .get('/api/recordings/7/stream/')
        .set('Range', 'bytes=2-6')
        .expect(206);

      expect(response.headers['content-range']).toBe('bytes 2-6/10');
      expect(response.headers['content-length']).toBe('5');
      expect(response.headers['accept-ranges']).toBe('bytes');
      expect(response.headers['content-type']).toBe('video/mp4');
      expect(response.body.toString()).toBe('23456');
    } finally {
      await app.close();
    }
  });

  it('returns the known 404 when the MP4 is missing', async () => {
    const { app } = await appWithRecordings([recording(7, '2026-11-27T20:00:00.000Z')]);
    try {
      const agent = await login(app);
      const response = await agent.get('/api/recordings/7/stream/').expect(404);
      expect(response.text).toBe('{"detail":"Recording file not found"}');
    } finally {
      await app.close();
    }
  });
});

describe('GET /api/recordings/:id/download/', () => {
  it('serves the whole MP4 as an attachment with the stored filename', async () => {
    const { app, stored } = await appWithRecordings([recording(7, '2026-11-27T20:00:00.000Z')]);
    writeFileSync(stored[0].path, '0123456789');
    try {
      const agent = await login(app);
      const response = await agent.get('/api/recordings/7/download/').expect(200);

      expect(response.headers['content-type']).toBe('video/mp4');
      expect(response.headers['content-disposition']).toBe('attachment; filename="TestCamera_7.mp4"');
      expect(response.headers['content-length']).toBe('10');
      expect(response.body.toString()).toBe('0123456789');
    } finally {
      await app.close();
    }
  });

  it('ignores a Range header and returns the complete file', async () => {
    const { app, stored } = await appWithRecordings([recording(7, '2026-11-27T20:00:00.000Z')]);
    writeFileSync(stored[0].path, '0123456789');
    try {
      const agent = await login(app);
      const response = await agent
        .get('/api/recordings/7/download/')
        .set('Range', 'bytes=2-6')
        .expect(200);

      expect(response.headers['content-range']).toBeUndefined();
      expect(response.headers['accept-ranges']).toBeUndefined();
      expect(response.headers['content-length']).toBe('10');
      expect(response.body.toString()).toBe('0123456789');
    } finally {
      await app.close();
    }
  });

  it('returns the known 404 when the MP4 is missing', async () => {
    const { app } = await appWithRecordings([recording(7, '2026-11-27T20:00:00.000Z')]);
    try {
      const agent = await login(app);
      const response = await agent.get('/api/recordings/7/download/').expect(404);
      expect(response.text).toBe('{"detail":"Recording file not found"}');
    } finally {
      await app.close();
    }
  });
});
