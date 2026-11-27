import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/configure-app';
import { APP_CONFIG, AppConfig } from '../src/config/config.tokens';
import { DATABASE_PROBE } from '../src/database/database.tokens';
import { JOB_QUEUES, RECORDING_STATUS_STORE } from '../src/state/state.tokens';

const CONFIG_ENV_KEYS = [
  'NODE_ENV',
  'NEST_JWT_SECRET_KEY',
  'NEST_REDIS_DB',
  'NEST_STATUS_CHANNEL',
  'NEST_QUEUE_PREFIX',
  'MONGODB_URI',
  'RECORDINGS_PATH',
  'TIME_ZONE',
  'FRAGMENT_DURATION',
  'GIF_TARGET_DURATION',
  'GIF_FPS',
  'NEST_COOKIE_SECURE',
  'REDIS_URL',
] as const;

type ConfigEnvKey = (typeof CONFIG_ENV_KEYS)[number];

const originalEnv = new Map<ConfigEnvKey, string | undefined>(
  CONFIG_ENV_KEYS.map((key) => [key, process.env[key]]),
);

function setConfigEnv(overrides: Partial<Record<ConfigEnvKey, string>> = {}): void {
  for (const key of CONFIG_ENV_KEYS) {
    delete process.env[key];
  }
  delete process.env.NODE_ENV;
  process.env.NEST_JWT_SECRET_KEY = 'nest-test-signing-key';
  for (const [key, value] of Object.entries(overrides)) {
    process.env[key] = value;
  }
}

afterAll(() => {
  for (const [key, value] of originalEnv) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
});

describe('validated configuration at application bootstrap', () => {
  it.each([
    ['NEST_JWT_SECRET_KEY', ''],
    ['NEST_REDIS_DB', '16'],
    ['NEST_STATUS_CHANNEL', ''],
    ['NEST_QUEUE_PREFIX', ''],
    ['MONGODB_URI', 'postgres://localhost/monitocam'],
    ['RECORDINGS_PATH', 'relative/path'],
    ['TIME_ZONE', 'Mars/Olympus'],
    ['FRAGMENT_DURATION', '0'],
    ['GIF_TARGET_DURATION', '-1'],
    ['GIF_FPS', 'many'],
    ['NEST_COOKIE_SECURE', 'sometimes'],
  ])('refuses to start with invalid %s=%s', async (key, value) => {
    setConfigEnv({ [key]: value });
    await expect(
      Test.createTestingModule({ imports: [AppModule] })
        .overrideProvider(DATABASE_PROBE)
        .useValue({ ping: async () => true })
        .compile(),
    ).rejects.toThrow(/Invalid configuration/);
  });

  it('requires the Nest signing key in production', async () => {
    setConfigEnv({ NODE_ENV: 'production', NEST_JWT_SECRET_KEY: '' });
    await expect(Test.createTestingModule({ imports: [AppModule] }).compile()).rejects.toThrow(
      /NEST_JWT_SECRET_KEY/,
    );
  });

  it('starts with the documented defaults and keeps health reachable', async () => {
    setConfigEnv();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(DATABASE_PROBE)
      .useValue({ ping: async () => true })
      .compile();
    const app: INestApplication = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
    try {
      await request(app.getHttpServer()).get('/api/health/').expect(200);
      expect(moduleRef.get(RECORDING_STATUS_STORE)).toBeDefined();
      expect(moduleRef.get(JOB_QUEUES)).toBeDefined();
    } finally {
      await app.close();
    }
  });

  it('uses the Nest Redis database and key/channel namespace from config', async () => {
    setConfigEnv({ NEST_REDIS_DB: '3', REDIS_URL: 'redis://localhost:6379/0' });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    try {
      const config = moduleRef.get<AppConfig>(APP_CONFIG);
      expect(config.redis.db).toBe(3);
      expect(new URL(config.redis.url).pathname).toBe('/3');
      expect(config.redis.keyPrefix).toBe('nest:recording:');
      expect(config.redis.statusChannel).toBe('monitocam:status:nest');
      expect(config.redis.queuePrefix).toBe('nest');
    } finally {
      await moduleRef.close();
    }
  });

  it('allows the status store and job queues to be replaced with fakes', async () => {
    setConfigEnv();
    const statusStore = { setRecording: jest.fn() };
    const queues = { enqueue: jest.fn() };
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(DATABASE_PROBE)
      .useValue({ ping: async () => true })
      .overrideProvider(RECORDING_STATUS_STORE)
      .useValue(statusStore)
      .overrideProvider(JOB_QUEUES)
      .useValue(queues)
      .compile();
    try {
      expect(moduleRef.get(RECORDING_STATUS_STORE)).toBe(statusStore);
      expect(moduleRef.get(JOB_QUEUES)).toBe(queues);
    } finally {
      await moduleRef.close();
    }
  });
});
