import { ChildProcess, spawn } from 'node:child_process';
import { Injectable } from '@nestjs/common';

/** The last 2000 characters of stderr, matching the recorder's error capture. */
export const STDERR_CAPTURE_LIMIT = 2000;
const TERMINATE_GRACE_MS = 5000;

export interface SpawnOptions {
  /** Keep a bounded stderr buffer for failure messages. */
  captureStderr?: boolean;
  /** Start a separate process group so shutdown can terminate all children. */
  detached?: boolean;
}

/**
 * A child process observed at the process boundary. `wait` resolves with an
 * exit code, or null when the timeout expires; `stderrText` returns the tail
 * of captured stderr; `terminate` is idempotent and kills the whole group.
 */
export interface ManagedProcess {
  readonly pid?: number;
  wait(timeoutMs: number): Promise<number | null>;
  stderrText(limit?: number): string;
  terminate(): Promise<void>;
}

/** Fakeable seam for every ffmpeg invocation in the workers. */
export interface ProcessSpawner {
  spawn(command: string, args: readonly string[], options?: SpawnOptions): ManagedProcess;
}

class NodeManagedProcess implements ManagedProcess {
  readonly pid?: number;
  private stderr = '';
  private pendingWait?: Promise<number | null>;

  constructor(
    private readonly child: ChildProcess,
    private readonly detached: boolean,
  ) {
    this.pid = child.pid;
    child.stderr?.on('data', (chunk: Buffer | string) => {
      this.stderr = (this.stderr + chunk.toString()).slice(-STDERR_CAPTURE_LIMIT);
    });
  }

  wait(timeoutMs: number): Promise<number | null> {
    if (!this.pendingWait) {
      this.pendingWait = new Promise<number | null>((resolve) => {
        let settled = false;
        let timer: NodeJS.Timeout | undefined;
        const finish = (code: number | null): void => {
          if (settled) {
            return;
          }
          settled = true;
          if (timer) {
            clearTimeout(timer);
          }
          resolve(code);
        };
        timer = setTimeout(() => {
          // Do not leave a fragment process behind after the wait expires.
          void this.terminate();
          finish(null);
        }, timeoutMs);
        this.child.once('close', (code) => finish(code));
        this.child.once('error', () => finish(null));
        if (this.child.exitCode !== null) {
          finish(this.child.exitCode);
        }
      });
    }
    return this.pendingWait;
  }

  stderrText(limit = STDERR_CAPTURE_LIMIT): string {
    return this.stderr.slice(-limit);
  }

  async terminate(): Promise<void> {
    const pid = this.child.pid;
    if (pid === undefined) {
      this.child.kill('SIGTERM');
      return;
    }
    this.signal('SIGTERM');
    if (this.child.exitCode !== null) {
      return;
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.signal('SIGKILL');
        resolve();
      }, TERMINATE_GRACE_MS);
      this.child.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private signal(signal: NodeJS.Signals): void {
    const pid = this.child.pid;
    if (pid === undefined) {
      return;
    }
    try {
      process.kill(this.detached ? -pid : pid, signal);
    } catch {
      // The child may already have exited; a direct kill is the best fallback.
      this.child.kill(signal);
    }
  }
}

@Injectable()
export class NodeProcessSpawner implements ProcessSpawner {
  spawn(command: string, args: readonly string[], options: SpawnOptions = {}): ManagedProcess {
    const child = spawn(command, [...args], {
      detached: options.detached ?? false,
      stdio: ['ignore', 'ignore', options.captureStderr ? 'pipe' : 'ignore'],
    });
    return new NodeManagedProcess(child, options.detached ?? false);
  }
}
