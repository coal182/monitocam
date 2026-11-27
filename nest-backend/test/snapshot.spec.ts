import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Test } from '@nestjs/testing';
import { AppConfig, APP_CONFIG } from '../src/config/config.tokens';
import {
  DELAY_PROVIDER,
  PROCESS_REGISTRY,
  PROCESS_SPAWNER,
} from '../src/workers/worker.tokens';
import { ManagedProcess } from '../src/workers/process-spawner';
import { SnapshotDaemon } from '../src/workers/snapshot.service';
import { InMemoryProcessRegistry, WorkerLifecycle } from '../src/workers/worker-runtime';

const RTSP_URL = 'rtsp://camera.local/stream';

function config(recordingsPath: string): AppConfig {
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
    recordingsPath,
    timeZone: 'UTC',
    fragmentDuration: 1800,
    gifTargetDuration: 30,
    gifFps: 24,
    cookieSecure: false,
    sessionTtlSeconds: 86400,
  };
}

function pendingProcess(shouldExit: () => boolean = () => false): ManagedProcess {
  return {
    pid: 4242,
    wait: jest.fn(() =>
      shouldExit() ? Promise.resolve(1) : new Promise<number | null>(() => undefined),
    ),
    stderrText: jest.fn(() => ''),
    terminate: jest.fn().mockResolvedValue(undefined),
  };
}

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function setup(recordingsPath: string, totalExits = 0) {
  const processes: ManagedProcess[] = [];
  const active = new Map<string, ManagedProcess>();
  let remainingExits = totalExits;
  const spawner = {
    spawn: jest.fn(() => {
      const process = pendingProcess(() => remainingExits-- > 0);
      processes.push(process);
      return process;
    }),
  };
  const registry = {
    terminating: false,
    register: jest.fn((key: string, process: ManagedProcess) => active.set(key, process)),
    unregister: jest.fn((key: string) => active.delete(key)),
    get: jest.fn((key: string) => active.get(key)),
    terminateAll: jest.fn().mockResolvedValue(undefined),
  };
  const delay = { wait: jest.fn().mockResolvedValue(undefined) };
  const moduleRef = await Test.createTestingModule({
    providers: [
      SnapshotDaemon,
      { provide: APP_CONFIG, useValue: config(recordingsPath) },
      { provide: PROCESS_SPAWNER, useValue: spawner },
      { provide: PROCESS_REGISTRY, useValue: registry },
      { provide: DELAY_PROVIDER, useValue: delay },
    ],
  }).compile();

  return {
    daemon: moduleRef.get(SnapshotDaemon),
    spawner,
    registry,
    delay,
    processes,
    active,
  };
}

describe('snapshot daemon', () => {
  let recordingsPath: string;

  beforeEach(() => {
    recordingsPath = mkdtempSync(join(tmpdir(), 'monitocam-snapshot-daemon-'));
  });

  afterEach(() => {
    rmSync(recordingsPath, { recursive: true, force: true });
  });

  it('captures into the endpoint path with the exact Django ffmpeg arguments', async () => {
    const { daemon, spawner, registry } = await setup(recordingsPath);

    await expect(daemon.start(7, RTSP_URL)).resolves.toBe(true);

    const output = join(recordingsPath, 'camera_7', 'snapshot.jpg');
    expect(existsSync(join(recordingsPath, 'camera_7'))).toBe(true);
    expect(spawner.spawn).toHaveBeenCalledWith(
      'ffmpeg',
      [
        '-rtsp_transport',
        'udp',
        '-timeout',
        '3000000',
        '-i',
        RTSP_URL,
        '-vf',
        'fps=1/2',
        '-q:v',
        '5',
        '-update',
        '1',
        '-y',
        output,
      ],
      { detached: true },
    );
    expect(registry.register).toHaveBeenCalledWith('snapshot:7', expect.anything());
  });

  it('is idempotent per camera and restarts after an explicit stop', async () => {
    const { daemon, spawner, registry, active } = await setup(recordingsPath);

    await expect(daemon.start(7, RTSP_URL)).resolves.toBe(true);
    await expect(daemon.start(7, RTSP_URL)).resolves.toBe(false);
    expect(spawner.spawn).toHaveBeenCalledTimes(1);

    await expect(daemon.stop(7)).resolves.toBe(true);
    expect(active.get('snapshot:7')).toBeUndefined();
    expect(spawner.spawn.mock.results[0].value.terminate).toHaveBeenCalledTimes(1);

    await expect(daemon.stop(7)).resolves.toBe(false);
    await expect(daemon.start(7, RTSP_URL)).resolves.toBe(true);
    expect(spawner.spawn).toHaveBeenCalledTimes(2);
    expect(registry.register).toHaveBeenLastCalledWith('snapshot:7', expect.anything());
  });

  it('restarts a dead ffmpeg process with backoff from 1s doubling up to 30s', async () => {
    const { daemon, spawner, delay, active } = await setup(recordingsPath, 8);

    await expect(daemon.start(7, RTSP_URL)).resolves.toBe(true);
    await settle();

    expect(delay.wait.mock.calls).toEqual([
      [1_000],
      [2_000],
      [4_000],
      [8_000],
      [16_000],
      [30_000],
      [30_000],
      [30_000],
    ]);
    expect(spawner.spawn).toHaveBeenCalledTimes(9);
    expect(active.get('snapshot:7')).toBe(spawner.spawn.mock.results[8].value);
  });

  it('starts the daemon even when the first ffmpeg spawn fails, then retries', async () => {
    let attempts = 0;
    const spawner = {
      spawn: jest.fn(() => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error('spawn failed');
        }
        return pendingProcess();
      }),
    };
    const active = new Map<string, ManagedProcess>();
    const registry = {
      terminating: false,
      register: jest.fn((key: string, process: ManagedProcess) => active.set(key, process)),
      unregister: jest.fn((key: string) => active.delete(key)),
      get: jest.fn((key: string) => active.get(key)),
      terminateAll: jest.fn(),
    };
    const delay = { wait: jest.fn().mockResolvedValue(undefined) };
    const daemon = new SnapshotDaemon(config(recordingsPath), spawner as never, registry, delay);

    await expect(daemon.start(7, RTSP_URL)).resolves.toBe(true);
    await settle();

    expect(spawner.spawn).toHaveBeenCalledTimes(2);
    expect(delay.wait).toHaveBeenCalledWith(1_000);
    expect(active.get('snapshot:7')).toBe(spawner.spawn.mock.results[1].value);
  });

  it('keeps retrying after an ffmpeg spawn failure', async () => {
    const active = new Map<string, ManagedProcess>();
    const processes: ManagedProcess[] = [];
    let remainingExits = 1;
    let attempts = 0;
    const spawner = {
      spawn: jest.fn(() => {
        attempts += 1;
        if (attempts === 2) {
          throw new Error('spawn failed');
        }
        const process = pendingProcess(() => remainingExits-- > 0);
        processes.push(process);
        return process;
      }),
    };
    const registry = {
      terminating: false,
      register: jest.fn((key: string, process: ManagedProcess) => active.set(key, process)),
      unregister: jest.fn((key: string) => active.delete(key)),
      get: jest.fn((key: string) => active.get(key)),
      terminateAll: jest.fn(),
    };
    const delay = { wait: jest.fn().mockResolvedValue(undefined) };
    const daemon = new SnapshotDaemon(
      config(recordingsPath),
      spawner as never,
      registry,
      delay,
    );

    await daemon.start(7, RTSP_URL);
    await settle();

    expect(spawner.spawn).toHaveBeenCalledTimes(3);
    expect(delay.wait.mock.calls).toEqual([[1_000], [2_000]]);
    expect(registry.get('snapshot:7')).toBe(processes[1]);
  });

  it('shuts down with both recording and snapshot processes terminated and no restart', async () => {
    const registry = new InMemoryProcessRegistry();
    let resolveWait: ((code: number | null) => void) | undefined;
    const snapshotProcess: ManagedProcess = {
      pid: 4242,
      wait: jest.fn(
        () =>
          new Promise<number | null>((resolve) => {
            resolveWait = resolve;
          }),
      ),
      stderrText: jest.fn(() => ''),
      terminate: jest.fn().mockResolvedValue(undefined),
    };
    const spawner = { spawn: jest.fn().mockReturnValue(snapshotProcess) };
    const delay = { wait: jest.fn().mockResolvedValue(undefined) };
    const daemon = new SnapshotDaemon(
      config(recordingsPath),
      spawner as never,
      registry,
      delay,
    );
    await daemon.start(7, RTSP_URL);
    const recordingProcess = pendingProcess();
    registry.register('recording:7', recordingProcess);
    const lifecycle = new WorkerLifecycle(
      { start: jest.fn(), close: jest.fn() } as never,
      registry,
    );

    await lifecycle.onApplicationShutdown();
    resolveWait?.(1);
    await settle();

    expect(snapshotProcess.terminate).toHaveBeenCalledTimes(1);
    expect(recordingProcess.terminate).toHaveBeenCalledTimes(1);
    expect(registry.get('snapshot:7')).toBeUndefined();
    expect(spawner.spawn).toHaveBeenCalledTimes(1);
    expect(delay.wait).not.toHaveBeenCalled();
    await expect(daemon.start(7, RTSP_URL)).resolves.toBe(false);
  });
});
