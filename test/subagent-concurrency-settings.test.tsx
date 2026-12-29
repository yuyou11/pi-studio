// @vitest-environment jsdom
import { invoke } from './renderer-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it } from 'vitest';

const { SettingsApp } = await import('../src/renderer/src/settings/SettingsApp');
const { TooltipProvider } = await import('../src/renderer/src/components/ui/tooltip');

it('edits the subagent concurrency cap in Settings → General', async () => {
  const url = location.href;
  history.replaceState(null, '', '#general');
  let current = 4;
  invoke.mockImplementation(async (channel, patch) => {
    if (channel === 'settings:get') return { locale: 'en', subagentConcurrency: current };
    if (channel === 'settings:set') {
      current = (patch as { subagentConcurrency?: number }).subagentConcurrency ?? current;
      return { locale: 'en', subagentConcurrency: current };
    }
    if (channel === 'app:info') return null;
    if (channel === 'web:get') return null;
    return [];
  });
  const { unmount } = render(
    <TooltipProvider>
      <SettingsApp />
    </TooltipProvider>,
  );
  try {
    await waitFor(() => expect(screen.getByRole('heading', { name: 'General' })).toBeTruthy());
    const general = screen.getByRole('button', { name: 'General' });
    fireEvent.click(general.closest('li')!.querySelector('button')!);
    const input = await screen.findByRole<HTMLInputElement>('spinbutton', { name: 'Concurrent subagents' });
    expect(input.value).toBe('4');

    fireEvent.change(input, { target: { value: '2' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(invoke).toHaveBeenLastCalledWith('settings:set', { subagentConcurrency: 2 }));
    expect(input.value).toBe('2');
  } finally {
    unmount();
    history.replaceState(null, '', url);
  }
});
