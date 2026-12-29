import { describe, expect, it } from 'vitest';
import { SubagentPool } from '../src/agent/subagent-pool';
import {
  SUBAGENT_CONCURRENCY_DEFAULT,
  SUBAGENT_CONCURRENCY_MAX,
  SUBAGENT_CONCURRENCY_MIN,
} from '../src/shared/protocol';
import { normalizeSettings } from '../src/shared/settings';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('SubagentPool', () => {
  it('runs at most the current limit and hands released slots out in FIFO order', async () => {
    const pool = new SubagentPool(() => 1);
    const releaseFirst = await pool.acquire();
    let secondDone = false;
    let thirdDone = false;
    const second = pool.acquire().then((release) => {
      secondDone = true;
      return release;
    });
    const third = pool.acquire().then((release) => {
      thirdDone = true;
      return release;
    });
    await tick();
    expect(secondDone).toBe(false);
    expect(thirdDone).toBe(false);
    expect(pool.running).toBe(1);

    releaseFirst();
    const releaseSecond = await second;
    await tick();
    expect(secondDone).toBe(true);
    expect(thirdDone).toBe(false);
    expect(pool.running).toBe(1);

    releaseSecond();
    const releaseThird = await third;
    expect(thirdDone).toBe(true);
    releaseThird();
    expect(pool.running).toBe(0);
  });

  it('wakes waiters when the setting is raised', async () => {
    let limit = 1;
    const pool = new SubagentPool(() => limit);
    const releaseFirst = await pool.acquire();
    let secondDone = false;
    const second = pool.acquire().then((release) => {
      secondDone = true;
      return release;
    });
    await tick();
    expect(secondDone).toBe(false);

    limit = 2;
    pool.refresh();
    const releaseSecond = await second;
    expect(secondDone).toBe(true);
    expect(pool.running).toBe(2);

    releaseFirst();
    releaseSecond();
  });

  it('rejects a waiter that is stopped before its slot is free', async () => {
    const pool = new SubagentPool(() => 1);
    const releaseFirst = await pool.acquire();
    const ownStop = new AbortController();
    let waited = false;
    const waiting = pool.acquire(ownStop.signal, () => {
      waited = true;
    });
    ownStop.abort();
    await expect(waiting).rejects.toThrow('Subagent aborted');
    expect(waited).toBe(true);

    const next = pool.acquire();
    releaseFirst();
    const releaseNext = await next;
    releaseNext();
  });
});

describe('subagent concurrency setting', () => {
  it('defaults and clamps to the supported range', () => {
    expect(normalizeSettings({}).subagentConcurrency).toBe(SUBAGENT_CONCURRENCY_DEFAULT);
    expect(normalizeSettings({ subagentConcurrency: 0 }).subagentConcurrency).toBe(SUBAGENT_CONCURRENCY_MIN);
    expect(normalizeSettings({ subagentConcurrency: 999 }).subagentConcurrency).toBe(SUBAGENT_CONCURRENCY_MAX);
    expect(normalizeSettings({ subagentConcurrency: 7 }).subagentConcurrency).toBe(7);
  });
});
