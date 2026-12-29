import { SUBAGENT_CONCURRENCY_DEFAULT, SUBAGENT_CONCURRENCY_MAX, SUBAGENT_CONCURRENCY_MIN } from '@shared/protocol';

interface SubagentWaiter {
  resolve: (release: () => void) => void;
  cleanup: () => void;
}

/**
 * The app-wide cap on running subagents. An acquire beyond the cap waits in FIFO order, and the
 * returned release function hands the slot to the next waiter. The limit is read live, so a
 * settings change applies to the next acquire; `refresh` wakes waiters when it is raised.
 */
export class SubagentPool {
  private active = 0;
  private readonly waiters: SubagentWaiter[] = [];

  constructor(private readonly limit: () => number) {}

  get running() {
    return this.active;
  }

  acquire(signal?: AbortSignal, onWait?: () => void): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(new Error('Subagent aborted'));
    if (!this.waiters.length && this.active < this.effectiveLimit()) {
      this.active++;
      return Promise.resolve(this.releaseOnce());
    }
    onWait?.();
    return new Promise<() => void>((resolve, reject) => {
      const waiter: SubagentWaiter = {
        resolve: (release) => {
          remove();
          resolve(release);
        },
        cleanup: () => {},
      };
      const onAbort = () => {
        remove();
        reject(new Error('Subagent aborted'));
      };
      const remove = () => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        signal?.removeEventListener('abort', onAbort);
      };
      waiter.cleanup = remove;
      this.waiters.push(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** A settings change may raise the limit; hand out the newly free slots. */
  refresh() {
    this.pump();
  }

  private effectiveLimit() {
    const value = Math.round(Number(this.limit()));
    return Number.isFinite(value)
      ? Math.min(SUBAGENT_CONCURRENCY_MAX, Math.max(SUBAGENT_CONCURRENCY_MIN, value))
      : SUBAGENT_CONCURRENCY_DEFAULT;
  }

  private releaseOnce() {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
      this.pump();
    };
  }

  private pump() {
    while (this.waiters.length && this.active < this.effectiveLimit()) {
      const waiter = this.waiters.shift()!;
      waiter.cleanup();
      this.active++;
      waiter.resolve(this.releaseOnce());
    }
  }
}
