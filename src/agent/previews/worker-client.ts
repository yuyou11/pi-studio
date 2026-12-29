// Host-side client for the forked preview worker: lazy spawn, serial queue, timeout kills
// and restarts the child, and aborted requests send a cancel message.
import { fork, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PREVIEW_RESPONSE_MAX_BYTES } from '@shared/preview';
import {
  PREVIEW_WORKER_CANCEL_GRACE_MS,
  PREVIEW_WORKER_HEAP_MB,
  PREVIEW_WORKER_IDLE_MS,
  PREVIEW_WORKER_TIMEOUT_MS,
} from './constants';
import { estimateMessageBytes } from './message-size';
import { createPreviewOperations, type PreviewWorkerMethod } from './operations';

export type { PreviewWorkerMethod };

export interface PreviewWorkerRequestMessage {
  type: 'request';
  id: number;
  method: PreviewWorkerMethod;
  args: unknown[];
}
export interface PreviewWorkerCancelMessage {
  type: 'cancel';
  id: number;
}
export type PreviewWorkerReplyMessage =
  | { type: 'result'; id: number; ok: true; value: unknown }
  | { type: 'result'; id: number; ok: false; error: string; code?: string };

export interface PreviewWorkerRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface PreviewWorker {
  request<T>(method: PreviewWorkerMethod, args: unknown[], options?: PreviewWorkerRequestOptions): Promise<T>;
  dispose(): void;
}

interface Pending {
  id: number;
  method: PreviewWorkerMethod;
  args: unknown[];
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  settled: boolean;
  timeoutMs: number;
  timer: ReturnType<typeof setTimeout> | null;
  signal?: AbortSignal;
  onAbort?: () => void;
}

export interface ForkPreviewWorkerOptions {
  workerPath?: string;
  timeoutMs?: number;
  cancelGraceMs?: number;
  idleMs?: number;
  heapMb?: number;
  maxMessageBytes?: number;
}

export class ForkPreviewWorker implements PreviewWorker {
  private readonly workerPath: string;
  private readonly timeoutMs: number;
  private readonly cancelGraceMs: number;
  private readonly idleMs: number;
  private readonly heapMb: number;
  private readonly maxMessageBytes: number;
  private child: ChildProcess | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private seq = 0;
  private active: Pending | null = null;
  private readonly queue: Pending[] = [];
  private lastStderr = '';

  constructor(options: ForkPreviewWorkerOptions = {}) {
    this.workerPath = options.workerPath ?? fileURLToPath(new URL('./preview-worker.mjs', import.meta.url));
    this.timeoutMs = options.timeoutMs ?? PREVIEW_WORKER_TIMEOUT_MS;
    this.cancelGraceMs = options.cancelGraceMs ?? PREVIEW_WORKER_CANCEL_GRACE_MS;
    this.idleMs = options.idleMs ?? PREVIEW_WORKER_IDLE_MS;
    this.heapMb = options.heapMb ?? PREVIEW_WORKER_HEAP_MB;
    this.maxMessageBytes = options.maxMessageBytes ?? PREVIEW_RESPONSE_MAX_BYTES;
  }

  request<T>(method: PreviewWorkerMethod, args: unknown[], options: PreviewWorkerRequestOptions = {}): Promise<T> {
    if (options.signal?.aborted) return Promise.reject(new Error('preview/cancelled'));
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      const item: Pending = {
        id,
        method,
        args,
        resolve: resolve as (value: unknown) => void,
        reject,
        settled: false,
        timeoutMs: options.timeoutMs ?? this.timeoutMs,
        timer: null,
        signal: options.signal,
      };
      if (options.signal) {
        const onAbort = () => this.abort(item);
        options.signal.addEventListener('abort', onAbort, { once: true });
        item.onAbort = () => options.signal?.removeEventListener('abort', onAbort);
      }
      this.queue.push(item);
      this.pump();
    });
  }

  dispose(): void {
    this.clearIdle();
    const child = this.child;
    this.child = null;
    try {
      child?.kill();
    } catch {
      /* already gone */
    }
    this.failAll(new Error('preview/worker-disposed'));
  }

  private pump(): void {
    if (this.active) return;
    const next = this.queue.shift();
    if (!next) {
      this.armIdle();
      return;
    }
    if (next.settled) {
      this.pump();
      return;
    }
    this.clearIdle();
    let child: ChildProcess;
    try {
      child = this.ensureChild();
    } catch (err) {
      this.settleReject(next, err instanceof Error ? err : new Error(String(err)));
      this.pump();
      return;
    }
    this.active = next;
    next.timer = setTimeout(() => {
      if (this.active !== next) return;
      this.killWorker(new Error('preview/worker-timeout'));
    }, next.timeoutMs);
    next.timer.unref?.();
    try {
      child.send({ type: 'request', id: next.id, method: next.method, args: next.args });
    } catch (err) {
      this.killWorker(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private ensureChild(): ChildProcess {
    if (this.child?.connected) return this.child;
    this.child?.kill();
    this.child = null;
    if (!existsSync(this.workerPath)) throw new Error(`Preview worker not found at ${this.workerPath}`);
    const child = fork(this.workerPath, [], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      execArgv: [`--max-old-space-size=${this.heapMb}`],
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    this.child = child;
    this.lastStderr = '';
    child.stdout?.resume();
    child.stderr?.on('data', (chunk: Buffer) => {
      this.lastStderr = (this.lastStderr + chunk.toString()).slice(-2000);
    });
    child.on('message', (message: PreviewWorkerReplyMessage) => {
      if (this.child === child) this.receive(message);
    });
    child.on('error', (err) => {
      if (this.child !== child) return;
      this.child = null;
      this.failAll(err);
    });
    child.on('exit', (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      const detail = this.lastStderr.trim() ? `: ${this.lastStderr.trim()}` : '';
      this.failAll(new Error(`Preview worker exited (${signal ?? `code ${code ?? 'unknown'}`})${detail}`));
    });
    return child;
  }

  private receive(message: PreviewWorkerReplyMessage): void {
    if (!message || message.type !== 'result' || typeof message.id !== 'number') return;
    const active = this.active;
    if (!active || active.id !== message.id) return;
    this.active = null;
    this.clearPending(active);
    if (!active.settled) {
      active.settled = true;
      if (message.ok) {
        if (estimateMessageBytes(message.value, this.maxMessageBytes) > this.maxMessageBytes) {
          const err = new Error('Preview result exceeds the IPC size cap') as Error & { code?: string };
          err.code = 'corrupt';
          active.reject(err);
        } else active.resolve(message.value);
      } else {
        const err = new Error(message.error);
        if (message.code) (err as Error & { code?: string }).code = message.code;
        active.reject(err);
      }
    }
    this.pump();
  }

  private abort(item: Pending): void {
    if (item.settled) return;
    item.settled = true;
    if (item.onAbort) item.onAbort();
    item.onAbort = undefined;
    if (item.timer) clearTimeout(item.timer);
    item.timer = null;
    item.reject(new Error('preview/cancelled'));
    if (this.active === item) {
      try {
        this.child?.send({ type: 'cancel', id: item.id });
      } catch {
        /* the child is gone and will fail the request itself */
      }
      item.timer = setTimeout(() => {
        if (this.active !== item) return;
        this.killWorker(new Error('preview/cancelled'));
      }, this.cancelGraceMs);
      item.timer.unref?.();
      return;
    }
    const index = this.queue.indexOf(item);
    if (index >= 0) this.queue.splice(index, 1);
  }

  private killWorker(err: Error): void {
    const child = this.child;
    this.child = null;
    try {
      child?.kill();
    } catch {
      /* already gone */
    }
    this.failAll(err);
  }

  private failAll(err: Error): void {
    const active = this.active;
    this.active = null;
    if (active) {
      this.clearPending(active);
      this.settleReject(active, err);
    }
    for (const item of this.queue.splice(0)) {
      this.clearPending(item);
      this.settleReject(item, err);
    }
  }

  private settleReject(item: Pending, err: Error): void {
    if (item.onAbort) item.onAbort();
    item.onAbort = undefined;
    if (item.timer) clearTimeout(item.timer);
    item.timer = null;
    if (item.settled) return;
    item.settled = true;
    item.reject(err);
  }

  private clearPending(item: Pending) {
    if (item.onAbort) item.onAbort();
    item.onAbort = undefined;
    if (item.timer) clearTimeout(item.timer);
    item.timer = null;
  }

  private armIdle(): void {
    if (this.idleTimer || !this.child || this.active || this.queue.length) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.active || this.queue.length) return;
      const child = this.child;
      this.child = null;
      try {
        child?.kill();
      } catch {
        /* already gone */
      }
    }, this.idleMs);
    this.idleTimer.unref?.();
  }

  private clearIdle(): void {
    if (!this.idleTimer) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }
}

/** In-process runner used outside Electron (tests and plain Node). */
export class DirectPreviewWorker implements PreviewWorker {
  private readonly operations = createPreviewOperations();

  async request<T>(
    method: PreviewWorkerMethod,
    args: unknown[],
    options: PreviewWorkerRequestOptions = {},
  ): Promise<T> {
    if (options.signal?.aborted) throw new Error('preview/cancelled');
    return (await this.operations.handle(method, args)) as T;
  }

  dispose(): void {
    void this.operations.dispose();
  }
}

export function createPreviewWorker(options?: ForkPreviewWorkerOptions): PreviewWorker {
  return process.versions.electron ? new ForkPreviewWorker(options) : new DirectPreviewWorker();
}
