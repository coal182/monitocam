import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Test } from '@nestjs/testing';
import { AppConfig, APP_CONFIG } from '../src/config/config.tokens';
import { siblingGifPath } from '../src/recordings/recording-files';
import { NodeGifService } from '../src/workers/gif.service';
import { ManagedProcess } from '../src/workers/process-spawner';
import { PROCESS_SPAWNER } from '../src/workers/worker.tokens';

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

function fakeProcess(exitCode: number | null, stderr = ''): ManagedProcess {
  return {
    pid: 99,
    wait: jest.fn().mockResolvedValue(exitCode),
    stderrText: jest.fn(() => stderr),
    terminate: jest.fn().mockResolvedValue(undefined),
  };
}

async function serviceWith(process: ManagedProcess) {
  const spawner = { spawn: jest.fn().mockReturnValue(process) };
  const moduleRef = await Test.createTestingModule({
    providers: [
      NodeGifService,
      { provide: APP_CONFIG, useValue: config() },
      { provide: PROCESS_SPAWNER, useValue: spawner },
    ],
  }).compile();
  return { service: moduleRef.get(NodeGifService), spawner, process };
}

describe('NodeGifService', () => {
  let tempDir: string;
  let videoPath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'monitocam-gif-'));
    videoPath = join(tempDir, 'camera_7', 'FrontDoor_2026-11-27_20-37.mp4');
    mkdirSync(dirname(videoPath), { recursive: true });
    writeFileSync(videoPath, Buffer.alloc(8, 1));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('generates a GIF beside the video with the palette filter, speed and timeout', async () => {
    const process = fakeProcess(0);
    const { service, spawner } = await serviceWith(process);
    const output = siblingGifPath(videoPath);
    writeFileSync(output, Buffer.from('GIF89a'));

    await expect(service.generate(videoPath, undefined, 1800, 30, 24)).resolves.toBe(output);

    expect(spawner.spawn).toHaveBeenCalledWith(
      'ffmpeg',
      [
        '-i',
        videoPath,
        '-filter:v',
        'setpts=PTS/60,fps=24,scale=320:-1:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse',
        '-loop',
        '0',
        output,
      ],
      { captureStderr: true },
    );
    expect(process.wait).toHaveBeenCalledWith(480_000);
  });

  it('clamps short fragments to speed 1 and the 300-second timeout', async () => {
    const process = fakeProcess(0);
    const { service, spawner } = await serviceWith(process);
    const output = siblingGifPath(videoPath);
    writeFileSync(output, Buffer.from('GIF89a'));

    await service.generate(videoPath, undefined, 10, 30, 24);

    expect((spawner.spawn.mock.calls[0][1] as string[])[3]).toBe(
      'setpts=PTS/1,fps=24,scale=320:-1:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse',
    );
    expect(process.wait).toHaveBeenCalledWith(300_000);
  });

  it('does not spawn ffmpeg for a missing video or a non-positive duration', async () => {
    const { service, spawner } = await serviceWith(fakeProcess(0));

    await expect(service.generate(join(tempDir, 'missing.mp4'), undefined, 1800)).resolves.toBeNull();
    await expect(service.generate(videoPath, undefined, 0)).resolves.toBeNull();
    expect(spawner.spawn).not.toHaveBeenCalled();
  });

  it('returns null when ffmpeg fails or times out', async () => {
    const failed = await serviceWith(fakeProcess(1, 'encoder unavailable'));
    await expect(failed.service.generate(videoPath, undefined, 1800)).resolves.toBeNull();

    const timedOut = await serviceWith(fakeProcess(null));
    await expect(timedOut.service.generate(videoPath, undefined, 1800)).resolves.toBeNull();
  });
});
