// @vitest-environment jsdom
import { invoke } from './renderer-dom';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { FileDropZone } from '@/components/composer/FileDropZone';
import { drafts, getDraft, sessionDraftKey, useDrafts } from '@/store/drafts';

const key = sessionDraftKey('file-drop');
const drag = (types: string[], files: File[] = []) => ({
  types,
  files,
  items: [],
  dropEffect: '',
  effectAllowed: 'all',
});
const overlay = () => screen.getByTestId('file-drop-overlay');

beforeEach(() => {
  useDrafts.setState({ drafts: {}, active: null });
  drafts.activate(key);
  window.piDesktop.getPathForFile = () => '/tmp/notes.txt';
});

it('shows the overlay for file drags over the whole pane and ignores other drags', () => {
  render(
    <FileDropZone>
      <div>
        <span>conversation</span>
      </div>
    </FileDropZone>,
  );
  const target = screen.getByText('conversation');

  fireEvent.dragEnter(target, { dataTransfer: drag(['text/plain']) });
  expect(overlay().hasAttribute('data-open')).toBe(false);

  fireEvent.dragEnter(target, { dataTransfer: drag(['Files']) });
  expect(overlay().hasAttribute('data-open')).toBe(true);

  fireEvent.dragLeave(target, { dataTransfer: drag(['Files']) });
  expect(overlay().hasAttribute('data-open')).toBe(false);
});

it('imports a file dropped on any child into the active draft', async () => {
  invoke.mockImplementation(async (channel) =>
    channel === 'attachments:import'
      ? {
          attachments: [
            {
              id: 'a1',
              kind: 'file' as const,
              name: 'notes.txt',
              mimeType: 'text/plain',
              size: 5,
              path: '/tmp/notes.txt',
            },
          ],
        }
      : null,
  );
  const file = new File(['hello'], 'notes.txt', { type: 'text/plain' });
  render(
    <FileDropZone>
      <section>
        <button>inside</button>
      </section>
    </FileDropZone>,
  );
  const target = screen.getByRole('button', { name: 'inside' });

  fireEvent.dragOver(target, { dataTransfer: drag(['Files'], [file]) });
  expect(overlay().getAttribute('data-open')).toBe('');

  fireEvent.drop(target, { dataTransfer: drag(['Files'], [file]) });
  expect(overlay().hasAttribute('data-open')).toBe(false);

  await waitFor(() => expect(getDraft(key).attachments).toHaveLength(1));
  expect(invoke).toHaveBeenCalledWith('attachments:import', [{ path: '/tmp/notes.txt' }]);
});

it('does not accept files when the drop zone is disabled', () => {
  render(
    <FileDropZone enabled={false}>
      <div>page</div>
    </FileDropZone>,
  );
  const target = screen.getByText('page');
  const file = new File(['hello'], 'notes.txt', { type: 'text/plain' });

  fireEvent.dragOver(target, { dataTransfer: drag(['Files'], [file]) });
  expect(overlay().hasAttribute('data-open')).toBe(false);
  fireEvent.drop(target, { dataTransfer: drag(['Files'], [file]) });
  expect(invoke).not.toHaveBeenCalled();
});

it('warms the glass before a drag and clears the warm-up state', () => {
  vi.useFakeTimers();
  try {
    render(
      <FileDropZone>
        <div>conversation</div>
      </FileDropZone>,
    );
    act(() => vi.advanceTimersByTime(300));
    expect(overlay().getAttribute('data-warm')).toBe('');
    act(() => vi.advanceTimersByTime(50));
    expect(overlay().getAttribute('data-warm')).toBe('off');
    act(() => vi.advanceTimersByTime(50));
    expect(overlay().hasAttribute('data-warm')).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});
