import type { Item, WorkFoldEntry, WorkFoldItem } from '@/store/types';

/**
 * A display layer sitting above one round of work. Everything that the model thought, ran or read
 * before an assistant text block, plus background task start/end notices, belongs to that text's
 * fold; the transcript never stores the fold itself, it is rebuilt from the transcript items.
 */

export interface WorkFoldCounts {
  thoughts: number;
  commands: number;
  readFiles: number;
  tasksStarted: number;
  tasksFinished: number;
}

export type WorkFoldCache = Map<string, WorkFoldItem>;

/** Counts shown in the summary row. Empty thoughts are ignored, matching what GroupItem renders. */
export function workFoldCounts(entries: readonly WorkFoldEntry[]): WorkFoldCounts {
  let thoughts = 0;
  let commands = 0;
  const files = new Set<string>();
  const started = new Set<string>();
  const finished = new Set<string>();
  for (const entry of entries) {
    if (entry.kind === 'taskEvent') {
      const task = entry.task;
      if (!task) continue;
      const id = task.id ?? entry.key;
      if (task.state === 'running') started.add(id);
      else finished.add(id);
      continue;
    }
    thoughts += entry.thoughts.filter((step) => step.text || !step.done).length;
    for (const tool of entry.tools) {
      // The tool call that starts a background task stays in the transcript after it returns.
      if (tool.bg) started.add(tool.id);
      if (tool.kind === 'bash') commands += 1;
      else if (tool.kind === 'read') files.add(tool.path ?? '');
    }
  }
  return {
    thoughts,
    commands,
    readFiles: files.size,
    tasksStarted: started.size,
    tasksFinished: finished.size,
  };
}

const visibleWork = (entries: readonly WorkFoldEntry[]) =>
  entries.some((entry) =>
    entry.kind === 'taskEvent'
      ? Boolean(entry.task)
      : entry.tools.length > 0 || entry.thoughts.some((step) => step.text || !step.done),
  );

/**
 * Items that end a stretch of work and stay visible: replies, user messages, prompts waiting for
 * the user (questions, approvals, plans, suggestions), status notes, and a turn the user stopped.
 */
function foldBoundary(item: Item): { key: string; workOpen?: boolean } | undefined {
  if (item.kind === 'user') return item;
  if (item.kind === 'text') return item.text ? item : undefined;
  if (
    item.kind === 'ask' ||
    item.kind === 'perm' ||
    item.kind === 'plan' ||
    item.kind === 'suggest' ||
    item.kind === 'note'
  )
    return item;
  if (item.kind === 'foot' && item.aborted) return item;
  return undefined;
}

function sameEntries(cached: WorkFoldItem, entries: readonly WorkFoldEntry[]) {
  return cached.entries.length === entries.length && cached.entries.every((entry, index) => entry === entries[index]);
}

/**
 * Replace each run of tool groups and background task notices followed by assistant text or a user
 * message inserted mid-turn with one display-only fold.
 *
 * The fold keys and nested group references are cached by the following item, so streaming deltas
 * and unrelated transcript rows do not remount existing folds. A foot summary that precedes a
 * mid-turn user message stays outside its fold. The cache is updated in place; callers keep one map
 * per transcript.
 */
export function foldWorkItems(
  items: readonly Item[],
  expandedByDefault: boolean,
  cache: WorkFoldCache = new Map(),
): Item[] {
  const result: Item[] = [];
  const used = new Set<string>();
  let entries: WorkFoldEntry[] = [];

  const flushEntries = () => {
    if (!entries.length) return;
    result.push(...entries);
    entries = [];
  };

  const pushFold = (boundary: { key: string; workOpen?: boolean }) => {
    const folded = entries;
    const key = `workFold:${boundary.key}`;
    const open = boundary.workOpen ?? expandedByDefault;
    const cached = cache.get(key);
    const fold: WorkFoldItem =
      cached && sameEntries(cached, folded) && cached.open === open
        ? cached
        : {
            kind: 'workFold',
            key,
            textKey: boundary.key,
            entries: folded,
            open,
            ...workFoldCounts(folded),
          };
    cache.set(key, fold);
    used.add(key);
    result.push(fold);
    entries = [];
  };

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item.kind === 'group') {
      entries.push(item);
      continue;
    }
    // Only task state changes can participate in the fold; plain notifications keep their card.
    if (item.kind === 'taskEvent' && item.task) {
      entries.push(item);
      continue;
    }
    // History puts a turn's foot summary before the next user message, including one inserted
    // while this turn was still running. Fold the work before that foot, leaving the foot visible.
    const next = items[i + 1];
    if (item.kind === 'foot' && next?.kind === 'user' && entries.length && visibleWork(entries)) {
      pushFold(next);
      result.push(item);
      continue;
    }
    const boundary = foldBoundary(item);
    if (boundary && entries.length && visibleWork(entries)) {
      pushFold(boundary);
      result.push(item);
      continue;
    }
    flushEntries();
    result.push(item);
  }
  flushEntries();

  for (const key of cache.keys()) if (!used.has(key)) cache.delete(key);
  return result;
}
