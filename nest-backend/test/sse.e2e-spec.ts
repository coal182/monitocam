import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import http, { IncomingMessage } from 'http';
import { AddressInfo } from 'net';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/configure-app';
import { MONGOOSE_CONNECTION } from '../src/database/database.tokens';
import { CAMERA_REPOSITORY, RECORDING_REPOSITORY } from '../src/database/repository.tokens';
import { JOB_QUEUES, RECORDING_STATUS_STORE } from '../src/state/state.tokens';
import { RecordingStatusEvent } from '../src/state/state.tokens';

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

interface StreamResponse {
  status: number;
  headers: IncomingMessage['headers'];
  response: IncomingMessage;
  close: () => void;
}

interface StreamApp {
  app: INestApplication;
  port: number;
  listeners: Array<(event: RecordingStatusEvent) => void>;
  unsubscribe: jest.Mock;
  subscribe: jest.Mock;
  findAll: jest.Mock;
  callOrder: string[];
}

interface StreamOptions {
  recordingIds?: number[];
}

async function appWithSse(
  cameras: Array<{ id: number; created_at: string }> = [],
  options: StreamOptions = {},
): Promise<StreamApp> {
  const callOrder: string[] = [];
  const listeners: Array<(event: RecordingStatusEvent) => void> = [];
  const unsubscribe = jest.fn().mockResolvedValue(undefined);
  const findAll = jest.fn().mockImplementation(async () => {
    callOrder.push('findAll');
    return cameras;
  });
  const statuses = {
    setRecording: jest.fn(),
    isRecording: jest.fn(),
    getAllStatuses: jest.fn().mockImplementation(async (ids: number[]) => {
      callOrder.push('getAllStatuses');
      return (options.recordingIds ?? [])
        .filter((id) => ids.includes(id))
        .map((cameraId) => ({ cameraId, isRecording: true }));
    }),
    subscribe: jest.fn().mockImplementation(async (listener: (event: RecordingStatusEvent) => void) => {
      callOrder.push('subscribe');
      listeners.push(listener);
      return unsubscribe;
    }),
    clearAll: jest.fn(),
    close: jest.fn(),
  };
  const repository = {
    findAll,
    findById: jest.fn(),
    create: jest.fn(),
    save: jest.fn(),
    delete: jest.fn(),
    deleteWithRecordings: jest.fn(),
  };
  const recordings = {
    findAll: jest.fn(),
    findFailedByCamera: jest.fn(),
    findById: jest.fn(),
    create: jest.fn(),
    save: jest.fn(),
    delete: jest.fn(),
    deleteByCamera: jest.fn(),
  };
  const queues = { enqueue: jest.fn(), close: jest.fn() };

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(MONGOOSE_CONNECTION)
    .useValue({
      models: {},
      on: () => undefined,
      model: (name: string, schema: unknown) => ({ modelName: name, schema }),
    })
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
  await app.listen(0);
  const port = (app.getHttpServer().address() as AddressInfo).port;
  return { app, port, listeners, unsubscribe, subscribe: statuses.subscribe, findAll, callOrder };
}

async function openStream(port: number, cookie?: string): Promise<StreamResponse> {
  return new Promise((resolve, reject) => {
    const client = http.get({
      host: '127.0.0.1',
      port,
      path: '/api/cameras/events/',
      headers: cookie ? { Cookie: cookie } : {},
    }, (response) => {
      resolve({
        status: response.statusCode ?? 0,
        headers: response.headers,
        response,
        close: () => client.destroy(),
      });
    });
    client.on('error', reject);
  });
}

function readBody(response: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = '';
    response.setEncoding('utf8');
    response.on('data', (chunk) => { body += chunk; });
    response.on('end', () => resolve(body));
    response.on('error', reject);
  });
}

class EventReader {
  private buffer = '';
  private pending: Array<(event: string) => void> = [];

  constructor(response: IncomingMessage) {
    response.setEncoding('utf8');
    response.on('data', (chunk: string) => {
      this.buffer += chunk;
      this.drain();
    });
  }

  next(): Promise<string> {
    return new Promise((resolve) => {
      this.pending.push(resolve);
      this.drain();
    });
  }

  buffered(): string {
    return this.buffer;
  }

  private drain(): void {
    while (this.pending.length > 0) {
      const end = this.buffer.indexOf('\n\n');
      if (end < 0) {
        return;
      }
      const event = this.buffer.slice(0, end + 2);
      this.buffer = this.buffer.slice(end + 2);
      this.pending.shift()?.(event);
    }
  }
}

async function loginCookie(app: INestApplication): Promise<string> {
  const response = await request(app.getHttpServer())
    .post('/api/auth/login/')
    .type('form')
    .send({ username: 'testuser', password: 'testpass' })
    .expect(200);
  const cookies = response.headers['set-cookie'] as unknown as string[];
  return cookies[0].split(';')[0];
}

describe('GET /api/cameras/events/', () => {
  it('rejects unauthenticated requests before opening the stream', async () => {
    const { app, port, subscribe } = await appWithSse();
    let stream: StreamResponse | undefined;
    try {
      stream = await openStream(port);
      expect(stream.status).toBe(401);
      expect(stream.headers['content-type']).toBe('application/json');
      expect(await readBody(stream.response)).toBe(
        '{"detail":"Authentication credentials were not provided."}',
      );
      expect(subscribe).not.toHaveBeenCalled();
    } finally {
      stream?.close();
      await app.close();
    }
  });

  it('sends proxy headers and a single Python-JSON snapshot in camera order', async () => {
    const { app, port, callOrder } = await appWithSse(
      [
        { id: 2, created_at: '2026-11-27T20:37:15.000Z' },
        { id: 1, created_at: '2026-11-27T20:37:14.000Z' },
      ],
      { recordingIds: [1] },
    );
    let stream: StreamResponse | undefined;
    try {
      const cookie = await loginCookie(app);
      stream = await openStream(port, cookie);
      expect(stream.status).toBe(200);
      expect(stream.headers['content-type']).toBe('text/event-stream');
      expect(stream.headers['cache-control']).toBe('no-cache');
      expect(stream.headers['x-accel-buffering']).toBe('no');

      const reader = new EventReader(stream.response);
      expect(await reader.next()).toBe(
        'data: [{"id": 2, "is_recording": false}, {"id": 1, "is_recording": true}]\n\n',
      );
      expect(callOrder).toEqual(['subscribe', 'findAll', 'getAllStatuses']);
    } finally {
      stream?.close();
      await app.close();
    }
  });

  it('forwards status changes with numeric camera ids', async () => {
    const { app, port, listeners } = await appWithSse();
    let stream: StreamResponse | undefined;
    try {
      const cookie = await loginCookie(app);
      stream = await openStream(port, cookie);
      const reader = new EventReader(stream.response);
      expect(await reader.next()).toBe('data: []\n\n');

      listeners[0]({ cameraId: 7, isRecording: true });
      expect(await reader.next()).toBe('data: {"camera_id": 7, "is_recording": true}\n\n');

      listeners[0]({ cameraId: 7, isRecording: false });
      expect(await reader.next()).toBe('data: {"camera_id": 7, "is_recording": false}\n\n');
    } finally {
      stream?.close();
      await app.close();
    }
  });

  it('writes keepalive comments every 30 idle seconds', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const { app, port } = await appWithSse();
    let stream: StreamResponse | undefined;
    try {
      const cookie = await loginCookie(app);
      stream = await openStream(port, cookie);
      const reader = new EventReader(stream.response);
      expect(await reader.next()).toBe('data: []\n\n');

      jest.advanceTimersByTime(29_999);
      expect(reader.buffered()).toBe('');
      jest.advanceTimersByTime(1);
      expect(await reader.next()).toBe(': keepalive\n\n');

      jest.advanceTimersByTime(30_000);
      expect(await reader.next()).toBe(': keepalive\n\n');
    } finally {
      jest.useRealTimers();
      stream?.close();
      await app.close();
    }
  });

  it('unsubscribes and clears keepalives when the client disconnects', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const { app, port, unsubscribe } = await appWithSse();
    let stream: StreamResponse | undefined;
    try {
      const cookie = await loginCookie(app);
      stream = await openStream(port, cookie);
      const reader = new EventReader(stream.response);
      expect(await reader.next()).toBe('data: []\n\n');
      expect(unsubscribe).not.toHaveBeenCalled();

      jest.advanceTimersByTime(30_000);
      expect(await reader.next()).toBe(': keepalive\n\n');

      const unsubscribed = new Promise<void>((resolve) => {
        unsubscribe.mockImplementationOnce(async () => resolve());
      });
      stream.close();
      await unsubscribed;
      expect(unsubscribe).toHaveBeenCalledTimes(1);

      jest.advanceTimersByTime(60_000);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(reader.buffered()).toBe('');
    } finally {
      jest.useRealTimers();
      stream?.close();
      await app.close();
    }
  });
});
