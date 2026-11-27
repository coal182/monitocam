import { Test } from '@nestjs/testing';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppConfig } from '../src/config/app-config';
import { APP_CONFIG } from '../src/config/config.tokens';
import { Recording } from '../src/database/domain/recording';
import { RECORDING_REPOSITORY, RecordingRepository } from '../src/database/repository.tokens';
import { CleanupService } from '../src/recordings/cleanup.service';

function recording(id: number, path: string): Recording {
  return {
    id,
    camera: 4,
    camera_name: 'Front Door',
    filename: `TestCamera_${id}.mp4`,
    path,
    status: 'completed',
    error_message: '',
    start_time: null,
    end_time: null,
    duration: 1800,
    size: 1024,
    has_gif: true,
    created_at: '2026-01-01T10:00:00.000Z',
    timestamp: null,
  };
}

function fakeRepository(matches: Recording[]) {
  const transaction = {
    findOlderThan: jest.fn().mockImplementation(async (cutoff: Date) =>
      matches.filter((item) => new Date(item.created_at).getTime() < cutoff.getTime()),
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
  return { repository, transaction };
}

async function serviceWith(repository: Record<string, jest.Mock>): Promise<CleanupService> {
  const config = { timeZone: 'Europe/Madrid' } as AppConfig;
  const moduleRef = await Test.createTestingModule({
    providers: [
      CleanupService,
      { provide: RECORDING_REPOSITORY, useValue: repository },
      { provide: APP_CONFIG, useValue: config },
    ],
  }).compile();
  return moduleRef.get(CleanupService);
}

describe('CleanupService', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('reports the repository count and uses a cutoff in the configured time zone', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-03-29T01:00:00.000Z'));
    const { repository, transaction } = fakeRepository([
      recording(1, '/tmp/old-1.mp4'),
      recording(2, '/tmp/old-2.mp4'),
      recording(3, '/tmp/recent.mp4'),
    ]);
    transaction.findOlderThan.mockResolvedValue([recording(1, '/tmp/old-1.mp4'), recording(2, '/tmp/old-2.mp4')]);
    const service = await serviceWith(repository);

    const result = await service.cleanup(1);

    expect(result).toEqual({ deleted: 2, days: 1 });
    expect(transaction.findOlderThan).toHaveBeenCalledWith(new Date('2026-03-28T01:00:00.000Z'));
    expect(transaction.deleteMany).toHaveBeenCalledWith([1, 2]);
  });

  it('leaves metadata untouched when file removal aborts the transaction', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'monitocam-cleanup-failure-'));
    try {
      const { repository, transaction } = fakeRepository([recording(1, directory)]);
      const service = await serviceWith(repository);

      await expect(service.cleanup(0)).rejects.toThrow();
      expect(transaction.deleteMany).not.toHaveBeenCalled();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('does not commit document deletion when the transaction work fails', async () => {
    const { repository, transaction } = fakeRepository([recording(1, '/tmp/old-1.mp4')]);
    transaction.deleteMany.mockRejectedValue(new Error('transaction aborted'));
    const service = await serviceWith(repository);

    await expect(service.cleanup(0)).rejects.toThrow('transaction aborted');
    expect(repository.withTransaction).toHaveBeenCalledTimes(1);
    expect(transaction.findOlderThan).toHaveBeenCalledTimes(1);
    expect(transaction.deleteMany).toHaveBeenCalledTimes(1);
  });
});
