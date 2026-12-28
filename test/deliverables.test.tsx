// @vitest-environment jsdom
import './renderer-dom';
import { fireEvent, render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { invoke } from './renderer-dom';
import type { AgentMessage, SessionMeta } from '@shared/protocol';
import { TooltipProvider } from '@/components/ui/tooltip';

const { Deliverables } = await import('@/components/thread/Deliverables');
const { Transcript } = await import('@/components/thread/Transcript');
const { addOutputs, applyPiEvent, emptySession, replay } = await import('@/store/transcript');
const { setApp, useApp } = await import('@/store/app');

const meta = {
  id: 'deliverables',
  kind: 'work',
  title: 'Deliverables',
  cwd: '/work',
  projectPath: '/work',
  updatedAt: 0,
} as unknown as SessionMeta;

function show(session: ReturnType<typeof emptySession>) {
  setApp((state) => {
    state.sessions[meta.id] = session;
    state.prefs.viewMode = 'normal';
  });
  function Host() {
    const s = useApp((state) => state.sessions[meta.id]);
    return s ? <Transcript s={s} /> : null;
  }
  return render(
    <TooltipProvider>
      <Host />
    </TooltipProvider>,
  );
}

beforeEach(() => {
  setApp((state) => {
    state.sessions = {};
    state.current = null;
  });
});

describe('deliverables card', () => {
  it('records declared files with their description and leaves plain outputs alone', () => {
    const s = emptySession(meta);
    addOutputs(s, [{ path: '/work/dist/App.AppImage', description: '安装包' }, '/work/src/a.ts']);
    expect(s.outputs.map((o) => ({ path: o.path, presented: !!o.presented, description: o.description }))).toEqual([
      { path: 'dist/App.AppImage', presented: true, description: '安装包' },
      { path: 'src/a.ts', presented: false, description: undefined },
    ]);
  });

  it('shows only declared files and opens their folder', async () => {
    const s = emptySession(meta);
    addOutputs(s, [{ path: '/work/dist/App.AppImage', description: '安装包' }, '/work/src/a.ts']);
    const r = render(<Deliverables files={s.outputs.filter((file) => file.presented)} cwd={s.meta.cwd} />);
    expect(r.getByText('App.AppImage')).toBeTruthy();
    expect(r.getByText('安装包')).toBeTruthy();
    expect(r.queryByText('a.ts')).toBeNull();
    fireEvent.click(r.getByLabelText('Show in folder'));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('app:openLocalPath', '/work/dist/App.AppImage', 'folder'));
    r.unmount();
  });

  it('gives each footer only the deliverables presented during that turn', () => {
    const s = emptySession(meta);
    s.running = true;
    addOutputs(s, [{ path: '/work/first.md', description: 'First' }]);
    applyPiEvent(s, { type: 'agent_settled', aborted: false }, 'normal');
    const first = s.items.at(-1);
    expect(first?.kind).toBe('foot');
    expect(first?.kind === 'foot' && first.deliverables?.map((file) => [file.path, file.description])).toEqual([
      ['first.md', 'First'],
    ]);
    expect(s.turnDeliverables).toEqual([]);

    s.running = true;
    addOutputs(s, ['/work/plain.txt']);
    applyPiEvent(s, { type: 'agent_settled', aborted: false }, 'normal');
    const second = s.items.at(-1);
    expect(second?.kind === 'foot' && second.deliverables).toBeUndefined();
  });

  it('renders one card per turn instead of one cumulative card per session', () => {
    const s = emptySession(meta);
    s.loaded = true;
    const present = (id: string, path: string, description: string) => [
      {
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id,
            name: 'pidesk_present_files',
            arguments: { files: [{ path, description }] },
          },
        ],
      },
      {
        role: 'toolResult',
        toolCallId: id,
        toolName: 'pidesk_present_files',
        content: [],
        details: { files: [{ path, description }] },
      },
      { role: 'assistant', content: [{ type: 'text', text: `Done with ${description}.` }] },
    ];
    replay(
      s,
      [
        { role: 'user', content: 'First task' },
        ...present('present-1', '/work/first.md', 'First'),
        { role: 'user', content: 'Second task' },
        ...present('present-2', '/work/second.md', 'Second'),
      ] as unknown as AgentMessage[],
      'normal',
    );
    show(s);

    const cards = [...document.querySelectorAll<HTMLElement>('[data-deliverables]')];
    expect(cards).toHaveLength(2);
    expect(cards[0].textContent).toContain('first.md');
    expect(cards[0].textContent).not.toContain('second.md');
    expect(cards[1].textContent).toContain('second.md');
    expect(cards[1].textContent).not.toContain('first.md');
  });
});
