// Remote renderer: file previews use the inline cap and never mint local stream URLs.
import { beforeEach, describe, expect, it } from 'vitest';
import type { SessionMeta } from '../src/shared/protocol';
import { PREVIEW_INLINE_MAX_BYTES } from '../src/shared/preview';

type Invocation = { channel: string; args: unknown[] };
let calls: Invocation[] = [];
let host: (channel: string, ...args: unknown[]) => unknown = () => undefined;

Object.assign(globalThis, {
  window: {
    piDesktop: {
      platform: 'linux',
      boot: { settings: {}, info: {}, remote: { kind: 'desktop' } },
      invoke: (channel: string, ...args: unknown[]) => {
        calls.push({ channel, args });
        try {
          return Promise.resolve(host(channel, ...args));
        } catch (err) {
          return Promise.reject(err);
        }
      },
      on: () => () => {},
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
  },
});

const { openFileRef } = await import('../src/renderer/src/store/actions');
const { emptySession } = await import('../src/renderer/src/store/transcript');
const { getApp, setApp } = await import('../src/renderer/src/store/app');

const meta = { id: 'remote-session', kind: 'code', cwd: '/project', projectPath: '/project' } as SessionMeta;

beforeEach(() => {
  calls = [];
  host = (channel) => {
    if (channel === 'sessions:files') return [];
    if (channel === 'sessions:previewClose') return undefined;
    return undefined;
  };
  const s = emptySession(meta);
  setApp((state) => {
    state.sessions = { [meta.id]: s };
    state.current = meta.id;
    state.settings = {};
  });
});

describe('remote previews', () => {
  it('passes maxInlineBytes and renders a too-large image problem without streaming', async () => {
    host = (channel) => {
      if (channel === 'sessions:previewOpen')
        return {
          kind: 'image',
          revision: 'r1',
          mimeType: null,
          inlineSrc: null,
          problem: {
            kind: 'tooLarge',
            limit: { limit: PREVIEW_INLINE_MAX_BYTES, unit: 'bytes', actual: 99_000_000 },
          },
        };
      if (channel === 'sessions:files') return [];
      return undefined;
    };
    await openFileRef('big.png');
    const open = calls.find((call) => call.channel === 'sessions:previewOpen');
    expect(open?.args).toEqual([meta.id, 'big.png', { maxInlineBytes: PREVIEW_INLINE_MAX_BYTES }]);
    expect(calls.some((call) => call.channel === 'preview:stream')).toBe(false);
    expect(calls.some((call) => call.channel === 'preview:localStream')).toBe(false);
    expect(getApp().sessions[meta.id].fileDetail?.problem).toEqual({
      kind: 'tooLarge',
      limit: { limit: PREVIEW_INLINE_MAX_BYTES, unit: 'bytes', actual: 99_000_000 },
    });
  });

  it('uses inline media data and never calls preview:stream', async () => {
    host = (channel) => {
      if (channel === 'sessions:previewOpen')
        return {
          kind: 'media',
          revision: 'r2',
          mediaKind: 'audio',
          mimeType: 'audio/mpeg',
          inlineSrc: 'data:audio/mpeg;base64,AAAA',
        };
      if (channel === 'sessions:files') return [];
      return undefined;
    };
    await openFileRef('clip.mp3');
    expect(calls.some((call) => call.channel === 'preview:stream')).toBe(false);
    expect(calls.some((call) => call.channel === 'preview:localStream')).toBe(false);
    expect(getApp().sessions[meta.id].fileDetail?.media).toEqual({
      kind: 'audio',
      src: 'data:audio/mpeg;base64,AAAA',
    });
  });
});
