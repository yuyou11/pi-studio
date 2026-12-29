// File preview store actions: previewOpen normalization, local streaming, document handle
// lifecycle, refresh comparison and the workspace New-tab paths.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionMeta } from '../src/shared/protocol';
import { PREVIEW_TEXT_MAX_BYTES } from '../src/shared/preview';

vi.mock('../src/renderer/src/store/dialogs', () => ({
  dialogs: {
    confirm: async () => true,
    prompt: async () => null,
    choose: async () => null,
    chatImport: async () => null,
  },
}));

const STREAM_A = `pidesk-preview://stream/${'a'.repeat(32)}`;
const STREAM_B = `pidesk-preview://stream/${'b'.repeat(32)}`;
const STREAM_C = `pidesk-preview://stream/${'c'.repeat(32)}`;

type Invocation = { channel: string; args: unknown[] };
let calls: Invocation[] = [];
let host: (channel: string, ...args: unknown[]) => unknown = () => undefined;
let deferred = new Map<string, { promise: Promise<unknown>; resolve: (value: unknown) => void }>();

const channelCalls = (channel: string) => calls.filter((call) => call.channel === channel);

function defer(channel: string, key: string) {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>((yes) => {
    resolve = yes;
  });
  deferred.set(`${channel}:${key}`, { promise, resolve });
  return resolve;
}

Object.assign(globalThis, {
  window: {
    piDesktop: {
      platform: 'linux',
      boot: { settings: {}, info: {} },
      invoke: (channel: string, ...args: unknown[]) => {
        calls.push({ channel, args });
        const pending = deferred.get(`${channel}:${String(args[1])}`);
        if (pending) return pending.promise;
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

const {
  closeDetail,
  closeFileTab,
  closeWorkspaceResource,
  deleteSession,
  openFileRef,
  openWorkspaceResource,
  previewLocalFile,
  previewWorkspaceFile,
  refreshFiles,
  reloadPreviewDetail,
  togglePanel,
} = await import('../src/renderer/src/store/actions');
const { emptySession, replay } = await import('../src/renderer/src/store/transcript');
const { getApp, setApp } = await import('../src/renderer/src/store/app');

const meta = {
  id: 'preview-session',
  kind: 'code',
  cwd: '/project',
  projectPath: '/project',
  baseBranch: 'main',
} as SessionMeta;

function baseHost(channel: string) {
  if (channel === 'sessions:files') return [];
  if (channel === 'sessions:previewClose') return undefined;
  return undefined;
}

function setup(session = emptySession(meta)) {
  setApp((state) => {
    state.sessions = { [meta.id]: session };
    state.current = meta.id;
    state.settings = {};
  });
  return session;
}

beforeEach(() => {
  calls = [];
  deferred = new Map();
  host = baseHost;
  setup();
});

describe('previewOpen normalization', () => {
  it('streams local images only when inline data is absent, and streams media', async () => {
    host = (channel, ...args) => {
      if (channel === 'sessions:previewOpen') {
        const path = String(args[1]);
        if (path === 'inline.png')
          return {
            kind: 'image',
            revision: 'r1',
            mimeType: 'image/png',
            inlineSrc: 'data:image/png;base64,AAAA',
          };
        if (path === 'large.png') return { kind: 'image', revision: 'r2', mimeType: 'image/png', inlineSrc: null };
        if (path === 'clip.mp4')
          return {
            kind: 'media',
            revision: 'r3',
            mediaKind: 'video',
            mimeType: 'video/mp4',
            inlineSrc: null,
          };
      }
      if (channel === 'preview:stream') {
        const path = String(args[1]);
        return {
          url: path.endsWith('.mp4') ? STREAM_B : STREAM_A,
          mimeType: path.endsWith('.mp4') ? 'video/mp4' : 'image/png',
          sizeBytes: 99,
        };
      }
      return baseHost(channel);
    };

    await openFileRef('inline.png');
    expect(getApp().sessions[meta.id].fileDetail).toMatchObject({ image: 'data:image/png;base64,AAAA' });
    expect(channelCalls('preview:stream')).toHaveLength(0);
    expect(channelCalls('sessions:previewOpen').at(-1)?.args).toEqual([meta.id, 'inline.png', undefined]);

    await openFileRef('large.png');
    expect(channelCalls('preview:stream').at(-1)?.args).toEqual([meta.id, 'large.png']);
    expect(getApp().sessions[meta.id].fileDetail).toMatchObject({
      image: STREAM_A,
      stream: { url: STREAM_A, mimeType: 'image/png', sizeBytes: 99 },
    });

    await openFileRef('clip.mp4');
    expect(channelCalls('preview:stream').at(-1)?.args).toEqual([meta.id, 'clip.mp4']);
    expect(getApp().sessions[meta.id].fileDetail).toMatchObject({
      media: { kind: 'video', src: STREAM_B },
      stream: { url: STREAM_B, mimeType: 'video/mp4', sizeBytes: 99 },
    });
  });

  it('keeps a text limit problem instead of an error', async () => {
    host = (channel) => {
      if (channel === 'sessions:previewOpen')
        return {
          kind: 'text',
          revision: 'big',
          text: null,
          problem: { kind: 'tooLarge', limit: { limit: PREVIEW_TEXT_MAX_BYTES, unit: 'bytes' } },
        };
      return baseHost(channel);
    };
    await openFileRef('big.txt');
    const detail = getApp().sessions[meta.id].fileDetail;
    expect(detail?.error).toBeUndefined();
    expect(detail?.text).toBeUndefined();
    expect(detail?.problem).toEqual({
      kind: 'tooLarge',
      limit: { limit: PREVIEW_TEXT_MAX_BYTES, unit: 'bytes' },
    });
  });

  it('normalizes pdf, docx and xlsx documents', async () => {
    host = (channel, ...args) => {
      if (channel === 'sessions:previewOpen') {
        const path = String(args[1]);
        if (path === 'a.pdf') return { kind: 'pdf', revision: 'p', docId: 'pdf-1', pageCount: 3, truncated: true };
        if (path === 'b.docx')
          return { kind: 'docx', revision: 'd', html: '<p>Hi</p>', truncated: false, imagesSkipped: true };
        if (path === 'c.xlsx')
          return {
            kind: 'xlsx',
            revision: 'x',
            docId: 'xlsx-1',
            sheets: [
              { name: 'One', rows: 1, cols: 1, rowsTruncated: false, colsTruncated: false, sheetsTruncated: false },
            ],
            sheetsTruncated: false,
            chunk: { sheet: 0, startRow: 0, nextRow: 1, rows: [[{ t: 's', v: 'a' }]], done: true },
            truncated: false,
            cellsTruncated: false,
          };
      }
      return baseHost(channel);
    };
    await openFileRef('a.pdf');
    expect(getApp().sessions[meta.id].fileDetail?.document).toEqual({
      kind: 'pdf',
      docId: 'pdf-1',
      pageCount: 3,
      truncated: true,
    });
    await openFileRef('b.docx');
    expect(getApp().sessions[meta.id].fileDetail?.document).toEqual({
      kind: 'docx',
      html: '<p>Hi</p>',
      truncated: false,
      imagesSkipped: true,
    });
    await openFileRef('c.xlsx');
    expect(getApp().sessions[meta.id].fileDetail?.document).toMatchObject({
      kind: 'xlsx',
      docId: 'xlsx-1',
      chunk: { nextRow: 1, done: true },
    });
  });
});

describe('document handle lifecycle', () => {
  const pdfDetail = (docId = 'old'): import('../src/renderer/src/store/types').FileDetail => ({
    type: 'file',
    path: 'a.pdf',
    line: 1,
    loading: false,
    revision: 'r1',
    document: { kind: 'pdf', docId, pageCount: 2, truncated: false },
  });

  it('closes the previous document when switching files in the Files tab', async () => {
    const s = emptySession(meta);
    s.panels.files = true;
    s.fileTabs = [{ path: 'a.pdf', pinned: true }];
    s.fileDetail = pdfDetail('old');
    setup(s);
    host = (channel, ...args) => {
      if (channel === 'sessions:previewOpen') {
        if (args[1] === 'b.pdf') return { kind: 'pdf', revision: 'r2', docId: 'next', pageCount: 1, truncated: false };
        return { kind: 'text', revision: 'r3', text: 'c' };
      }
      return baseHost(channel);
    };
    const closed: string[] = [];
    const track = host;
    host = (channel, ...args) => {
      if (channel === 'sessions:previewClose') closed.push(String(args[1]));
      return track(channel, ...args);
    };

    await openFileRef('b.pdf');
    expect(getApp().sessions[meta.id].fileDetail?.document).toMatchObject({ kind: 'pdf', docId: 'next' });
    expect(closed).toEqual(['old']);

    await openFileRef('c.txt');
    expect(getApp().sessions[meta.id].fileDetail?.text).toBe('c');
    expect(closed).toEqual(['old', 'next']);
  });

  it('closes the document when its tab, Files panel or Detail panel closes', () => {
    const closed: string[] = [];
    host = (channel, ...args) => {
      if (channel === 'sessions:previewClose') closed.push(String(args[1]));
      return baseHost(channel);
    };
    const s = emptySession(meta);
    s.panels.files = true;
    s.fileTabs = [{ path: 'a.pdf', pinned: true }];
    s.fileDetail = pdfDetail('old');
    setup(s);

    closeFileTab(meta.id, 'a.pdf');
    expect(getApp().sessions[meta.id].fileDetail).toBeNull();
    expect(closed).toEqual(['old']);

    const s2 = emptySession(meta);
    s2.panels.files = true;
    s2.fileDetail = pdfDetail('panel');
    setup(s2);
    togglePanel(meta.id, 'files', false);
    expect(getApp().sessions[meta.id].fileDetail).toBeNull();
    expect(closed).toEqual(['old', 'panel']);

    const workMeta = { ...meta, id: 'work-session', kind: 'work' } as SessionMeta;
    const work = emptySession(workMeta);
    work.detail = pdfDetail('detail');
    setApp((state) => {
      state.sessions = { [workMeta.id]: work };
      state.current = workMeta.id;
      state.settings = {};
    });
    closeDetail(workMeta.id);
    expect(getApp().sessions[workMeta.id].detail).toBeNull();
    expect(closed).toEqual(['old', 'panel', 'detail']);
  });

  it('closes a workspace resource document and ignores a duplicate file target', () => {
    const closed: string[] = [];
    host = (channel, ...args) => {
      if (channel === 'sessions:previewClose') closed.push(String(args[1]));
      return baseHost(channel);
    };
    const s = emptySession(meta);
    const resource = {
      id: 'resource:doc' as const,
      kind: 'file' as const,
      detail: pdfDetail('resource-doc'),
    };
    s.workspaceResources = [resource];
    s.workspaceTabOrder = [resource.id];
    s.activeTab = resource.id;
    setup(s);

    closeWorkspaceResource(meta.id, resource.id);
    expect(closed).toEqual(['resource-doc']);

    const duplicate = emptySession(meta);
    duplicate.workspaceNewOpen = true;
    duplicate.workspaceResources = [
      { id: 'resource:dup', kind: 'file', detail: { ...pdfDetail('in-use'), path: 'a.pdf' } },
    ];
    setup(duplicate);
    const target = pdfDetail('fresh');
    openWorkspaceResource(meta.id, { kind: 'file', detail: target });
    // The existing resource keeps its detail and releases the newly opened handle.
    expect(getApp().sessions[meta.id].workspaceResources[0].kind === 'file').toBe(true);
    expect(closed.at(-1)).toBe('fresh');
  });

  it('closes a discarded document when a newer file open wins the race', async () => {
    const closed: string[] = [];
    const stale = defer('sessions:previewOpen', 'a.pdf');
    host = (channel, ...args) => {
      if (channel === 'sessions:previewClose') closed.push(String(args[1]));
      if (channel === 'sessions:previewOpen') {
        if (args[1] === 'a.pdf') return undefined;
        return { kind: 'text', revision: 'b', text: 'b' };
      }
      return baseHost(channel);
    };
    const first = openFileRef('a.pdf');
    const second = openFileRef('b.txt');
    await second;
    stale({ kind: 'pdf', revision: 'a', docId: 'discarded', pageCount: 1, truncated: false });
    await first;
    expect(closed).toContain('discarded');
    expect(getApp().sessions[meta.id].fileDetail?.path).toBe('b.txt');
  });
});

describe('refreshFiles comparison', () => {
  it('keeps the current detail and closes the new handle when the revision is unchanged', async () => {
    const shown: import('../src/renderer/src/store/types').FileDetail = {
      type: 'file',
      path: 'a.pdf',
      line: 1,
      loading: false,
      revision: 'r1',
      document: { kind: 'pdf', docId: 'old', pageCount: 2, truncated: false },
    };
    const s = emptySession(meta);
    s.panels.files = true;
    s.fileTabs = [{ path: 'a.pdf', pinned: true }];
    s.fileDetail = shown;
    setup(s);
    const closed: string[] = [];
    let opened = 0;
    host = (channel, ...args) => {
      if (channel === 'sessions:previewClose') closed.push(String(args[1]));
      if (channel === 'sessions:previewOpen') {
        opened++;
        return opened === 1
          ? { kind: 'unchanged', revision: 'r1' }
          : { kind: 'pdf', revision: 'r2', docId: 'new-changed', pageCount: 3, truncated: false };
      }
      return baseHost(channel);
    };

    await refreshFiles(meta.id);
    expect(getApp().sessions[meta.id].fileDetail).toBe(shown);
    expect(closed).toEqual([]);
    expect(channelCalls('sessions:previewOpen').at(-1)?.args).toEqual([meta.id, 'a.pdf', { ifRevision: 'r1' }]);

    await refreshFiles(meta.id);
    const next = getApp().sessions[meta.id].fileDetail!;
    expect(next).not.toBe(shown);
    expect(next.document).toEqual({ kind: 'pdf', docId: 'new-changed', pageCount: 3, truncated: false });
    expect(closed).toEqual(['old']);
  });

  it('keeps an unchanged image detail and only refreshes its stream URL', async () => {
    const oldUrl = `pidesk-preview://stream/${'0'.repeat(32)}`;
    const shown: import('../src/renderer/src/store/types').FileDetail = {
      type: 'file',
      path: 'photo.png',
      line: 4,
      loading: false,
      revision: 'r1',
      image: oldUrl,
      stream: { url: oldUrl, mimeType: 'image/png', sizeBytes: 99 },
    };
    const s = emptySession(meta);
    s.panels.files = true;
    s.fileDetail = shown;
    setup(s);
    host = (channel) => {
      if (channel === 'sessions:previewOpen') return { kind: 'unchanged', revision: 'r1' };
      if (channel === 'preview:stream') return { url: STREAM_A, mimeType: 'image/png', sizeBytes: 99 };
      if (channel === 'sessions:previewClose') throw new Error('unexpected close');
      return baseHost(channel);
    };
    await refreshFiles(meta.id);
    const next = getApp().sessions[meta.id].fileDetail!;
    expect(next).not.toBe(shown);
    expect(next).toMatchObject({
      path: 'photo.png',
      line: 4,
      revision: 'r1',
      image: STREAM_A,
      stream: { url: STREAM_A, mimeType: 'image/png', sizeBytes: 99 },
    });
    expect(channelCalls('sessions:previewClose')).toHaveLength(0);
  });

  it('refreshes an unchanged local stream through preview:localStream', async () => {
    const oldUrl = `pidesk-preview://stream/${'0'.repeat(32)}`;
    const shown: import('../src/renderer/src/store/types').FileDetail = {
      type: 'file',
      path: '/local/clip.mp3',
      line: 1,
      loading: false,
      revision: 'r1',
      media: { kind: 'audio', src: oldUrl },
      stream: { url: oldUrl, mimeType: 'audio/mpeg', sizeBytes: 50 },
    };
    host = (channel) => {
      if (channel === 'preview:localFile') return { kind: 'unchanged', revision: 'r1' };
      if (channel === 'preview:localStream') return { url: STREAM_C, mimeType: 'audio/mpeg', sizeBytes: 50 };
      if (channel === 'sessions:previewClose') throw new Error('unexpected close');
      return baseHost(channel);
    };
    const next = await previewLocalFile('/local/clip.mp3', 1, shown);
    expect(channelCalls('preview:localFile').at(-1)?.args).toEqual(['/local/clip.mp3', { ifRevision: 'r1' }]);
    expect(channelCalls('preview:localStream').at(-1)?.args).toEqual(['/local/clip.mp3']);
    expect(channelCalls('preview:stream')).toHaveLength(0);
    expect(next).toMatchObject({ media: { kind: 'audio', src: STREAM_C }, stream: { url: STREAM_C } });
  });

  it('replaces the detail when an xlsx revision changes its metadata', async () => {
    const shown: import('../src/renderer/src/store/types').FileDetail = {
      type: 'file',
      path: 'a.xlsx',
      line: 1,
      loading: false,
      revision: 'r1',
      document: {
        kind: 'xlsx',
        docId: 'old',
        sheets: [{ name: 'One', rows: 1, cols: 1, rowsTruncated: false, colsTruncated: false, sheetsTruncated: false }],
        sheetsTruncated: false,
        chunk: { sheet: 0, startRow: 0, nextRow: 1, rows: [], done: true },
        truncated: false,
        cellsTruncated: false,
      },
    };
    const s = emptySession(meta);
    s.panels.files = true;
    s.fileDetail = shown;
    setup(s);
    const closed: string[] = [];
    host = (channel, ...args) => {
      if (channel === 'sessions:previewClose') closed.push(String(args[1]));
      if (channel === 'sessions:previewOpen')
        return {
          kind: 'xlsx',
          revision: 'r2',
          docId: 'new',
          sheets: [
            { name: 'One', rows: 2, cols: 1, rowsTruncated: false, colsTruncated: false, sheetsTruncated: false },
          ],
          sheetsTruncated: false,
          chunk: { sheet: 0, startRow: 0, nextRow: 1, rows: [], done: false },
          truncated: false,
          cellsTruncated: false,
        };
      return baseHost(channel);
    };
    await refreshFiles(meta.id);
    expect(getApp().sessions[meta.id].fileDetail?.document).toMatchObject({
      docId: 'new',
      sheets: [{ rows: 2 }],
      chunk: { done: false },
    });
    expect(closed).toEqual(['old']);
  });
});

describe('workspace targets and reload', () => {
  it('opens session files and confirmed local files through the new preview channels', async () => {
    host = (channel, ...args) => {
      if (channel === 'sessions:previewOpen') return { kind: 'text', revision: 'r', text: 'session' };
      if (channel === 'preview:localFile') {
        if (args[0] === '/local/big.png')
          return { kind: 'image', revision: 'i', mimeType: 'image/png', inlineSrc: null };
        if (args[0] === '/local/sound.mp3')
          return {
            kind: 'media',
            revision: 'a',
            mediaKind: 'audio',
            mimeType: 'audio/mpeg',
            inlineSrc: null,
          };
        if (args[0] === '/local/clip.mp4')
          return {
            kind: 'media',
            revision: 'v',
            mediaKind: 'video',
            mimeType: 'video/mp4',
            inlineSrc: null,
          };
        return { kind: 'text', revision: 'r', text: 'local' };
      }
      if (channel === 'preview:localStream') {
        const path = String(args[0]);
        return {
          url: path.endsWith('.png') ? STREAM_A : path.endsWith('.mp3') ? STREAM_B : STREAM_C,
          mimeType: path.endsWith('.png') ? 'image/png' : path.endsWith('.mp3') ? 'audio/mpeg' : 'video/mp4',
          sizeBytes: 99,
        };
      }
      return baseHost(channel);
    };

    const sessionDetail = await previewWorkspaceFile(meta.id, 'notes.txt');
    expect(sessionDetail).toMatchObject({ path: 'notes.txt', line: 1, text: 'session' });
    expect(channelCalls('sessions:previewOpen').at(-1)?.args).toEqual([meta.id, 'notes.txt', undefined]);

    const local = await previewLocalFile('/local/notes.txt');
    expect(local).toMatchObject({ path: '/local/notes.txt', line: 1, text: 'local' });
    expect(channelCalls('preview:localFile').at(-1)?.args).toEqual(['/local/notes.txt']);

    const image = await previewLocalFile('/local/big.png');
    expect(channelCalls('preview:localStream').at(-1)?.args).toEqual(['/local/big.png']);
    expect(channelCalls('preview:stream')).toHaveLength(0);
    expect(image).toMatchObject({ image: STREAM_A, stream: { url: STREAM_A, mimeType: 'image/png' } });

    const audio = await previewLocalFile('/local/sound.mp3');
    expect(channelCalls('preview:localStream').at(-1)?.args).toEqual(['/local/sound.mp3']);
    expect(audio).toMatchObject({
      media: { kind: 'audio', src: STREAM_B },
      stream: { url: STREAM_B, mimeType: 'audio/mpeg' },
    });

    const video = await previewLocalFile('/local/clip.mp4');
    expect(channelCalls('preview:localStream').at(-1)?.args).toEqual(['/local/clip.mp4']);
    expect(video).toMatchObject({
      media: { kind: 'video', src: STREAM_C },
      stream: { url: STREAM_C, mimeType: 'video/mp4' },
    });
  });

  it('returns null when the local file confirmation is cancelled', async () => {
    host = (channel) => {
      if (channel === 'preview:localFile') return null;
      return baseHost(channel);
    };
    expect(await previewLocalFile('/local/cancel.txt')).toBeNull();
  });

  it('reopens a session document and a workspace resource document with fresh handles', async () => {
    const closed: string[] = [];
    let opened = 0;
    host = (channel, ...args) => {
      if (channel === 'sessions:previewClose') closed.push(String(args[1]));
      if (channel === 'sessions:previewOpen') {
        opened++;
        return { kind: 'pdf', revision: 'r', docId: `fresh-${opened}`, pageCount: 1, truncated: false };
      }
      return baseHost(channel);
    };
    const s = emptySession(meta);
    s.panels.files = true;
    s.fileDetail = {
      type: 'file',
      path: 'a.pdf',
      line: 1,
      loading: false,
      revision: 'r',
      document: { kind: 'pdf', docId: 'old-session', pageCount: 1, truncated: false },
    };
    s.workspaceResources = [
      {
        id: 'resource:doc',
        kind: 'file',
        detail: {
          type: 'file',
          path: 'book.pdf',
          line: 1,
          loading: false,
          revision: 'r',
          document: { kind: 'pdf', docId: 'old-resource', pageCount: 1, truncated: false },
        },
      },
    ];
    setup(s);

    await reloadPreviewDetail(meta.id, 'a.pdf');
    expect(getApp().sessions[meta.id].fileDetail?.document).toMatchObject({ docId: 'fresh-1' });
    expect(closed).toContain('old-session');

    await reloadPreviewDetail(meta.id, 'book.pdf');
    const resource = getApp().sessions[meta.id].workspaceResources[0];
    expect(resource.kind === 'file' ? resource.detail.document : null).toMatchObject({ docId: 'fresh-2' });
    expect(closed).toContain('old-resource');
  });

  it('reopens a confirmed local absolute file without ifRevision', async () => {
    host = (channel) => {
      if (channel === 'preview:localFile')
        return { kind: 'pdf', revision: 'r', docId: 'local-fresh', pageCount: 1, truncated: false };
      if (channel === 'sessions:previewClose') return undefined;
      return baseHost(channel);
    };
    const workMeta = { ...meta, id: 'work-local', kind: 'work' } as SessionMeta;
    const work = emptySession(workMeta);
    work.detail = {
      type: 'file',
      path: '/local/book.pdf',
      line: 1,
      loading: false,
      revision: 'r',
      document: { kind: 'pdf', docId: 'local-old', pageCount: 1, truncated: false },
    };
    setApp((state) => {
      state.sessions = { [workMeta.id]: work };
      state.current = workMeta.id;
      state.settings = {};
    });
    await reloadPreviewDetail(workMeta.id, '/local/book.pdf');
    expect(channelCalls('preview:localFile').at(-1)?.args).toEqual(['/local/book.pdf']);
    expect(channelCalls('sessions:previewOpen')).toHaveLength(0);
    const detail = getApp().sessions[workMeta.id].detail;
    expect(detail?.type === 'file' ? detail.document : null).toMatchObject({ docId: 'local-fresh' });
  });
});

describe('host URL validation and fallback', () => {
  it('rejects forged inline sources and stream URLs', async () => {
    host = (channel, ...args) => {
      if (channel === 'sessions:previewOpen') {
        const path = String(args[1]);
        if (path === 'svg.png')
          return {
            kind: 'image',
            revision: 'r1',
            mimeType: 'image/png',
            inlineSrc: 'data:image/svg+xml;base64,AAAA',
          };
        if (path === 'wrong-kind.png')
          return { kind: 'image', revision: 'r2', mimeType: 'image/png', inlineSrc: 'data:audio/mpeg;base64,AAAA' };
        if (path === 'forged.png') return { kind: 'image', revision: 'r3', mimeType: 'image/png', inlineSrc: null };
        if (path === 'bad.mp3')
          return {
            kind: 'media',
            revision: 'r4',
            mediaKind: 'audio',
            mimeType: 'audio/mpeg',
            inlineSrc: 'data:text/html;base64,AAAA',
          };
      }
      if (channel === 'preview:stream') {
        const path = String(args[1]);
        if (path === 'forged.png') return { url: 'file:///etc/passwd', mimeType: 'image/png', sizeBytes: 1 };
        if (path === 'bad.mp3')
          return {
            url: `pidesk-preview://stream/${'A'.repeat(32)}`,
            mimeType: 'audio/mpeg',
            sizeBytes: 1,
          };
        throw new Error('stream unavailable');
      }
      return baseHost(channel);
    };
    await openFileRef('svg.png');
    expect(getApp().sessions[meta.id].fileDetail?.image).toBeNull();
    await openFileRef('wrong-kind.png');
    expect(getApp().sessions[meta.id].fileDetail?.image).toBeNull();
    await openFileRef('forged.png');
    expect(getApp().sessions[meta.id].fileDetail?.image).toBeNull();
    expect(getApp().sessions[meta.id].fileDetail?.stream).toBeUndefined();
    await openFileRef('bad.mp3');
    expect(getApp().sessions[meta.id].fileDetail?.media).toBeNull();
    expect(getApp().sessions[meta.id].fileDetail?.stream).toBeUndefined();
  });

  it('keeps fallbackImage when an image preview has a problem or no usable stream', async () => {
    const fallback = 'data:image/png;base64,FALLBACK';
    host = (channel, ...args) => {
      if (channel === 'sessions:previewOpen') {
        if (args[1] === 'problem.png')
          return {
            kind: 'image',
            revision: 'r1',
            mimeType: null,
            inlineSrc: null,
            problem: { kind: 'tooLarge', limit: { limit: 1024, unit: 'bytes' } },
          };
        return { kind: 'image', revision: 'r2', mimeType: 'image/png', inlineSrc: null };
      }
      if (channel === 'preview:stream') throw new Error('stream unavailable');
      return baseHost(channel);
    };
    await openFileRef('problem.png', 1, fallback);
    expect(getApp().sessions[meta.id].fileDetail).toMatchObject({ image: fallback });
    expect(getApp().sessions[meta.id].fileDetail?.problem).toBeUndefined();
    await openFileRef('nostream.png', 1, fallback);
    expect(getApp().sessions[meta.id].fileDetail).toMatchObject({ image: fallback });
  });
});

describe('document handles on discard paths', () => {
  const pdfDetail = (docId: string, path = 'doc.pdf'): import('../src/renderer/src/store/types').FileDetail => ({
    type: 'file',
    path,
    line: 1,
    loading: false,
    revision: 'r1',
    document: { kind: 'pdf', docId, pageCount: 2, truncated: false },
  });

  it('releases the target handle when openWorkspaceResource cannot add a tab', () => {
    const closed: string[] = [];
    host = (channel, ...args) => {
      if (channel === 'sessions:previewClose') closed.push(String(args[1]));
      return baseHost(channel);
    };
    const s = emptySession(meta);
    s.workspaceNewOpen = false;
    setup(s);
    openWorkspaceResource(meta.id, { kind: 'file', detail: pdfDetail('leaked') });
    expect(closed).toEqual(['leaked']);
    expect(getApp().sessions[meta.id].workspaceResources).toEqual([]);
  });

  it('releases every preview handle when a session is dropped', async () => {
    const closed: string[] = [];
    host = (channel, ...args) => {
      if (channel === 'sessions:previewClose') closed.push(String(args[1]));
      if (channel === 'sessions:inspect') return {};
      if (channel === 'sessions:remove') return {};
      return baseHost(channel);
    };
    const s = emptySession(meta);
    s.fileDetail = pdfDetail('files-doc', 'a.pdf');
    s.detail = pdfDetail('detail-doc', 'b.pdf');
    s.workspaceResources = [{ id: 'resource:x', kind: 'file', detail: pdfDetail('resource-doc', 'c.pdf') }];
    setup(s);
    await deleteSession(meta.id);
    expect(closed).toEqual(expect.arrayContaining(['files-doc', 'detail-doc', 'resource-doc']));
    expect(getApp().sessions[meta.id]).toBeUndefined();
  });

  it('releases the old detail handle when replay clears it', () => {
    const closed: string[] = [];
    host = (channel, ...args) => {
      if (channel === 'sessions:previewClose') closed.push(String(args[1]));
      return baseHost(channel);
    };
    const s = emptySession(meta);
    s.detail = pdfDetail('work-doc');
    setup(s);
    setApp((state) => replay(state.sessions[meta.id], [], 'normal'));
    expect(closed).toEqual(['work-doc']);
    expect(getApp().sessions[meta.id].detail).toBeNull();
  });
});
