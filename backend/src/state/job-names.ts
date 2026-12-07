/** Every BullMQ job name, shared by producers, processors and schedulers. */
export const START_RECORDING_JOB = 'start-recording';
export const STOP_RECORDING_JOB = 'stop-recording';
export const GENERATE_GIF_JOB = 'generate-gif';
export const CLEANUP_JOB_NAME = 'cleanup';

export interface GenerateGifJobData {
  recordingId: number;
}
