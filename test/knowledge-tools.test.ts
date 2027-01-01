import { describe, expect, it, vi } from 'vitest';
import { createKnowledgeExtension, type KnowledgeToolHost } from '../src/agent/knowledge/tools';
import type { KnowledgeBase } from '../src/shared/knowledge';
import { tr } from '../src/shared/i18n/runtime';

const base = (over: Partial<KnowledgeBase> = {}): KnowledgeBase => ({
  id: 'kb_1',
  name: 'Handbook',
  sources: [],
  excluded: [],
  createdAt: 1,
  updatedAt: 1,
  lastIndexedAt: 1000,
  fileCount: 2,
  chunkCount: 5,
  model: 'model',
  dim: 1024,
  settings: { chunkSize: 1024, chunkOverlap: 200, topK: 6, minScore: 0 },
  agentAccess: 'read',
  ...over,
});

type Tool = { execute: (id: string, params: Record<string, unknown>) => Promise<Record<string, any>> };

function tools(host: KnowledgeToolHost) {
  const registered = new Map<string, Tool>();
  const pi = { registerTool: (tool: Tool & { name: string }) => registered.set(tool.name, tool) };
  createKnowledgeExtension(host)(pi as never);
  return (name: string, params: Record<string, unknown>) => registered.get(name)!.execute('call-1', params);
}

const host = (over: Partial<KnowledgeToolHost> = {}): KnowledgeToolHost => ({
  list: () => [base()],
  selected: () => ['kb_1'],
  search: async () => [],
  kind: () => 'code',
  write: async () => ({ path: 'a.md', created: true, indexed: false }),
  remove: async () => ({ path: 'a.md' }),
  ...over,
});

describe('knowledge tools', () => {
  it('rejects an unknown base name instead of widening the search to every attached base', async () => {
    const search = vi.fn<KnowledgeToolHost['search']>(async () => []);
    const call = tools(host({ search }));
    const result = await call('pidesk_kb_search', { query: 'anything', base: 'Other' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(tr('ag.kbBaseNotFound', { base: 'Other' }));
    expect(search).not.toHaveBeenCalled();
  });

  it('narrows by base name or id only within the attached bases', async () => {
    const search = vi.fn<KnowledgeToolHost['search']>(async () => []);
    const other = base({ id: 'kb_2', name: 'Other' });
    const call = tools(host({ list: () => [base(), other], selected: () => ['kb_1', 'kb_2'], search }));
    await call('pidesk_kb_search', { query: 'q', base: 'Other' });
    expect(search).toHaveBeenLastCalledWith(['kb_2'], 'q', expect.anything());
    await call('pidesk_kb_search', { query: 'q', base: 'kb_1' });
    expect(search).toHaveBeenLastCalledWith(['kb_1'], 'q', expect.anything());
  });

  it('lists what each attached base holds and whether agents may change it', async () => {
    const call = tools(
      host({
        list: () => [
          base({ agentAccess: 'write', lastIndexedAt: null }),
          base({ id: 'kb_2', name: 'Notes', lastIndexedAt: null }),
        ],
        selected: () => ['kb_1', 'kb_2'],
      }),
    );
    const code = await call('pidesk_kb_list', {});
    expect(code.content[0].text).toContain('Handbook: 5 chunks from 2 files, not indexed yet');
    expect(code.content[0].text).toContain('you may add or replace files');
    expect(code.content[0].text).toContain('Notes: 5 chunks from 2 files, not indexed yet, read-only for agents');

    const chat = await tools(
      host({ kind: () => 'chat', list: () => [base({ agentAccess: 'write', lastIndexedAt: null })] }),
    )('pidesk_kb_list', {});
    expect(chat.content[0].text).toContain('read-only for agents');
  });

  it('refuses writes and deletes without the write switch and in Chat', async () => {
    const write = vi.fn<KnowledgeToolHost['write']>(async () => ({ path: 'a.md', created: true, indexed: false }));
    const remove = vi.fn<KnowledgeToolHost['remove']>(async () => ({ path: 'a.md' }));
    const readOnly = tools(host({ write, remove }));
    const refusedWrite = await readOnly('pidesk_kb_write', { base: 'Handbook', path: 'a.md', content: 'x' });
    expect(refusedWrite.isError).toBe(true);
    expect(refusedWrite.content[0].text).toBe(tr('ag.kbNotWritable', { base: 'Handbook' }));
    const refusedDelete = await readOnly('pidesk_kb_delete', { base: 'Handbook', path: 'a.md' });
    expect(refusedDelete.content[0].text).toBe(tr('ag.kbNotWritable', { base: 'Handbook' }));
    expect(write).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();

    const chat = tools(host({ kind: () => 'chat', list: () => [base({ agentAccess: 'write' })] }));
    expect((await chat('pidesk_kb_write', { base: 'Handbook', path: 'a.md', content: 'x' })).content[0].text).toBe(
      tr('ag.chatReadOnly'),
    );
  });
});
