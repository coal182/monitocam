import { Inject, Injectable, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import {
  CAMERA_REPOSITORY,
  CameraRepository,
} from '../database/repository.tokens';
import { RECORDING_STATUS_STORE, RecordingStatusStore } from '../state/state.tokens';
import { ManagedProcess } from './process-spawner';
import { PROCESS_REGISTRY, ProcessRegistry, WORKER_RUNTIME } from './worker.tokens';

export interface WorkerRuntimeLike {
  start(): Promise<void>;
  close(): Promise<void>;
}

/**
 * Recording workers boot with clean status keys. Only keys owned by this
 * stack are removed; the Django keys in Redis DB 0 are never touched.
 */
@Injectable()
export class WorkerStartup implements OnModuleInit {
  constructor(
    @Inject(CAMERA_REPOSITORY) private readonly cameras: CameraRepository,
    @Inject(RECORDING_STATUS_STORE) private readonly statuses: RecordingStatusStore,
  ) {}

  async onModuleInit(): Promise<void> {
    const cameras = await this.cameras.findAll();
    await this.statuses.clearAll(cameras.map((camera) => camera.id));
  }
}

/** Graceful shutdown: stop every ffmpeg/snapshot child before closing queues. */
@Injectable()
export class WorkerLifecycle implements OnModuleInit, OnApplicationShutdown {
  constructor(
    @Inject(WORKER_RUNTIME) private readonly runtime: WorkerRuntimeLike,
    @Inject(PROCESS_REGISTRY) private readonly registry: ProcessRegistry,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.runtime.start();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.registry.terminateAll();
    await this.runtime.close();
  }
}

/** Shared by every role so ticket #16 can register `snapshot:<id>` processes. */
export class InMemoryProcessRegistry implements ProcessRegistry {
  private readonly processes = new Map<string, ManagedProcess>();
  terminating = false;

  register(key: string, process: ManagedProcess): void {
    this.processes.set(key, process);
  }

  unregister(key: string): void {
    this.processes.delete(key);
  }

  get(key: string): ManagedProcess | undefined {
    return this.processes.get(key);
  }

  async terminateAll(): Promise<void> {
    this.terminating = true;
    await Promise.all(
      [...this.processes.values()].map((process) =>
        Promise.resolve(process.terminate()).catch(() => undefined),
      ),
    );
    this.processes.clear();
  }
}
