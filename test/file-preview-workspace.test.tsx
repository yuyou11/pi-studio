// @vitest-environment jsdom
import './renderer-dom';
import { invoke } from './renderer-dom';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import type { SessionMeta } from '../src/shared/protocol';

const { NewWorkspaceTab } = await import('../src/renderer/src/components/workspace/NewWorkspaceTab');
const { emptySession } = await import('../src/renderer/src/store/transcript');
const { getApp, setApp } = await import('../src/renderer/src/store/app');
const { handleHostEvent } = await import('../src/renderer/src/store/actions');

const meta = {
  id: 'workspace-preview',
  kind: 'code',
  cwd: '/project',
  projectPath: '/project',
  baseBranch: 'main',
} as SessionMeta;

const pdf = (docId: string) => ({ kind: 'pdf', revision: 'r', docId, pageCount: 1, truncated: false });

function setup() {
  const session = emptySession(meta);
  session.workspaceNewOpen = true;
  setApp((state) => {
    state.sessions = { [meta.id]: session };
    state.current = meta.id;
    state.settings = {};
  });
  return session;
}

function submit(value: string) {
  fireEvent.change(screen.getByRole('textbox', { name: 'File path or URL' }), { target: { value } });
  fireEvent.click(screen.getByRole('button', { name: 'Open' }));
}

function trackClose(closed: unknown[][]) {
  invoke.mockImplementation((channel, ...args) => {
    if (channel === 'sessions:previewClose') {
      closed.push(args);
      return Promise.resolve(undefined);
    }
    if (channel === 'sessions:files') return Promise.resolve([]);
    return Promise.reject(new Error(`Unexpected host call: ${channel}`));
  });
}

beforeEach(() => {
  invoke.mockReset();
  setup();
});

describe('NewWorkspaceTab preview handles', () => {
  it('closes a document handle that returns after the component unmounted', async () => {
    const closed: unknown[][] = [];
    trackClose(closed);
    let resolveOpen!: (value: unknown) => void;
    const opened = new Promise((resolve) => {
      resolveOpen = resolve;
    });
    invoke.mockImplementation((channel, ...args) => {
      if (channel === 'sessions:previewOpen') return opened;
      if (channel === 'sessions:previewClose') {
        closed.push(args);
        return Promise.resolve(undefined);
      }
      return Promise.resolve(undefined);
    });
    const view = render(<NewWorkspaceTab sid={meta.id} cwd="/project" active choices={null} />);
    submit('doc.pdf');
    view.unmount();
    await act(async () => {
      resolveOpen(pdf('late'));
      await Promise.resolve();
    });
    expect(closed).toEqual([[meta.id, 'late']]);
    expect(getApp().sessions[meta.id].workspaceResources).toEqual([]);
  });

  it('closes the detail when openWorkspaceResource rejects it after a successful open', async () => {
    const closed: unknown[][] = [];
    trackClose(closed);
    invoke.mockImplementation((channel, ...args) => {
      if (channel === 'sessions:previewOpen') return Promise.resolve(pdf('rejected'));
      if (channel === 'sessions:previewClose') {
        closed.push(args);
        return Promise.resolve(undefined);
      }
      return Promise.resolve(undefined);
    });
    setApp((state) => void (state.sessions[meta.id].workspaceNewOpen = false));
    render(<NewWorkspaceTab sid={meta.id} cwd="/project" active choices={null} />);
    submit('doc.pdf');
    await waitFor(() => expect(closed).toEqual([[meta.id, 'rejected']]));
    expect(getApp().sessions[meta.id].workspaceResources).toEqual([]);
  });

  it('keeps the handle after transferring it to the workspace resource and does not close it on unmount', async () => {
    const closed: unknown[][] = [];
    trackClose(closed);
    invoke.mockImplementation((channel, ...args) => {
      if (channel === 'sessions:previewOpen') return Promise.resolve(pdf('kept'));
      if (channel === 'sessions:previewClose') {
        closed.push(args);
        return Promise.resolve(undefined);
      }
      return Promise.resolve(undefined);
    });
    const view = render(<NewWorkspaceTab sid={meta.id} cwd="/project" active choices={null} />);
    submit('doc.pdf');
    await waitFor(() =>
      expect(getApp().sessions[meta.id].workspaceResources).toMatchObject([
        { kind: 'file', detail: { document: { docId: 'kept' } } },
      ]),
    );
    view.unmount();
    expect(closed).toEqual([]);
  });

  it('closes handles of a removed session', async () => {
    const closed: unknown[][] = [];
    trackClose(closed);
    setApp(
      (state) =>
        void (state.sessions[meta.id].fileDetail = {
          type: 'file',
          path: 'a.pdf',
          line: 1,
          loading: false,
          revision: 'r',
          document: { kind: 'pdf', docId: 'removed-doc', pageCount: 1, truncated: false },
        }),
    );
    act(() => handleHostEvent({ type: 'removed', sessionId: meta.id }));
    await waitFor(() => expect(closed).toEqual([[meta.id, 'removed-doc']]));
    expect(getApp().sessions[meta.id]).toBeUndefined();
  });
});
