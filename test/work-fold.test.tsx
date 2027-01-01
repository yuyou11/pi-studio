// @vitest-environment jsdom
import './renderer-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { SessionMeta } from '@shared/protocol';
import { TASK_NOTIFICATION_TYPE } from '@shared/task-message';
import { TooltipProvider } from '@/components/ui/tooltip';
import { Transcript } from '@/components/thread/Transcript';
import { addUiRequest, applyPiEvent, emptySession, replay, settle } from '@/store/transcript';
import { setApp, useApp } from '@/store/app';
import type { SessionView } from '@/store/types';

const meta = { id: 'work-fold', cwd: '/project', title: 'Fold', kind: 'code' } as SessionMeta;

function show(session: SessionView, viewMode: 'normal' | 'thinking' | 'verbose' = 'normal') {
  setApp((state) => {
    state.sessions[meta.id] = session;
    state.prefs.viewMode = viewMode;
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

const readCall = (id: string, path: string) => ({
  type: 'toolCall' as const,
  id,
  name: 'read',
  arguments: { path },
});
const runCall = (id: string, command: string) => ({
  type: 'toolCall' as const,
  id,
  name: 'bash',
  arguments: { command },
});
const result = (id: string, name: string) => ({
  role: 'toolResult' as const,
  toolCallId: id,
  toolName: name,
  content: [],
});
const taskNotice = (id: string, title: string, state = 'done') => ({
  role: 'custom' as const,
  customType: TASK_NOTIFICATION_TYPE,
  display: true,
  content: `<task-notification id="${id}" status="${state}">\nBackground task "${title}" finished.\n</task-notification>`,
  details: { id, title, state },
});

beforeEach(() => {
  setApp((state) => {
    state.sessions = {};
    state.current = null;
  });
});

afterEach(() => {
  setApp((state) => {
    state.sessions = {};
    state.current = null;
  });
});

it('folds thinking, commands and reads above a reply and toggles the row', () => {
  const session = emptySession(meta);
  session.loaded = true;
  replay(
    session,
    [
      { role: 'user', content: 'Check the file' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Plan the change' },
          readCall('read-1', 'src/a.ts'),
          runCall('bash-1', 'npm test'),
        ],
      },
      result('read-1', 'read'),
      result('bash-1', 'bash'),
      { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
    ],
    'normal',
  );
  show(session);

  const button = screen.getByRole('button', { name: '1 thinking round · 1 command · 1 file read' });
  expect(button.getAttribute('aria-expanded')).toBe('false');
  // The summary arrow sits at the right end of the row.
  expect(button.lastElementChild?.matches('svg')).toBe(true);
  expect(screen.queryByRole('button', { name: /Thought ·/ })).toBeNull();

  fireEvent.click(button);
  expect(button.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByRole('button', { name: 'Thought · Plan the change' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Ran a command, read a file' })).toBeTruthy();
  expect(screen.getByText('Done.')).toBeTruthy();
  const content = document.getElementById(button.getAttribute('aria-controls')!)!;
  expect(content.className).toContain('animate-collapsible-down');

  fireEvent.click(button);
  expect(button.getAttribute('aria-expanded')).toBe('false');
  expect(screen.queryByRole('button', { name: 'Thought · Plan the change' })).toBeNull();
});

it('omits zero counts and counts repeated reads of one file once', () => {
  const session = emptySession(meta);
  session.loaded = true;
  replay(
    session,
    [
      { role: 'user', content: 'Check the file' },
      {
        role: 'assistant',
        content: [readCall('read-1', 'src/a.ts'), readCall('read-2', 'src/a.ts'), runCall('bash-1', 'npm test')],
      },
      result('read-1', 'read'),
      result('read-2', 'read'),
      result('bash-1', 'bash'),
      { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
    ],
    'normal',
  );
  show(session);

  const button = screen.getByRole('button', { name: '1 command · 1 file read' });
  expect(button.textContent).not.toContain('0 ');
  expect(button.textContent).not.toContain('thinking');
});

it('starts a new summary before each assistant text block', () => {
  const session = emptySession(meta);
  session.loaded = true;
  replay(
    session,
    [
      { role: 'user', content: 'Check two things' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'First thought' },
          { type: 'text', text: 'First reply.' },
        ],
      },
      { role: 'assistant', content: [readCall('read-1', 'src/a.ts')] },
      result('read-1', 'read'),
      { role: 'assistant', content: [{ type: 'text', text: 'Second reply.' }] },
    ],
    'normal',
  );
  show(session);

  expect(document.querySelectorAll('[data-work-fold]')).toHaveLength(2);
  const first = screen.getByRole('button', { name: '1 thinking round' });
  const second = screen.getByRole('button', { name: '1 file read' });
  expect(first.getAttribute('aria-expanded')).toBe('false');
  expect(second.getAttribute('aria-expanded')).toBe('false');

  // The first summary only owns the work before the first reply.
  fireEvent.click(first);
  expect(screen.getByRole('button', { name: 'Thought · First thought' })).toBeTruthy();
  expect(screen.queryByTitle('Read a.ts')).toBeNull();
  expect(screen.getByText('First reply.')).toBeTruthy();
  expect(screen.getByText('Second reply.')).toBeTruthy();

  // The second summary stays independent.
  fireEvent.click(second);
  fireEvent.click(screen.getByRole('button', { name: 'Read a file' }));
  expect(screen.getByTitle('Read a.ts')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Thought · First thought' })).toBeTruthy();
});

it('folds work before a user message inserted mid-turn', () => {
  const session = emptySession(meta);
  session.loaded = true;
  replay(
    session,
    [
      { role: 'user', content: 'Start' },
      {
        role: 'assistant',
        content: [{ type: 'thinking', thinking: 'First thought' }, readCall('read-1', 'src/a.ts')],
      },
      result('read-1', 'read'),
      { role: 'user', content: 'Also do this' },
      {
        role: 'assistant',
        content: [{ type: 'thinking', thinking: 'Second thought' }, runCall('bash-1', 'npm test')],
      },
      result('bash-1', 'bash'),
      { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
    ],
    'normal',
  );
  show(session);

  expect(document.querySelectorAll('[data-work-fold]')).toHaveLength(2);
  const first = screen.getByRole('button', { name: '1 thinking round · 1 file read' });
  const second = screen.getByRole('button', { name: '1 thinking round · 1 command' });
  expect(first.getAttribute('aria-expanded')).toBe('false');
  expect(screen.getByText('Also do this')).toBeTruthy();

  fireEvent.click(first);
  expect(first.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByRole('button', { name: 'Thought · First thought' })).toBeTruthy();
  expect(second.getAttribute('aria-expanded')).toBe('false');
});

it('keeps the fold open by default in detail view modes', () => {
  const session = emptySession(meta);
  session.loaded = true;
  replay(
    session,
    [
      { role: 'user', content: 'Check the file' },
      {
        role: 'assistant',
        content: [{ type: 'thinking', thinking: 'Plan the change' }, readCall('read-1', 'src/a.ts')],
      },
      result('read-1', 'read'),
      { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
    ],
    'verbose',
  );
  show(session, 'verbose');

  const button = screen.getByRole('button', { name: '1 thinking round · 1 file read' });
  expect(button.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByTitle('Read a.ts')).toBeTruthy();
});

it('folds background task starts and finishes with the following reply', () => {
  const session = emptySession(meta);
  session.loaded = true;
  replay(
    session,
    [
      { role: 'user', content: 'Build it in the background' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Start the background build' },
          {
            type: 'toolCall',
            id: 'bg-1',
            name: 'pidesk_task',
            arguments: { description: 'Build', prompt: 'Run the build', run_in_background: true },
          },
        ],
      },
      {
        role: 'toolResult',
        toolCallId: 'bg-1',
        toolName: 'pidesk_task',
        content: [{ type: 'text', text: 'Started in the background' }],
        details: { background: true },
      },
      { role: 'assistant', content: [{ type: 'text', text: 'Build is running.' }] },
      taskNotice('bg-1', 'Build'),
      { role: 'assistant', content: [{ type: 'text', text: 'Build finished.' }] },
    ],
    'normal',
  );
  show(session);

  expect(document.querySelectorAll('[data-work-fold]')).toHaveLength(2);
  const started = screen.getByRole('button', { name: '1 thinking round · 1 background task started' });
  const finished = screen.getByRole('button', { name: '1 background task finished' });
  expect(started.getAttribute('aria-expanded')).toBe('false');
  expect(finished.getAttribute('aria-expanded')).toBe('false');
  expect(screen.getByText('Build is running.')).toBeTruthy();
  expect(screen.getByText('Build finished.')).toBeTruthy();
  expect(screen.queryByText('Background task finished: Build')).toBeNull();

  fireEvent.click(finished);
  expect(screen.getByText('Background task finished: Build')).toBeTruthy();
});

it('folds work before a question card and keeps the fold toggle working', () => {
  const session = emptySession(meta);
  session.loaded = true;
  replay(
    session,
    [
      { role: 'user', content: 'Ask me' },
      {
        role: 'assistant',
        content: [{ type: 'thinking', thinking: 'Check first' }, runCall('bash-1', 'npm test')],
      },
      result('bash-1', 'bash'),
    ],
    'normal',
    true,
  );
  addUiRequest(
    session,
    {
      id: 'q-1',
      kind: 'questions',
      toolCallId: 'ask-1',
      title: 'Which one?',
      questions: [
        { question: 'Which one?', header: 'Choice', multiSelect: false, options: [{ label: 'A' }, { label: 'B' }] },
      ],
    },
    'normal',
  );
  show(session);

  const button = screen.getByRole('button', { name: '1 thinking round · 1 command' });
  expect(button.getAttribute('aria-expanded')).toBe('false');
  expect(session.items.some((item) => item.kind === 'ask')).toBe(true);
  fireEvent.click(button);
  expect(button.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByRole('button', { name: 'Thought · Check first' })).toBeTruthy();
});

it('folds work before an approval card', () => {
  const session = emptySession(meta);
  session.loaded = true;
  replay(
    session,
    [
      { role: 'user', content: 'Write it' },
      {
        role: 'assistant',
        content: [{ type: 'thinking', thinking: 'Need permission' }, readCall('read-1', 'src/a.ts')],
      },
      result('read-1', 'read'),
    ],
    'normal',
    true,
  );
  addUiRequest(session, { id: 'p-1', kind: 'permission', toolCallId: 'write-1', title: 'Write src/a.ts' }, 'normal');
  show(session);

  const button = screen.getByRole('button', { name: '1 thinking round · 1 file read' });
  expect(button.getAttribute('aria-expanded')).toBe('false');
  expect(screen.getByText('Write src/a.ts')).toBeTruthy();
});

it('folds work when the user stops the turn', () => {
  const session = emptySession({ ...meta });
  session.loaded = true;
  applyPiEvent(session, { type: 'agent_start' }, 'normal');
  applyPiEvent(session, { type: 'message_start', message: { role: 'assistant' } }, 'normal');
  applyPiEvent(session, { type: 'message_update', assistantMessageEvent: { type: 'thinking_start' } }, 'normal');
  applyPiEvent(
    session,
    { type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'Inspecting before stopping' } },
    'normal',
  );
  applyPiEvent(
    session,
    { type: 'tool_execution_start', toolCallId: 'bash-1', toolName: 'bash', args: { command: 'npm test' } },
    'normal',
  );
  applyPiEvent(
    session,
    { type: 'tool_execution_end', toolCallId: 'bash-1', toolName: 'bash', result: { content: 'out' } },
    'normal',
  );
  applyPiEvent(
    session,
    {
      type: 'message_end',
      message: { role: 'assistant', content: [], stopReason: 'aborted', usage: { output: 10 } },
    },
    'normal',
  );
  settle(session, true, 'normal');
  show(session);

  const button = screen.getByRole('button', { name: '1 thinking round · 1 command' });
  expect(button.getAttribute('aria-expanded')).toBe('false');
  expect(screen.getByText('Interrupted · tell Pi-studio what to do next')).toBeTruthy();
  fireEvent.click(button);
  expect(button.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByRole('button', { name: 'Thought · Inspecting before stopping' })).toBeTruthy();
});

it('folds work for a turned stopped before it was reloaded', () => {
  const session = emptySession({ ...meta });
  session.loaded = true;
  replay(
    session,
    [
      { role: 'user', content: 'Stop' },
      {
        role: 'assistant',
        stopReason: 'aborted',
        content: [{ type: 'thinking', thinking: 'Work before stopping' }, readCall('read-1', 'src/a.ts')],
      },
      result('read-1', 'read'),
    ],
    'normal',
  );
  show(session);

  expect(screen.getByRole('button', { name: '1 thinking round · 1 file read' })).toBeTruthy();
});

it('keeps a trailing background task notice visible without a following reply', () => {
  const session = emptySession(meta);
  session.loaded = true;
  replay(
    session,
    [
      { role: 'user', content: 'Build it' },
      { role: 'assistant', content: [{ type: 'text', text: 'Started.' }] },
      taskNotice('bg-1', 'Build'),
    ],
    'normal',
  );
  show(session);

  expect(screen.getByText('Background task finished: Build')).toBeTruthy();
});
