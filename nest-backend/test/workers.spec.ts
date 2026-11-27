import { Queue, Worker } from 'bullmq';
import { AppConfig, APP_CONFIG } from '../src/config/config.tokens';
import { BullMQJobQueues } from '../src/state/bullmq-job-queues';
import { BullMQWorkerRuntime, workerOptions } from '../src/state/bullmq-worker-runtime';
import { CAMERA_REPOSITORY, CameraRepository } from '../src/database/repository.tokens';
import { RECORDING_STATUS_STORE, RecordingStatusStore } from '../src/state/state.tokens';
import { InMemoryProcessRegistry, WorkerLifecycle, WorkerStartup } from '../src/workers/worker-runtime';
import { ManagedProcess } from '../src/workers/process-spawner';

jest.mock('bullmq', () => ({
  Queue: jest.fn().mockImplementation(() => ({
    add: jest.fn().mockResolvedValue(1),
    close: jest.fn().mockResolvedValue(undefined),
  })),
  Worker: jest.fn().mockImplementation(() => ({
    close: jest.fn().mockResolvedValue(undefined),
  })),
  QueueEvents: jest.fn().mockImplementation(() => ({
    close: jest.fn().mockResolvedValue(undefined),
  })),
}));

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
    timeZone: 'UTC',
    fragmentDuration: 1800,
    gifTargetDuration: 30,
    gifFps: 24,
    cookieSecure: false,
    sessionTtlSeconds: 86400,
  };
}

function processFake(error = false): ManagedProcess {
  return {
    pid: 1,
    wait: jest.fn().mockResolvedValue(0),
    stderrText: jest.fn(() => ''),
    terminate: error
      ? jest.fn().mockRejectedValue(new Error('already gone'))
      : jest.fn().mockResolvedValue(undefined),
  };
}

describe('BullMQ queue and worker isolation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('creates all three queues on the Nest Redis database with the Nest prefix', async () => {
    const queues = new BullMQJobQueues(config());

    await queues.enqueue('recordings', 'start-recording', { cameraId: 1 });
    await queues.enqueue('media', 'generate-gif', { recordingId: 2 });
    await queues.enqueue('maintenance', 'cleanup', { days: 30 });
    await queues.close();

    const queueMock = Queue as jest.MockedClass<typeof Queue>;
    expect(queueMock.mock.calls.map((call) => call[0])).toEqual([
      'recordings',
      'media',
      'maintenance',
    ]);
    for (const call of queueMock.mock.calls) {
      expect(call[1]).toMatchObject({
        connection: { url: 'redis://redis:6379/1' },
        prefix: 'nest',
      });
    }
  });

  it('waits for a job result through QueueEvents and reports a timeout as false', async () => {
    const waitUntilFinished = jest
      .fn()
      .mockResolvedValueOnce('done')
      .mockRejectedValueOnce(new Error('timed out'));
    const queueMock = Queue as jest.MockedClass<typeof Queue>;
    queueMock.mockImplementationOnce(
      () =>
        ({
          add: jest.fn().mockResolvedValue({ waitUntilFinished }),
          close: jest.fn().mockResolvedValue(undefined),
        }) as unknown as Queue,
    );
    const queues = new BullMQJobQueues(config());

    await expect(queues.enqueueAndWait('recordings', 'stop-recording', { cameraId: 7 }, 5000)).resolves.toBe(true);
    await expect(queues.enqueueAndWait('recordings', 'stop-recording', { cameraId: 7 }, 5000)).resolves.toBe(false);
    expect(waitUntilFinished).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ close: expect.any(Function) }),
      5000,
    );

    await queues.close();
    const eventsMock = jest.requireMock('bullmq').QueueEvents as jest.Mock;
    await expect(eventsMock.mock.results[0].value.close()).resolves.toBeUndefined();
  });

  it('uses concurrency 2 and lock/stall windows longer than the 2100-second fragment wait', () => {
    const recording = workerOptions(config(), 'recordings');
    const media = workerOptions(config(), 'media');

    expect(recording).toMatchObject({
      prefix: 'nest',
      concurrency: 2,
      maxStalledCount: 1,
      connection: { url: 'redis://redis:6379/1', maxRetriesPerRequest: null },
    });
    expect(recording.lockDuration).toBeGreaterThan(2_100_000);
    expect(recording.stalledInterval).toBeGreaterThan(2_100_000);
    expect(media.concurrency).toBe(1);
    expect(workerOptions(config(), 'maintenance').concurrency).toBe(1);
  });

  it('registers a prefixed worker and passes the queue-facing handler through', async () => {
    const runtime = new BullMQWorkerRuntime(
      config(),
      'recordings',
      async (job: { name: string }) => ({ handled: job.name }),
    );
    const lifecycle = new WorkerLifecycle(runtime, new InMemoryProcessRegistry());

    await lifecycle.onModuleInit();

    const workerMock = Worker as jest.MockedClass<typeof Worker>;
    expect(workerMock.mock.calls[0][0]).toBe('recordings');
    expect(workerMock.mock.calls[0][2]).toMatchObject({
      prefix: 'nest',
      concurrency: 2,
    });
    const registeredHandler = workerMock.mock.calls[0][1] as (job: unknown) => Promise<unknown>;
    await expect(registeredHandler({ name: 'start-recording', data: { cameraId: 7 } })).resolves.toEqual(
      { handled: 'start-recording' },
    );

    await lifecycle.onApplicationShutdown();
    const workerInstance = (Worker as unknown as jest.Mock).mock.results[0].value as {
      close: jest.Mock;
    };
    expect(workerInstance.close).toHaveBeenCalledTimes(1);
  });

  it('clears only known Nest status keys on recorder startup', async () => {
    const cameras = {
      findAll: jest.fn().mockResolvedValue([{ id: 1 }, { id: 2 }]),
    } as unknown as jest.Mocked<CameraRepository>;
    const statuses = {
      clearAll: jest.fn().mockResolvedValue(undefined),
    } as unknown as jest.Mocked<RecordingStatusStore>;
    const startup = new WorkerStartup(cameras, statuses);

    await startup.onModuleInit();

    expect(cameras.findAll).toHaveBeenCalledTimes(1);
    expect(statuses.clearAll).toHaveBeenCalledWith([1, 2]);
  });

  it('terminates recording and snapshot processes on shutdown, even when one termination fails', async () => {
    const registry = new InMemoryProcessRegistry();
    const recording = processFake();
    const snapshot = processFake(true);
    registry.register('recording:7', recording);
    registry.register('snapshot:7', snapshot);
    const lifecycle = new WorkerLifecycle(
      { start: jest.fn(), close: jest.fn() } as never,
      registry,
    );

    await lifecycle.onApplicationShutdown();

    expect(recording.terminate).toHaveBeenCalledTimes(1);
    expect(snapshot.terminate).toHaveBeenCalledTimes(1);
    expect(registry.get('recording:7')).toBeUndefined();
    expect(registry.get('snapshot:7')).toBeUndefined();
    expect(registry.terminating).toBe(true);
  });
});
