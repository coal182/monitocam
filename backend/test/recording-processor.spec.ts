import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Test } from '@nestjs/testing';
import { AppConfig, APP_CONFIG } from '../src/config/config.tokens';
import { Camera } from '../src/database/domain/camera';
import { Recording } from '../src/database/domain/recording';
import {
  CAMERA_REPOSITORY,
  CameraRepository,
  RECORDING_REPOSITORY,
  RecordingRepository,
} from '../src/database/repository.tokens';
import { JOB_QUEUES, RECORDING_STATUS_STORE, RecordingStatusStore } from '../src/state/state.tokens';
import { RecordingProcessor } from '../src/workers/recording.processor';
import {
  CLOCK,
  DELAY_PROVIDER,
  GIF_SERVICE,
  PROCESS_REGISTRY,
  PROCESS_SPAWNER,
  SNAPSHOT_DAEMON,
} from '../src/workers/worker.tokens';
import { ManagedProcess } from '../src/workers/process-spawner';
import { GifService } from '../src/workers/gif.service';

const START = new Date('2026-11-27T20:37:00.000Z');
const END = new Date('2026-11-27T20:37:03.000Z');
const RTSP_URL = 'rtsp://camera.local/stream';

function config(overrides: Partial<AppConfig> = {}): AppConfig {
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
    ...overrides,
  };
}

function camera(overrides: Partial<Camera> = {}): Camera {
  return {
    id: 7,
    name: 'Front Door',
    rtsp_url: RTSP_URL,
    enabled: true,
    created_at: '2026-11-27T20:00:00.000Z',
    ...overrides,
  };
}

function recording(input: Partial<Recording> & { id: number; camera: number }): Recording {
  return {
    camera_name: 'Front Door',
    filename: 'FrontDoor_2026-11-27_20-37.mp4',
    path: '/tmp/FrontDoor_2026-11-27_20-37.mp4',
    status: 'running',
    error_message: '',
    start_time: START.toISOString(),
    end_time: null,
    duration: null,
    size: null,
    has_gif: false,
    created_at: START.toISOString(),
    timestamp: START.toISOString(),
    ...input,
  };
}

interface ManagedProcessFake extends ManagedProcess {
  wait: jest.Mock;
  terminate: jest.Mock;
  stderr: string;
}

function managedProcess(exitCode: number | null = 0, stderr = ''): ManagedProcessFake {
  return {
    pid: 4242,
    stderr,
    wait: jest.fn().mockResolvedValue(exitCode),
    terminate: jest.fn().mockResolvedValue(undefined),
    stderrText: jest.fn((limit = 2000) => stderr.slice(-limit)),
  };
}

async function setup(options: {
  cameras?: Camera[];
  exitCode?: number | null;
  stderr?: string;
  clock?: jest.Mock;
  appConfig?: Partial<AppConfig>;
} = {}) {
  const events: string[] = [];
  const cameras = options.cameras ?? [camera()];
  const process = managedProcess(options.exitCode ?? 0, options.stderr ?? '');
  const cameraRepository = {
    findAll: jest.fn().mockResolvedValue(cameras),
    findById: jest.fn().mockImplementation(async (id: number) => cameras.find((c) => c.id === id) ?? null),
  } as unknown as jest.Mocked<CameraRepository>;
  const recordingRepository = {
    create: jest.fn().mockImplementation(async (input) => recording({ ...input, id: 42 })),
    save: jest.fn().mockImplementation(async (value: Recording) => value),
    findAll: jest.fn().mockResolvedValue([]),
  } as unknown as jest.Mocked<RecordingRepository>;
  const statuses = {
    setRecording: jest.fn().mockImplementation(async () => {
      events.push('status');
    }),
  } as unknown as jest.Mocked<RecordingStatusStore>;
  const queues = {
    enqueue: jest.fn().mockImplementation(async () => {
      events.push('enqueue');
    }),
  };
  const spawner = {
    spawn: jest.fn().mockImplementation(() => {
      events.push('spawn');
      return process;
    }),
  };
  const registry = {
    terminating: false,
    register: jest.fn(),
    unregister: jest.fn(),
    get: jest.fn(() => process),
    terminateAll: jest.fn().mockResolvedValue(undefined),
  };
  const delay = {
    wait: jest.fn().mockImplementation(async () => {
      events.push('delay');
    }),
  };
  const gif = {
    generate: jest.fn().mockImplementation(async () => {
      events.push('gif');
      return '/tmp/FrontDoor.gif';
    }),
  } as unknown as jest.Mocked<GifService>;
  const snapshot = {
    start: jest.fn().mockImplementation(async () => {
      events.push('snapshot-start');
      return true;
    }),
    stop: jest.fn().mockImplementation(async () => {
      events.push('snapshot-stop');
      return true;
    }),
  };
  const clock = options.clock ?? jest.fn().mockReturnValueOnce(START).mockReturnValueOnce(END);

  const moduleRef = await Test.createTestingModule({
    providers: [
      RecordingProcessor,
      { provide: APP_CONFIG, useValue: config(options.appConfig) },
      { provide: CAMERA_REPOSITORY, useValue: cameraRepository },
      { provide: RECORDING_REPOSITORY, useValue: recordingRepository },
      { provide: RECORDING_STATUS_STORE, useValue: statuses },
      { provide: JOB_QUEUES, useValue: queues },
      { provide: PROCESS_SPAWNER, useValue: spawner },
      { provide: PROCESS_REGISTRY, useValue: registry },
      { provide: DELAY_PROVIDER, useValue: delay },
      { provide: GIF_SERVICE, useValue: gif },
      { provide: SNAPSHOT_DAEMON, useValue: snapshot },
      { provide: CLOCK, useValue: { now: clock } },
    ],
  }).compile();

  return {
    processor: moduleRef.get(RecordingProcessor),
    cameraRepository,
    recordingRepository,
    statuses,
    queues,
    spawner,
    process,
    registry,
    delay,
    gif,
    snapshot,
    clock,
    events,
  };
}

describe('RecordingProcessor', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'monitocam-recorder-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('records a fragment end to end and chains the next one through the queue', async () => {
    const {
      processor,
      recordingRepository,
      statuses,
      queues,
      spawner,
      process,
      delay,
      gif,
      snapshot,
      events,
    } = await setup({ appConfig: { recordingsPath: tempDir } });
    const output = join(tempDir, 'camera_7', 'FrontDoor_2026-11-27_20-37.mp4');
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, Buffer.alloc(1024, 1));

    await expect(
      processor.process({ name: 'start-recording', data: { cameraId: 7 } }),
    ).resolves.toBe(true);

    expect(spawner.spawn).toHaveBeenCalledWith(
      'ffmpeg',
      [
        '-rtsp_transport',
        'udp',
        '-i',
        RTSP_URL,
        '-c:v',
        'copy',
        '-an',
        '-f',
        'mp4',
        '-movflags',
        '+frag_keyframe+empty_moov+default_base_moof',
        '-t',
        '1800',
        output,
      ],
      { captureStderr: true, detached: true },
    );
    expect(recordingRepository.create).toHaveBeenCalledWith(
      expect.objectContaining({
        camera: 7,
        filename: 'FrontDoor_2026-11-27_20-37.mp4',
        path: output,
        status: 'running',
        start_time: START,
      }),
    );
    expect(process.wait).toHaveBeenCalledWith(2_100_000);
    expect(statuses.setRecording).toHaveBeenNthCalledWith(1, 7, true);
    expect(snapshot.start).toHaveBeenCalledWith(7, RTSP_URL);
    expect(events.indexOf('status')).toBeLessThan(events.indexOf('snapshot-start'));
    expect(statuses.setRecording).toHaveBeenNthCalledWith(2, 7, false);
    const finalized = (recordingRepository.save as jest.Mock).mock.calls[0][0];
    expect(finalized).toMatchObject({
      status: 'completed',
      end_time: END.toISOString(),
      duration: 3,
      size: 1024,
      has_gif: false,
    });
    expect(gif.generate).toHaveBeenCalledWith(output, undefined, 3, 30, 24);
    expect((recordingRepository.save as jest.Mock).mock.calls[1][0].has_gif).toBe(true);
    expect(queues.enqueue).toHaveBeenCalledWith('recordings', 'start-recording', { cameraId: 7 });
    expect(events.indexOf('gif')).toBeLessThan(events.indexOf('enqueue'));
    expect(delay.wait).not.toHaveBeenCalled();
  });

  it.each([
    ['missing', []],
    ['disabled', [camera({ enabled: false })]],
  ])('does nothing for a %s camera', async (_label, cameras) => {
    const { processor, spawner, recordingRepository, statuses, queues, snapshot } = await setup({
      cameras,
    });

    await expect(processor.process({ name: 'start-recording', data: { cameraId: 7 } })).resolves.toBe(
      false,
    );

    expect(snapshot.start).not.toHaveBeenCalled();
    expect(spawner.spawn).not.toHaveBeenCalled();
    expect(recordingRepository.create).not.toHaveBeenCalled();
    expect(statuses.setRecording).not.toHaveBeenCalled();
    expect(queues.enqueue).not.toHaveBeenCalled();
  });

  it('keeps a failed fragment with the last 2000 stderr chars and retries after 30 seconds', async () => {
    const stderr = 'a'.repeat(2200) + 'END';
    const {
      processor,
      recordingRepository,
      statuses,
      queues,
      spawner,
      process,
      delay,
      gif,
      events,
    } = await setup({ exitCode: 1, stderr, appConfig: { recordingsPath: tempDir } });

    await expect(
      processor.process({ name: 'start-recording', data: { cameraId: 7 } }),
    ).resolves.toBe(true);

    expect(spawner.spawn).toHaveBeenCalledTimes(1);
    expect(process.stderrText).toHaveBeenCalledWith(2000);
    expect(recordingRepository.save).toHaveBeenCalledTimes(1);
    const failed = (recordingRepository.save as jest.Mock).mock.calls[0][0];
    expect(failed).toMatchObject({
      status: 'failed',
      error_message: `${'a'.repeat(1997)}END`,
      end_time: END.toISOString(),
      duration: 3,
    });
    expect(gif.generate).not.toHaveBeenCalled();
    expect(statuses.setRecording).toHaveBeenNthCalledWith(2, 7, false);
    expect(delay.wait).toHaveBeenCalledWith(30_000);
    expect(queues.enqueue).toHaveBeenCalledWith('recordings', 'start-recording', { cameraId: 7 });
    expect(events.indexOf('delay')).toBeLessThan(events.indexOf('enqueue'));
  });

  it('does not chain a failed fragment when the camera was disabled during the retry delay', async () => {
    const { processor, cameraRepository, queues, delay } = await setup({
      exitCode: 1,
      appConfig: { recordingsPath: tempDir },
    });
    cameraRepository.findById
      .mockResolvedValueOnce(camera())
      .mockResolvedValueOnce(camera({ enabled: false }));

    await processor.process({ name: 'start-recording', data: { cameraId: 7 } });

    expect(delay.wait).toHaveBeenCalledWith(30_000);
    expect(queues.enqueue).not.toHaveBeenCalled();
  });

  it('stops a fragment by terminating its process, clearing status and closing the open recording', async () => {
    const {
      processor,
      process,
      registry,
      statuses,
      recordingRepository,
      snapshot,
    } = await setup({ clock: jest.fn().mockReturnValueOnce(END) });
    const video = join(tempDir, 'camera_7', 'FrontDoor.mp4');
    mkdirSync(dirname(video), { recursive: true });
    writeFileSync(video, Buffer.alloc(64, 7));
    recordingRepository.findAll.mockResolvedValue([
      recording({ id: 41, camera: 7, path: video, end_time: null, start_time: START.toISOString() }),
    ]);

    await expect(processor.process({ name: 'stop-recording', data: { cameraId: 7 } })).resolves.toBe(true);

    expect(process.terminate).toHaveBeenCalledTimes(1);
    expect(registry.unregister).toHaveBeenCalledWith('recording:7');
    expect(snapshot.stop).toHaveBeenCalledWith(7);
    expect(statuses.setRecording).toHaveBeenCalledWith(7, false);
    const saved = (recordingRepository.save as jest.Mock).mock.calls[0][0];
    expect(saved).toMatchObject({ end_time: END.toISOString(), duration: 3, size: 64 });
  });

  it('uses the fragment duration for inline GIF generation when duration rounds to zero', async () => {
    const { processor, gif } = await setup({
      appConfig: { recordingsPath: tempDir },
      clock: jest.fn().mockReturnValue(START),
    });
    const output = join(tempDir, 'camera_7', 'FrontDoor_2026-11-27_20-37.mp4');
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, Buffer.alloc(16, 1));

    await processor.process({ name: 'start-recording', data: { cameraId: 7 } });

    expect(gif.generate).toHaveBeenCalledWith(output, undefined, 1800, 30, 24);
  });

  it('does not spawn a fragment after shutdown has begun', async () => {
    const { processor, spawner, registry, statuses, queues } = await setup({
      appConfig: { recordingsPath: tempDir },
    });
    registry.terminating = true;

    await expect(
      processor.process({ name: 'start-recording', data: { cameraId: 7 } }),
    ).resolves.toBe(false);

    expect(spawner.spawn).not.toHaveBeenCalled();
    expect(statuses.setRecording).not.toHaveBeenCalled();
    expect(queues.enqueue).not.toHaveBeenCalled();
  });

  it('does not chain the next fragment when shutdown starts during the retry delay', async () => {
    const { processor, delay, registry, queues } = await setup({
      exitCode: 1,
      appConfig: { recordingsPath: tempDir },
    });
    delay.wait.mockImplementation(async () => {
      registry.terminating = true;
    });

    await processor.process({ name: 'start-recording', data: { cameraId: 7 } });

    expect(delay.wait).toHaveBeenCalledWith(30_000);
    expect(queues.enqueue).not.toHaveBeenCalled();
  });
});
