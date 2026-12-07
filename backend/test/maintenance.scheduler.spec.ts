import { INestApplicationContext } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  CLEANUP_DAYS,
  CLEANUP_INTERVAL_MS,
  CLEANUP_JOB_ID,
  CLEANUP_JOB_NAME,
  MaintenanceModule,
  MaintenanceProcessor,
} from '../src/maintenance/maintenance.module';
import { CleanupService } from '../src/recordings/cleanup.service';
import { JOB_QUEUES, JobQueues } from '../src/state/state.tokens';

async function schedulerWith(): Promise<{
  app: INestApplicationContext;
  queues: jest.Mocked<JobQueues>;
  cleanup: { cleanup: jest.Mock };
}> {
  const queues: jest.Mocked<JobQueues> = {
    enqueue: jest.fn().mockResolvedValue(undefined),
    enqueueAndWait: jest.fn().mockResolvedValue(true),
    registerRepeatable: jest.fn().mockResolvedValue(undefined),
    close: jest.fn().mockResolvedValue(undefined),
  };
  const cleanup = { cleanup: jest.fn().mockResolvedValue({ deleted: 3, days: 30 }) };
  const moduleRef = await Test.createTestingModule({ imports: [MaintenanceModule] })
    .overrideProvider(JOB_QUEUES)
    .useValue(queues)
    .overrideProvider(CleanupService)
    .useValue(cleanup)
    .compile();
  const app = await moduleRef.init();
  return { app, queues, cleanup };
}

describe('maintenance scheduler', () => {
  it('registers exactly one daily repeatable cleanup job with a 30-day argument', async () => {
    const { app, queues } = await schedulerWith();
    try {
      expect(CLEANUP_INTERVAL_MS).toBe(86_400_000);
      expect(CLEANUP_DAYS).toBe(30);
      expect(queues.registerRepeatable).toHaveBeenCalledTimes(1);
      expect(queues.registerRepeatable).toHaveBeenCalledWith(
        'maintenance',
        CLEANUP_JOB_NAME,
        { days: CLEANUP_DAYS },
        CLEANUP_INTERVAL_MS,
        CLEANUP_JOB_ID,
      );
    } finally {
      await app.close();
    }
  });

  it('delegates a processed maintenance job to the shared cleanup service', async () => {
    const { app, cleanup } = await schedulerWith();
    try {
      const processor = app.get(MaintenanceProcessor);
      const result = await processor.process({ data: { days: 12 } });

      expect(result).toBe(3);
      expect(cleanup.cleanup).toHaveBeenCalledWith(12);
    } finally {
      await app.close();
    }
  });
});
