import type { ManagedProcess } from './process-spawner';

export const PROCESS_SPAWNER = Symbol('PROCESS_SPAWNER');
export const PROCESS_REGISTRY = Symbol('PROCESS_REGISTRY');
export const DELAY_PROVIDER = Symbol('DELAY_PROVIDER');
export const CLOCK = Symbol('CLOCK');
export const GIF_SERVICE = Symbol('GIF_SERVICE');
export const SNAPSHOT_DAEMON = Symbol('SNAPSHOT_DAEMON');
export const WORKER_RUNTIME = Symbol('WORKER_RUNTIME');
/** Ticket #15 replaces this placeholder with the real media/GIF handler. */
export const MEDIA_JOB_HANDLER = Symbol('MEDIA_JOB_HANDLER');

export interface ProcessRegistry {
  /** Set once shutdown starts so in-flight jobs do not chain new work. */
  readonly terminating: boolean;
  /** Register by role and camera id, e.g. `recording:7` or `snapshot:7`. */
  register(key: string, process: ManagedProcess): void;
  unregister(key: string): void;
  get(key: string): ManagedProcess | undefined;
  terminateAll(): Promise<void>;
}

/** Snapshot lifecycle seam injected into the recording processor. */
export interface SnapshotDaemonLike {
  start(cameraId: number, rtspUrl: string): Promise<boolean>;
  stop(cameraId: number): Promise<boolean>;
}

export interface DelayProvider {
  wait(milliseconds: number): Promise<void>;
}

export interface Clock {
  now(): Date;
}

export class SystemClock implements Clock {
  now(): Date {
    return new Date();
  }
}

export class TimerDelay implements DelayProvider {
  wait(milliseconds: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
  }
}
