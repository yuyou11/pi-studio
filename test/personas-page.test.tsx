// @vitest-environment jsdom
import { invoke } from './renderer-dom';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { PersonasPage } from '@/personas/PersonasPage';
import { TooltipProvider } from '@/components/ui/tooltip';
import { systemPersona } from '@shared/personas';

it('shows the built-in system persona as read-only and without delete', async () => {
  invoke.mockImplementation(async (channel) => {
    if (channel === 'personas:list') return [systemPersona()];
    return null;
  });
  render(
    <TooltipProvider>
      <PersonasPage />
    </TooltipProvider>,
  );
  const card = await screen.findByRole('button', { name: 'Pi-studio系统助手' });
  expect(card.textContent).toContain('语音识别模型');

  fireEvent.contextMenu(card);
  expect(await screen.findByRole('menuitem', { name: 'View' })).toBeTruthy();
  expect(screen.queryByRole('menuitem', { name: 'Delete' })).toBeNull();
  fireEvent.keyDown(document, { key: 'Escape' });

  fireEvent.click(card);
  expect(
    await screen.findByText('Provided by Pi-studio. You can use it for a session, but it cannot be edited or deleted.'),
  ).toBeTruthy();
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Name' }).readOnly).toBe(true);
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: /^Description/ }).readOnly).toBe(true);
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Simulated identity' }).readOnly).toBe(true);
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  expect(screen.getAllByRole('button', { name: 'Close' }).length).toBeGreaterThan(0);
  await waitFor(() => expect(screen.queryByRole('menuitem', { name: 'Delete' })).toBeNull());
});

const customPersona = (id: string, name: string) => ({
  id,
  name,
  description: 'A custom helper.',
  identity: 'Helps carefully.',
  personality: '',
  background: '',
  requirements: '',
  replaceIdentity: false,
  cover: null,
  createdAt: 1,
  updatedAt: 1,
});

it('drags a persona card into a team and saves the new member list', async () => {
  const lead = customPersona('persona-lead', 'Lead');
  const member = customPersona('persona-member', 'Member');
  const team = {
    id: 'team-lab',
    name: 'Lab',
    leadId: lead.id,
    memberIds: [lead.id],
    hideMembers: false,
    createdAt: 1,
    updatedAt: 1,
  };
  invoke.mockImplementation(async (channel) => {
    if (channel === 'personas:list') return [systemPersona(), lead, member];
    if (channel === 'personas:teams') return [team];
    return null;
  });
  render(
    <TooltipProvider>
      <PersonasPage />
    </TooltipProvider>,
  );
  const card = await screen.findByRole('button', { name: 'Member' });
  const region = await screen.findByRole('region', { name: 'Lab' });
  const data = new Map<string, string>();
  const dataTransfer = {
    setData: (type: string, value: string) => void data.set(type, value),
    getData: (type: string) => data.get(type) ?? '',
    clearData: () => data.clear(),
    setDragImage: () => {},
    types: [] as string[],
    files: [] as File[],
    items: [] as DataTransferItem[],
    effectAllowed: 'all',
    dropEffect: 'none',
  };
  fireEvent.dragStart(card, { dataTransfer });
  fireEvent.dragOver(region, { dataTransfer });
  expect(await screen.findByText('Drop here to add to the team')).toBeTruthy();
  fireEvent.drop(region, { dataTransfer });
  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith(
      'personas:saveTeam',
      expect.objectContaining({ id: 'team-lab', leadId: lead.id, memberIds: [lead.id, member.id] }),
    ),
  );
});

it('creates a persona directly inside a team and adds it to the team', async () => {
  const lead = customPersona('persona-lead', 'Lead');
  const team = {
    id: 'team-lab',
    name: 'Lab',
    leadId: lead.id,
    memberIds: [lead.id],
    hideMembers: false,
    createdAt: 1,
    updatedAt: 1,
  };
  invoke.mockImplementation(async (channel: string, payload: any) => {
    if (channel === 'personas:list') return [systemPersona(), lead];
    if (channel === 'personas:teams') return [team];
    if (channel === 'personas:save') {
      return { ...payload, cover: null, createdAt: 2, updatedAt: 2 };
    }
    if (channel === 'personas:saveTeam') return payload;
    return null;
  });
  render(
    <TooltipProvider>
      <PersonasPage />
    </TooltipProvider>,
  );
  const region = await screen.findByRole('region', { name: 'Lab' });
  fireEvent.click(within(region).getByRole('button', { name: 'New persona here' }));
  const name = await screen.findByRole('textbox', { name: 'Name' });
  fireEvent.change(name, { target: { value: 'Inside' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith('personas:save', expect.objectContaining({ name: 'Inside' })),
  );
  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith(
      'personas:saveTeam',
      expect.objectContaining({ id: 'team-lab', memberIds: [lead.id, expect.any(String)] }),
    ),
  );
});

it('toggles hiding the non-lead members from the conversation persona pickers', async () => {
  const lead = customPersona('persona-lead', 'Lead');
  const team = {
    id: 'team-lab',
    name: 'Lab',
    leadId: lead.id,
    memberIds: [lead.id],
    hideMembers: false,
    createdAt: 1,
    updatedAt: 1,
  };
  invoke.mockImplementation(async (channel: string, payload: any) => {
    if (channel === 'personas:list') return [systemPersona(), lead];
    if (channel === 'personas:teams') return [team];
    if (channel === 'personas:saveTeam') return payload;
    return null;
  });
  render(
    <TooltipProvider>
      <PersonasPage />
    </TooltipProvider>,
  );
  const region = await screen.findByRole('region', { name: 'Lab' });
  const toggle = within(region).getByRole('switch', { name: 'Hide other members in chats' });
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  fireEvent.click(toggle);
  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith(
      'personas:saveTeam',
      expect.objectContaining({ id: 'team-lab', hideMembers: true }),
    ),
  );
});

it("keeps a team's members in one horizontal row with a fade and expands the hidden ones downward", async () => {
  const lead = customPersona('persona-lead', 'Lead');
  const member = customPersona('persona-member', 'Member');
  const team = {
    id: 'team-lab',
    name: 'Lab',
    leadId: lead.id,
    memberIds: [lead.id, member.id],
    hideMembers: false,
    createdAt: 1,
    updatedAt: 1,
  };
  invoke.mockImplementation(async (channel) => {
    if (channel === 'personas:list') return [systemPersona(), lead, member];
    if (channel === 'personas:teams') return [team];
    return null;
  });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const width = this.parentElement?.hasAttribute('data-persona-members-row') ? 176 : 0;
    return {
      width,
      height: 56,
      top: 0,
      left: 0,
      right: width,
      bottom: 56,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect;
  });
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute('data-persona-members-row') ? 260 : 0;
  });
  render(
    <TooltipProvider>
      <PersonasPage />
    </TooltipProvider>,
  );
  const region = await screen.findByRole('region', { name: 'Lab' });
  const expand = await within(region).findByRole('button', { name: 'Show all' });
  const row = region.querySelector('[data-persona-members-row]') as HTMLElement;
  expect(row.children.length).toBe(2);
  expect(row.className).toContain('flex-nowrap');
  expect(row.className).toContain('persona-team-members-fade');
  expect(expand.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(expand);
  expect(row.className).toContain('flex-wrap');
  expect(row.className).not.toContain('persona-team-members-fade');
  expect(within(region).getByRole('button', { name: 'Collapse' }).getAttribute('aria-expanded')).toBe('true');
});

it('sets hideMembers while creating a team', async () => {
  const lead = customPersona('persona-lead', 'Lead');
  invoke.mockImplementation(async (channel: string, payload: any) => {
    if (channel === 'personas:list') return [systemPersona(), lead];
    if (channel === 'personas:teams') return [];
    if (channel === 'personas:saveTeam') return payload;
    return null;
  });
  render(
    <TooltipProvider>
      <PersonasPage />
    </TooltipProvider>,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'New team' }));
  fireEvent.change(await screen.findByRole('textbox', { name: 'Team name' }), { target: { value: 'Squad' } });
  const toggle = screen.getByRole('switch', { name: 'Hide other members in chats' });
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  fireEvent.click(toggle);
  fireEvent.click(screen.getByRole('button', { name: 'Create team' }));
  await waitFor(() =>
    expect(invoke).toHaveBeenCalledWith(
      'personas:saveTeam',
      expect.objectContaining({ name: 'Squad', hideMembers: true }),
    ),
  );
});
