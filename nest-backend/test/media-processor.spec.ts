import { Test } from '@nestjs/testing';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppConfig, APP_CONFIG } from '../src/config/config.tokens';
import { Recording } from '../src/database/domain/recording';
import { RECORDING_REPOSITORY, RecordingRepository } from '../src/database/repository.tokens';
import { GENERATE_GIF_JOB } from '../src/state/job-names';
import { GifService } from '../src/workers/gif.service';
import { MediaWorkerModule } from '../src/workers/media-worker.module';
import { MediaProcessor } from '../src/workers/media.processor';
import { GIF_SERVICE, MEDIA_JOB_HANDLER } from '../src/workers/worker.tokens';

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

function recording(id: number, dir: string, duration: number | null = 1800): Recording {
  return {
    id,
    camera: 3,
    camera_name: 'Front Door',
    filename: `TestCamera_${id}.mp4`,
    path: join(dir, `TestCamera_${id}.mp4`),
    status: 'completed',
    error_message: '',
    start_time: '2026-06-10T10:00:00.000Z',
    end_time: '2026-06-10T10:30:00.000Z',
    duration,
    size: 1024,
    has_gif: false,
    created_at: '2026-11-27T20:00:00.000Z',
    timestamp: '2026-06-10T10:00:00.000Z',
  };
}

function repositoryWith(item: Recording | null): Record<keyof RecordingRepository, jest.Mock> {
  return {
    findAll: jest.fn().mockResolvedValue([]),
    findFailedByCamera: jest.fn().mockResolvedValue([]),
    findById: jest.fn().mockResolvedValue(item),
    create: jest.fn(),
    save: jest.fn().mockResolvedValue(undefined),
    delete: jest.fn(),
    deleteByCamera: jest.fn(),
    withTransaction: jest.fn(),
  };
}

describe('MediaProcessor', () => {
  let dir: string;
  let item: Recording;
  let repository: Record<keyof RecordingRepository, jest.Mock>;
  let gif: { generate: jest.Mock };
  let processor: MediaProcessor;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'monitocam-media-'));
    mkdirSync(join(dir, 'camera_3'), { recursive: true });
    item = recording(7, join(dir, 'camera_3'));
    writeFileSync(item.path, Buffer.alloc(8, 1));
    repository = repositoryWith(item);
    gif = { generate: jest.fn() };
    const moduleRef = await Test.createTestingModule({
      providers: [
        MediaProcessor,
        { provide: APP_CONFIG, useValue: config(dir) },
        { provide: RECORDING_REPOSITORY, useValue: repository },
        { provide: GIF_SERVICE, useValue: gif },
      ],
    }).compile();
    processor = moduleRef.get(MediaProcessor);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('generates with the stored duration and configured flags, then flips has_gif', async () => {
    gif.generate.mockResolvedValue(join(dir, 'camera_3', 'TestCamera_7.gif'));

    await expect(
      processor.process({ name: GENERATE_GIF_JOB, data: { recordingId: 7 } }),
    ).resolves.toBe(true);

    expect(gif.generate).toHaveBeenCalledWith(item.path, undefined, 1800, 30, 24);
    expect(repository.save).toHaveBeenCalledWith({ ...item, has_gif: true });
    expect(gif.generate.mock.invocationCallOrder[0]).toBeLessThan(repository.save.mock.invocationCallOrder[0]);
  });

  it('falls back to the fragment duration when the recording has no duration', async () => {
    const noDuration = { ...item, duration: null };
    repository.findById.mockResolvedValue(noDuration);
    gif.generate.mockResolvedValue(join(dir, 'camera_3', 'TestCamera_7.gif'));

    await processor.process({ name: GENERATE_GIF_JOB, data: { recordingId: 7 } });

    expect(gif.generate).toHaveBeenCalledWith(noDuration.path, undefined, 1800, 30, 24);
  });

  it('leaves has_gif untouched when generation fails', async () => {
    gif.generate.mockResolvedValue(null);

    await expect(
      processor.process({ name: GENERATE_GIF_JOB, data: { recordingId: 7 } }),
    ).resolves.toBe(false);

    expect(repository.save).not.toHaveBeenCalled();
  });

  it('does not regenerate or save when the GIF file is already present', async () => {
    writeFileSync(join(dir, 'camera_3', 'TestCamera_7.gif'), Buffer.from('GIF89a'));

    await expect(
      processor.process({ name: GENERATE_GIF_JOB, data: { recordingId: 7 } }),
    ).resolves.toBe(true);

    expect(gif.generate).not.toHaveBeenCalled();
    expect(repository.save).not.toHaveBeenCalled();
  });

  it('ignores unknown jobs and recordings that no longer exist', async () => {
    await expect(processor.process({ name: 'other-job', data: { recordingId: 7 } })).resolves.toBe(false);

    repository.findById.mockResolvedValue(null);
    await expect(
      processor.process({ name: GENERATE_GIF_JOB, data: { recordingId: 7 } }),
    ).resolves.toBe(false);
    expect(gif.generate).not.toHaveBeenCalled();
  });
});

describe('Media worker wiring', () => {
  it('registers the real GIF handler on MEDIA_JOB_HANDLER', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'monitocam-media-worker-'));
    const item = recording(9, dir);
    writeFileSync(item.path, Buffer.alloc(8, 1));
    const repository = repositoryWith(item);
    const gif: GifService = { generate: jest.fn().mockResolvedValue(join(dir, 'TestCamera_9.gif')) };
    try {
      const moduleRef = await Test.createTestingModule({ imports: [MediaWorkerModule] })
        .overrideProvider(APP_CONFIG)
        .useValue(config(dir))
        .overrideProvider(RECORDING_REPOSITORY)
        .useValue(repository)
        .overrideProvider(GIF_SERVICE)
        .useValue(gif)
        .compile();
      const handler = moduleRef.get<(job: { name: string; data: unknown }) => Promise<unknown>>(
        MEDIA_JOB_HANDLER,
      );

      await expect(handler({ name: GENERATE_GIF_JOB, data: { recordingId: 9 } })).resolves.toBe(true);
      expect(repository.save).toHaveBeenCalledWith({ ...item, has_gif: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
