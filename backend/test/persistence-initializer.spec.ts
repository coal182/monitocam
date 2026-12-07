import { AppConfig } from '../src/config/config.tokens';
import { PersistenceInitializer } from '../src/database/persistence.initializer';

const MONGO_URI = 'mongodb://mongo:27017/monitocam?replicaSet=rs0';

function fakeModel() {
  return { init: jest.fn().mockResolvedValue(undefined) };
}

function initializerWith(readyState: number) {
  const camera = fakeModel();
  const recording = fakeModel();
  const counter = fakeModel();
  const connection = {
    readyState,
    openUri: jest.fn().mockResolvedValue(undefined),
    models: { Camera: camera, Recording: recording, Counter: counter },
    close: jest.fn().mockResolvedValue(undefined),
  };
  const config = { mongoUri: MONGO_URI } as AppConfig;
  const initializer = new PersistenceInitializer(
    connection as never,
    config,
    camera as never,
    recording as never,
    counter as never,
  );
  return { initializer, connection, camera, recording, counter };
}

describe('PersistenceInitializer', () => {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalWorkerId = process.env.JEST_WORKER_ID;

  afterEach(() => {
    if (originalNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = originalNodeEnv;
    }
    if (originalWorkerId === undefined) {
      delete process.env.JEST_WORKER_ID;
    } else {
      process.env.JEST_WORKER_ID = originalWorkerId;
    }
  });

  it('opens the validated replica-set URI and ensures all model indexes at startup', async () => {
    process.env.NODE_ENV = 'production';
    const { initializer, connection, camera, recording, counter } = initializerWith(0);

    await initializer.onModuleInit();

    expect(connection.openUri).toHaveBeenCalledWith(MONGO_URI, expect.any(Object));
    expect(camera.init).toHaveBeenCalledTimes(1);
    expect(recording.init).toHaveBeenCalledTimes(1);
    expect(counter.init).toHaveBeenCalledTimes(1);
  });

  it('does not open a connection during unit tests', async () => {
    process.env.NODE_ENV = 'test';
    const { initializer, connection } = initializerWith(0);

    await initializer.onModuleInit();

    expect(connection.openUri).not.toHaveBeenCalled();
  });

  it('does not open a connection in Jest when NODE_ENV has been cleared', async () => {
    delete process.env.NODE_ENV;
    process.env.JEST_WORKER_ID = '1';
    const { initializer, connection } = initializerWith(0);

    await initializer.onModuleInit();

    expect(connection.openUri).not.toHaveBeenCalled();
  });

  it('ensures indexes when the connection is already open', async () => {
    process.env.NODE_ENV = 'production';
    const { initializer, connection, camera } = initializerWith(1);

    await initializer.onModuleInit();

    expect(connection.openUri).not.toHaveBeenCalled();
    expect(camera.init).toHaveBeenCalledTimes(1);
  });
});
