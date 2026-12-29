// File preview store actions: previewOpen normalization, local streaming, document handle
// lifecycle, refresh comparison and the workspace New-tab paths.
import { beforeEach, describe, expect, it } from 'vitest';
import type { SessionMeta } from '../src/shared/protocol';
import { PREVIEW_TEXT_MAX_BYTES } from '../src/shared/preview';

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
  openFileRef,
  openWorkspaceResource,
  previewLocalFile,
  previewWorkspaceFile,
  refreshFiles,
  reloadPreviewDetail,
  togglePanel,
} = await import('../src/renderer/src/store/actions');
const { emptySession } = await import('../src/renderer/src/store/transcript');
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
            sizeBytes: 4,
            mimeType: 'image/png',
            inlineSrc: 'data:image/png;base64,AAAA',
          };
        if (path === 'large.png')
          return { kind: 'image', revision: 'r2', sizeBytes: 99, mimeType: 'image/png', inlineSrc: null };
        if (path === 'clip.mp4')
          return {
            kind: 'media',
            revision: 'r3',
            sizeBytes: 50,
            mediaKind: 'video',
            mimeType: 'video/mp4',
            inlineSrc: null,
          };
      }
      if (channel === 'preview:stream') {
        const path = String(args[1]);
        return {
          url: `pidesk-preview://stream/${path}`,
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
      image: 'pidesk-preview://stream/large.png',
      stream: { url: 'pidesk-preview://stream/large.png', mimeType: 'image/png', sizeBytes: 99 },
    });

    await openFileRef('clip.mp4');
    expect(channelCalls('preview:stream').at(-1)?.args).toEqual([meta.id, 'clip.mp4']);
    expect(getApp().sessions[meta.id].fileDetail).toMatchObject({
      media: { kind: 'video', src: 'pidesk-preview://stream/clip.mp4' },
      stream: { mimeType: 'video/mp4', sizeBytes: 99 },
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
            sheets: [{ name: 'One', rows: 1, cols: 1, rowsTruncated: false, colsTruncated: false }],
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
          ? { kind: 'pdf', revision: 'r1', docId: 'new-same', pageCount: 2, truncated: false }
          : { kind: 'pdf', revision: 'r2', docId: 'new-changed', pageCount: 3, truncated: false };
      }
      return baseHost(channel);
    };

    await refreshFiles(meta.id);
    expect(getApp().sessions[meta.id].fileDetail).toBe(shown);
    expect(closed).toEqual(['new-same']);

    await refreshFiles(meta.id);
    const next = getApp().sessions[meta.id].fileDetail!;
    expect(next).not.toBe(shown);
    expect(next.document).toEqual({ kind: 'pdf', docId: 'new-changed', pageCount: 3, truncated: false });
    expect(closed).toEqual(['new-same', 'old']);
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
        sheets: [{ name: 'One', rows: 1, cols: 1, rowsTruncated: false, colsTruncated: false }],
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
          sheets: [{ name: 'One', rows: 2, cols: 1, rowsTruncated: false, colsTruncated: false }],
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
          return { kind: 'image', revision: 'i', sizeBytes: 99, mimeType: 'image/png', inlineSrc: null };
        return { kind: 'text', revision: 'r', text: 'local' };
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
    expect(channelCalls('preview:stream')).toHaveLength(0);
    expect(image?.image).toBeNull();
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
});
