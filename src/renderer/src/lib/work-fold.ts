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

function sameEntries(cached: WorkFoldItem, entries: readonly WorkFoldEntry[]) {
  return cached.entries.length === entries.length && cached.entries.every((entry, index) => entry === entries[index]);
}

/**
 * Replace each run of tool groups and background task notices followed by assistant text with one
 * display-only fold.
 *
 * The fold keys and nested group references are cached by the text item, so streaming deltas and
 * unrelated transcript rows do not remount existing folds. The cache is updated in place; callers
 * keep one map per transcript.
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

  for (const item of items) {
    if (item.kind === 'group') {
      entries.push(item);
      continue;
    }
    // Only task state changes can participate in the fold; plain notifications keep their card.
    if (item.kind === 'taskEvent' && item.task) {
      entries.push(item);
      continue;
    }
    if (item.kind === 'text' && item.text && entries.length && visibleWork(entries)) {
      const folded = entries;
      const key = `workFold:${item.key}`;
      const open = item.workOpen ?? expandedByDefault;
      const cached = cache.get(key);
      const fold: WorkFoldItem =
        cached && sameEntries(cached, folded) && cached.open === open
          ? cached
          : {
              kind: 'workFold',
              key,
              textKey: item.key,
              entries: folded,
              open,
              ...workFoldCounts(folded),
            };
      cache.set(key, fold);
      used.add(key);
      result.push(fold, item);
      entries = [];
      continue;
    }
    flushEntries();
    result.push(item);
  }
  flushEntries();

  for (const key of cache.keys()) if (!used.has(key)) cache.delete(key);
  return result;
}
