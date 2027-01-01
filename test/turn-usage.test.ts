import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setActiveLocale } from '../src/shared/i18n/runtime';
import type { AgentMessage, SessionMeta } from '../src/shared/protocol';
import { applyPiEvent, emptySession, replay, settle } from '../src/renderer/src/store/transcript';
import { fmtTokCompact } from '../src/renderer/src/lib/format';

const meta = { id: 's1', title: 'Main', kind: 'code', projectPath: '/p', cwd: '/p' } as SessionMeta;

describe('turn usage stats', () => {
  beforeEach(() => {
    setActiveLocale('en');
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });

  afterEach(() => vi.useRealTimers());

  it('sums provider usage across every assistant call of a live turn', () => {
    const s = emptySession(meta);
    applyPiEvent(s, { type: 'agent_start' }, 'normal');
    applyPiEvent(
      s,
      {
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [],
          provider: 'alibaba-token-cn',
          model: 'deepseek-v4.1-flash-1214',
          usage: { input: 100, output: 20, cacheRead: 900, cacheWrite: 0 },
        },
      },
      'normal',
    );
    applyPiEvent(
      s,
      {
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [],
          provider: 'alibaba-token-cn',
          model: 'deepseek-v4.1-flash-1214',
          usage: { input: 200, output: 30, cacheRead: 1700, cacheWrite: 50 },
        },
      },
      'normal',
    );
    settle(s, false, 'normal');
    const foot = s.items.at(-1);
    expect(foot).toMatchObject({
      kind: 'foot',
      turnUsage: {
        input: 300,
        output: 50,
        cacheRead: 2600,
        cacheWrite: 50,
        models: ['alibaba-token-cn/deepseek-v4.1-flash-1214'],
      },
    });
    expect(s.turnUsage).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, models: [] });
  });

  it('rebuilds per-turn usage from history and keeps turns separate', () => {
    const messages: AgentMessage[] = [
      { role: 'user', content: 'one', timestamp: 1 },
      {
        role: 'assistant',
        content: [],
        provider: 'p',
        model: 'm1',
        timestamp: 2,
        usage: { input: 10, output: 5, cacheRead: 90, cacheWrite: 0 },
      },
      { role: 'user', content: 'two', timestamp: 3 },
      {
        role: 'assistant',
        content: [],
        provider: 'p',
        model: 'm2',
        timestamp: 4,
        usage: { input: 20, output: 7, cacheRead: 80, cacheWrite: 0 },
      },
    ];
    const s = emptySession(meta);
    replay(s, messages, 'normal');
    const feet = s.items.filter((item) => item.kind === 'foot');
    expect(feet).toHaveLength(2);
    expect(feet[0]).toMatchObject({
      turnUsage: { input: 10, output: 5, cacheRead: 90, cacheWrite: 0, models: ['p/m1'] },
    });
    expect(feet[1]).toMatchObject({
      turnUsage: { input: 20, output: 7, cacheRead: 80, cacheWrite: 0, models: ['p/m2'] },
    });
  });

  it('formats large token totals compactly', () => {
    expect(fmtTokCompact(999)).toBe('999');
    expect(fmtTokCompact(1_250)).toBe('1.3k');
    expect(fmtTokCompact(30_419_678)).toBe('30.4M');
    expect(fmtTokCompact(3_400_000_000)).toBe('3.4B');
  });
});
