import { Module } from '@nestjs/common';
import { BullMQJobQueues } from './bullmq-job-queues';
import { RedisRecordingStatusStore } from './redis-recording-status.store';
import { JOB_QUEUES, RECORDING_STATUS_STORE } from './state.tokens';

@Module({
  providers: [
    { provide: RECORDING_STATUS_STORE, useClass: RedisRecordingStatusStore },
    { provide: JOB_QUEUES, useClass: BullMQJobQueues },
  ],
  exports: [RECORDING_STATUS_STORE, JOB_QUEUES],
})
export class StateModule {}
