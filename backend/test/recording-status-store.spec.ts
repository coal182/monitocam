import Redis from 'ioredis';
import { AppConfig, APP_CONFIG } from '../src/config/config.tokens';
import { RedisRecordingStatusStore } from '../src/state/redis-recording-status.store';

jest.mock('ioredis', () => ({
  __esModule: true,
  default: jest.fn(),
}));

interface FakeRedis {
  set: jest.Mock;
  del: jest.Mock;
  get: jest.Mock;
  mget: jest.Mock;
  publish: jest.Mock;
  connect: jest.Mock;
  subscribe: jest.Mock;
  unsubscribe: jest.Mock;
  quit: jest.Mock;
  on: jest.Mock;
  emitMessage: (channel: string, payload: string) => void;
}

function fakeRedis(): FakeRedis {
  const listeners = new Map<string, (channel: string, payload: string) => void>();
  return {
    set: jest.fn().mockResolvedValue('OK'),
    del: jest.fn().mockResolvedValue(1),
    get: jest.fn().mockResolvedValue(null),
    mget: jest.fn().mockResolvedValue([]),
    publish: jest.fn().mockResolvedValue(1),
    connect: jest.fn().mockResolvedValue(undefined),
    subscribe: jest.fn().mockResolvedValue(1),
    unsubscribe: jest.fn().mockResolvedValue(1),
    quit: jest.fn().mockResolvedValue('OK'),
    on: jest.fn((event: string, listener: (channel: string, payload: string) => void) => {
      listeners.set(event, listener);
    }),
    emitMessage: (channel, payload) => listeners.get('message')?.(channel, payload),
  };
}

function config(): AppConfig {
  return {
    jwtSecret: 'test-secret',
    auth: {},
    redis: {
      url: 'redis://redis:6379/1',
      db: 1,
      statusChannel: 'monitocam:status:nest',
      queuePrefix: 'nest',
      keyPrefix: 'nest:recording:',
    },
    mongoUri: 'mongodb://mongo:27017/monitocam?replicaSet=rs0',
    recordingsPath: '/var/lib/monitocam/recordings',
    timeZone: 'Europe/Madrid',
    fragmentDuration: 1800,
    gifTargetDuration: 30,
    gifFps: 24,
    cookieSecure: false,
    sessionTtlSeconds: 86400,
  };
}

describe('RedisRecordingStatusStore', () => {
  let clients: FakeRedis[];
  let store: RedisRecordingStatusStore;

  beforeEach(() => {
    clients = [];
    (Redis as unknown as jest.Mock).mockImplementation(() => {
      const client = fakeRedis();
      clients.push(client);
      return client;
    });
    store = new RedisRecordingStatusStore(config());
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('sets a prefixed key and publishes a start event through the Nest channel', async () => {
    await store.setRecording(7, true);

    expect(clients).toHaveLength(1);
    expect(clients[0].set).toHaveBeenCalledWith('nest:recording:7', '1');
    expect(clients[0].del).not.toHaveBeenCalled();
    expect(clients[0].publish).toHaveBeenCalledWith(
      'monitocam:status:nest',
      '{"camera_id":7,"is_recording":true}',
    );
  });

  it('deletes the prefixed key and still publishes a stop event', async () => {
    await store.setRecording(7, false);

    expect(clients[0].del).toHaveBeenCalledWith('nest:recording:7');
    expect(clients[0].set).not.toHaveBeenCalled();
    expect(clients[0].publish).toHaveBeenCalledWith(
      'monitocam:status:nest',
      '{"camera_id":7,"is_recording":false}',
    );
  });

  it('reads only prefixed keys and reports present values as recording', async () => {
    await expect(store.isRecording(3)).resolves.toBe(false);
    expect(clients[0].get).toHaveBeenCalledWith('nest:recording:3');

    clients[0].mget.mockResolvedValue(['1', null, '1']);

    await expect(store.getAllStatuses([1, 2, 3])).resolves.toEqual([
      { cameraId: 1, isRecording: true },
      { cameraId: 3, isRecording: true },
    ]);
    expect(clients[0].mget).toHaveBeenCalledWith(
      'nest:recording:1',
      'nest:recording:2',
      'nest:recording:3',
    );

    await expect(store.getAllStatuses([])).resolves.toEqual([]);
    expect(clients[0].mget).toHaveBeenCalledTimes(1);
  });

  it('clears only known Nest status keys without publishing an event', async () => {
    await store.clearAll([4, 5]);

    expect(clients[0].del).toHaveBeenCalledWith('nest:recording:4', 'nest:recording:5');
    expect(clients[0].publish).not.toHaveBeenCalled();

    await store.clearAll([]);
    expect(clients[0].del).toHaveBeenCalledTimes(1);
  });

  it('forwards matching channel messages and ignores other channels or malformed payloads', async () => {
    const events: Array<{ cameraId: number; isRecording: boolean }> = [];
    await store.isRecording(1);
    const unsubscribe = await store.subscribe((event) => events.push(event));

    expect(clients).toHaveLength(2);
    const subscriber = clients[1];
    expect(subscriber.connect).toHaveBeenCalledTimes(1);
    expect(subscriber.subscribe).toHaveBeenCalledWith('monitocam:status:nest');

    subscriber.emitMessage('cameras:status', '{"camera_id":9,"is_recording":true}');
    subscriber.emitMessage('monitocam:status:nest', 'not json');
    subscriber.emitMessage('monitocam:status:nest', '{"camera_id":9,"is_recording":true}');
    subscriber.emitMessage('monitocam:status:nest', '{"camera_id":9,"is_recording":false}');

    expect(events).toEqual([
      { cameraId: 9, isRecording: true },
      { cameraId: 9, isRecording: false },
    ]);

    await unsubscribe();

    expect(subscriber.unsubscribe).toHaveBeenCalledWith('monitocam:status:nest');
    expect(subscriber.quit).toHaveBeenCalledTimes(1);
  });

  it('closes both Redis connections when the module is destroyed', async () => {
    await store.isRecording(1);
    await store.subscribe(() => undefined);

    await store.onModuleDestroy();

    expect(clients[0].quit).toHaveBeenCalledTimes(1);
    expect(clients[1].quit).toHaveBeenCalledTimes(1);
  });
});
