import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/configure-app';
import { Recording } from '../src/database/domain/recording';
import { RECORDING_REPOSITORY } from '../src/database/repository.tokens';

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
    timestamp: null,
    created_at: createdAt,
    has_gif: true,
    size: 1024,
    duration: 1800,
    end_time: null,
    start_time: null,
    error_message: '',
    status: 'completed',
    path: '',
    filename: `TestCamera_${id}.mp4`,
    camera_name: 'Front Door',
    camera: 4,
    id,
  };
}

async function appWithCleanup(recordings: Recording[]): Promise<{
  app: INestApplication;
  repository: {
    withTransaction: jest.Mock;
    findById: jest.Mock;
    delete: jest.Mock;
  };
  transaction: { findOlderThan: jest.Mock; deleteMany: jest.Mock };
  stored: Recording[];
  dir: string;
}> {
  const dir = mkdtempSync(join(tmpdir(), 'monitocam-cleanup-'));
  tempDirs.push(dir);
  const stored = recordings.map((item) => ({ ...item, path: join(dir, item.filename) }));
  for (const item of stored) {
    writeFileSync(item.path, 'mp4 bytes');
    writeFileSync(join(dir, `${item.filename.replace(/\.mp4$/, '')}.gif`), 'GIF89a');
  }

  const transaction = {
    findOlderThan: jest.fn().mockImplementation(async (cutoff: Date) =>
      stored.filter((item) => new Date(item.created_at).getTime() < cutoff.getTime()),
    ),
    deleteMany: jest.fn().mockImplementation(async (ids: number[]) => ids.length),
  };
  const repository = {
    findAll: jest.fn(),
    findById: jest.fn(),
    create: jest.fn(),
    save: jest.fn(),
    delete: jest.fn(),
    deleteByCamera: jest.fn(),
    withTransaction: jest.fn().mockImplementation(async (work: (tx: typeof transaction) => Promise<number>) =>
      work(transaction),
    ),
  };
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(RECORDING_REPOSITORY)
    .useValue(repository)
    .compile();
  const app = moduleRef.createNestApplication();
  configureApp(app);
  await app.init();
  return { app, repository, transaction, stored, dir };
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

describe('DELETE /api/recordings/cleanup/:days/', () => {
  it('deletes every recording with zero days, removing files before documents in one transaction', async () => {
    const { app, repository, transaction, stored, dir } = await appWithCleanup([
      recording(1, '2026-01-01T10:00:00.000Z'),
      recording(2, '2026-01-02T10:00:00.000Z'),
    ]);
    transaction.deleteMany.mockImplementation(async (ids: number[]) => {
      for (const item of stored) {
        const gif = join(dir, `${item.filename.replace(/\.mp4$/, '')}.gif`);
        if (existsSync(item.path) || existsSync(gif)) {
          throw new Error('Files must be removed before the document');
        }
      }
      return ids.length;
    });

    try {
      const agent = await login(app);
      const response = await agent.delete('/api/recordings/cleanup/0/').expect(200);

      expect(response.text).toBe('{"deleted":2,"days":0}');
      expect(repository.withTransaction).toHaveBeenCalledTimes(1);
      expect(transaction.findOlderThan).toHaveBeenCalledTimes(1);
      expect(transaction.deleteMany).toHaveBeenCalledWith([1, 2]);
      expect(stored.every((item) => !existsSync(item.path))).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('echoes a positive day count and deletes only recordings older than the cutoff', async () => {
    const { app, transaction } = await appWithCleanup([
      recording(1, '2020-01-01T10:00:00.000Z'),
      recording(2, '2099-01-01T10:00:00.000Z'),
    ]);
    try {
      const agent = await login(app);
      const response = await agent.delete('/api/recordings/cleanup/7/').expect(200);

      expect(Object.keys(response.body)).toEqual(['deleted', 'days']);
      expect(response.text).toBe('{"deleted":1,"days":7}');
      expect(transaction.deleteMany).toHaveBeenCalledWith([1]);
    } finally {
      await app.close();
    }
  });

  it('does not dispatch a non-numeric day segment to the cleanup handler', async () => {
    const { app, repository } = await appWithCleanup([
      recording(1, '2026-01-01T10:00:00.000Z'),
    ]);
    try {
      const unauthenticated = await request(app.getHttpServer())
        .delete('/api/recordings/cleanup/abc/')
        .expect(404);
      expect(unauthenticated.body).toEqual({ detail: 'Not found.' });

      const agent = await login(app);
      await agent.delete('/api/recordings/cleanup/abc/').expect(404);
      expect(repository.withTransaction).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});
