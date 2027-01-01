// What a handoff card stands in for: the messages an idle rebuild dropped from the model's context.
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { HANDOFF_CUSTOM_TYPE } from '../src/shared/idle-reset';
import { dropContextAbove, omittedMessages } from '../src/agent/hub';
import { displayProjection } from '../src/agent/session-compaction';
import { declaredCacheMinutes, warmedCacheMinutes } from '../src/agent/handoff';

const user = (text: string) => ({ role: 'user' as const, content: text, timestamp: Date.now() });

/** What a rebuild does: hand the model a card, then drop everything above it. */
function rebuild(manager: SessionManager) {
  const card = manager.appendCustomMessageEntry(HANDOFF_CUSTOM_TYPE, 'handoff card', true, { sessionId: 's' });
  dropContextAbove(manager);
  return card;
}

const texts = (messages: { content?: unknown }[]) => messages.map((m) => String(m.content));

describe('omittedMessages', () => {
  it('returns nothing before the first rebuild', () => {
    const manager = SessionManager.inMemory(process.cwd());
    manager.appendMessage(user('hello'));
    assert.deepEqual(omittedMessages(manager), []);
  });

  it('returns the messages the card replaced, in order', () => {
    const manager = SessionManager.inMemory(process.cwd());
    manager.appendMessage(user('first'));
    manager.appendMessage(user('second'));
    rebuild(manager);
    assert.deepEqual(texts(omittedMessages(manager)), ['first', 'second']);
  });

  it('leaves nothing above the card in the model context', () => {
    const manager = SessionManager.inMemory(process.cwd());
    manager.appendMessage(user('first'));
    rebuild(manager);
    // Entries stay as empty shells; what the model reads is the projection's messages.
    assert.deepEqual(
      manager.buildSessionProjection().messages.filter((m) => m.role === 'user'),
      [],
    );
    assert.equal(manager.buildSessionProjection().messages.length, 1);
  });

  it('keeps system messages and drops the other model-visible entries above the card', () => {
    const manager = SessionManager.inMemory(process.cwd());
    manager.appendMessage({
      role: 'system',
      content: '',
      sections: { preamble: 'base' },
      timestamp: 0,
    } as never);
    manager.appendMessage(user('first'));
    manager.appendCustomMessageEntry('pi-desktop-plan-mode', 'plan marker', false);
    rebuild(manager);
    const messages = manager.buildSessionProjection().messages;
    assert.deepEqual(
      messages.map((message) => message.role),
      ['system', 'custom'],
    );
    assert.deepEqual((messages[0] as { sections?: unknown }).sections, { preamble: 'base' });
    assert.deepEqual(texts(omittedMessages(manager)), ['first', 'plan marker']);
  });

  it('scopes each card to its own segment after a second rebuild', () => {
    const manager = SessionManager.inMemory(process.cwd());
    manager.appendMessage(user('first'));
    rebuild(manager);
    manager.appendMessage(user('second'));
    rebuild(manager);
    // Only the newest card's segment comes back: 'first' already belongs to the older card, which
    // itself is part of that segment.
    assert.deepEqual(texts(omittedMessages(manager)), ['handoff card', 'second']);
  });

  it('shows the older card itself as part of the history it folded away', () => {
    const manager = SessionManager.inMemory(process.cwd());
    manager.appendMessage(user('first'));
    rebuild(manager);
    manager.appendMessage(user('second'));
    rebuild(manager);
    const shown = omittedMessages(manager);
    assert.equal(shown.filter((m) => (m as { role?: string }).role === 'custom').length, 1);
  });
});

describe('declaredCacheMinutes', () => {
  it('uses the lifetime the model catalog declares', () => {
    assert.equal(
      declaredCacheMinutes({
        provider: 'anthropic',
        id: 'claude-sonnet-5',
        promptCache: { short: 300, long: 3600 },
      }),
      5,
    );
  });

  it('falls back to the measured lifetime for DeepSeek routes that declare none', () => {
    assert.equal(
      declaredCacheMinutes({ provider: 'deepseek', id: 'deepseek-flash', baseUrl: 'https://api.deepseek.com' }),
      24 * 60,
    );
    assert.equal(
      declaredCacheMinutes({
        provider: 'alibaba-token-cn',
        id: 'deepseek-v4.1-flash-1214',
        baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
      }),
      24 * 60,
    );
  });

  it('leaves other providers and models to the global setting', () => {
    assert.equal(declaredCacheMinutes({ provider: 'opencode-go', id: 'deepseek-v4.1-flash' }), undefined);
    assert.equal(
      declaredCacheMinutes({
        provider: 'alibaba-token-cn',
        id: 'qwen3.7-max',
        baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
      }),
      undefined,
    );
  });
});

describe('warmedCacheMinutes', () => {
  // Opus prices: a 10k prompt is too small for the warmer to pay for itself, 300k is large enough.
  const model = {
    provider: 'anthropic',
    id: 'claude-opus-4',
    api: 'anthropic-messages',
    cost: { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
    promptCache: { short: 300, long: 3600 },
  } as Parameters<typeof warmedCacheMinutes>[0];

  it('extends the cache lifetime while pi keeps warming the entry in idle mode', () => {
    assert.equal(warmedCacheMinutes(model, 300_000, { mode: 'idle' }), 30);
  });

  it('does not extend when warming is off, uneconomic, or the request cannot be replayed', () => {
    assert.equal(warmedCacheMinutes(model, 300_000, { mode: 'off' }), undefined);
    assert.equal(warmedCacheMinutes(model, 300_000, { mode: 'streaming' }), undefined);
    assert.equal(warmedCacheMinutes(model, 10_000, { mode: 'idle' }), undefined);
    assert.equal(warmedCacheMinutes(model, 300_000, { mode: 'idle', reasoning: true }), undefined);
  });

  it('does not extend a route that declares no prompt cache lifetime', () => {
    const deepseek = {
      provider: 'deepseek',
      id: 'deepseek-flash',
      api: 'openai-completions',
      cost: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 },
    } as Parameters<typeof warmedCacheMinutes>[0];
    assert.equal(warmedCacheMinutes(deepseek, 300_000, { mode: 'idle' }), undefined);
  });
});

describe('displayProjection', () => {
  it('keeps messages an idle rebuild dropped from the model context visible', () => {
    const manager = SessionManager.inMemory(process.cwd());
    manager.appendMessage(user('first'));
    manager.appendMessage(user('second'));
    rebuild(manager);
    assert.deepEqual(
      manager.buildSessionProjection().messages.map((message) => message.role),
      ['custom'],
    );
    const { projection, omitted } = displayProjection(manager);
    assert.equal(omitted.size, 2);
    assert.deepEqual(
      projection.messages.map((message) => message.role),
      ['user', 'user', 'custom'],
    );
  });

  it('keeps every earlier card and message across multiple rebuilds, while the model sees only the newest card', () => {
    const manager = SessionManager.inMemory(process.cwd());
    manager.appendMessage(user('first'));
    rebuild(manager);
    manager.appendMessage(user('second'));
    rebuild(manager);
    assert.deepEqual(
      manager.buildSessionProjection().messages.map((message) => message.role),
      ['custom'],
    );
    const { projection } = displayProjection(manager);
    assert.deepEqual(
      projection.messages.map((message) => message.role),
      ['user', 'custom', 'user', 'custom'],
    );
  });
});
