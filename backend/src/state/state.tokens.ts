/** Storage seams for Redis-backed status and BullMQ-backed jobs. */
export interface RecordingStatusEvent {
  cameraId: number;
  isRecording: boolean;
}

export interface RecordingStatusStore {
  setRecording(cameraId: number, isRecording: boolean): Promise<void>;
  isRecording(cameraId: number): Promise<boolean>;
  getAllStatuses(cameraIds: number[]): Promise<RecordingStatusEvent[]>;
  subscribe(listener: (event: RecordingStatusEvent) => void): Promise<() => Promise<void>>;
  clearAll(cameraIds: number[]): Promise<void>;
  close(): Promise<void>;
}

export type JobQueueName = 'recordings' | 'media' | 'maintenance';

/** Duck-typed BullMQ job so tests need no BullMQ Job instance. */
export interface QueueJob {
  name: string;
  data: unknown;
}

export interface JobQueues {
  enqueue(queue: JobQueueName, jobName: string, data: unknown): Promise<void>;
  /**
   * Enqueue and wait for the job result, bounded by `timeoutMs`.
   * Returns false when the timeout expires so callers can report the
   * limitation instead of blocking indefinitely on an unavailable worker.
   */
  enqueueAndWait(
    queue: JobQueueName,
    jobName: string,
    data: unknown,
    timeoutMs: number,
  ): Promise<boolean>;
  /** Idempotent repeatable registration keyed by `jobId`, so startup is safe. */
  registerRepeatable(
    queue: JobQueueName,
    jobName: string,
    data: unknown,
    intervalMs: number,
    jobId: string,
  ): Promise<void>;
  close(): Promise<void>;
}

export const RECORDING_STATUS_STORE = Symbol('RECORDING_STATUS_STORE');
export const JOB_QUEUES = Symbol('JOB_QUEUES');
