// Helpers that read what compaction and idle context rebuilds hid from a pi session's
// model context, without deleting anything from the session file.
import {
  buildSessionProjection,
  getLatestCompactionEntry,
  sessionEntryToContextMessages,
  type SessionEntry,
  type SessionManager,
} from '@earendil-works/pi-coding-agent';
import type { AgentMessage } from '@shared/protocol';
import { HANDOFF_CUSTOM_TYPE } from '@shared/idle-reset';

/** Messages the latest compaction summarized away: still in the session entries, no longer in the model's context. */
export function compactedMessages(manager: SessionManager): AgentMessage[] {
  const branch = manager.getBranch();
  const latest = getLatestCompactionEntry(branch);
  if (!latest) return [];
  const at = branch.findIndex((entry) => entry.id === latest.id);
  const kept = branch.findIndex((entry) => entry.id === latest.firstKeptEntryId);
  // Everything before the kept tail, and never the summary itself: it is the card the transcript shows.
  const end = kept >= 0 && (at < 0 || kept < at) ? kept : at;
  if (end < 0) return [];
  // SAFETY: the protocol reads a subset of SDK messages; their content blocks are structured-cloneable.
  return branch.slice(0, end).flatMap((entry) => sessionEntryToContextMessages(entry)) as unknown as AgentMessage[];
}

/**
 * Drops everything above the newest handoff card from the model's context — the whole effect of a
 * rebuild. Append-only: the messages stay in the session file and behind the card.
 */
export function dropContextAbove(manager: SessionManager): void {
  // The projection is what the model would see: it already excludes what an earlier rebuild dropped.
  const { entries } = manager.buildSessionProjection();
  const isCard = (entry: { type: string; customType?: string }) =>
    entry.type === 'custom_message' && entry.customType === HANDOFF_CUSTOM_TYPE;
  const newest = entries.filter((item) => isCard(item.sourceEntry)).at(-1)?.sourceEntry.id;
  for (const { sourceEntry } of entries) {
    if (isCard(sourceEntry) && sourceEntry.id === newest) continue;
    // pi only lets user/assistant/toolResult messages and custom messages be context-edited; system
    // messages are not editable (and must stay: they carry the leading prompt and its sections).
    const editable =
      sourceEntry.type === 'custom_message' ||
      (sourceEntry.type === 'message' &&
        (sourceEntry.message.role === 'user' ||
          sourceEntry.message.role === 'assistant' ||
          sourceEntry.message.role === 'toolResult'));
    if (editable) manager.appendContextEdit(sourceEntry.id, null);
  }
}

/**
 * Messages an idle rebuild took out of the model's context: the ones the newest handoff card stands
 * in for. They stay in the session file, so the transcript can show them again on demand.
 */
export function omittedMessages(manager: SessionManager): AgentMessage[] {
  const branch = manager.getBranch();
  const cards = branch.filter((entry) => entry.type === 'custom_message' && entry.customType === HANDOFF_CUSTOM_TYPE);
  const newest = cards.at(-1);
  if (!newest) return [];
  const omitted = new Set<string>();
  for (const entry of branch)
    if (entry.type === 'context_edit' && entry.replacement === null) omitted.add(entry.targetId);
  if (!omitted.size) return [];
  // Only after the previous rebuild's card: what that one replaced belongs behind it, not behind this one.
  const previous = cards.at(-2);
  const from = previous ? branch.indexOf(previous) : 0;
  // SAFETY: the protocol reads a subset of SDK messages; their content blocks are structured-cloneable.
  return branch
    .slice(from, branch.indexOf(newest))
    .filter((entry) => omitted.has(entry.id))
    .flatMap((entry) => sessionEntryToContextMessages(entry)) as unknown as AgentMessage[];
}

/**
 * The branch as the transcript should read it: messages an idle rebuild removed from the model's
 * context stay visible, so the reader never loses the conversation. Null context edits are skipped
 * while building the display projection; pi's own compactions still apply.
 */
export function displayProjection(manager: SessionManager): {
  projection: ReturnType<SessionManager['buildSessionProjection']>;
  omitted: Set<string>;
} {
  const branch = manager.getBranch();
  const omitted = new Set<string>();
  for (const entry of branch)
    if (entry.type === 'context_edit' && entry.replacement === null) omitted.add(entry.targetId);
  if (!omitted.size) return { projection: manager.buildSessionProjection(), omitted };
  const isDrop = (entry: SessionEntry) => entry.type === 'context_edit' && entry.replacement === null;
  const parents = new Map(branch.map((entry) => [entry.id, entry.parentId]));
  const kept = branch.filter((entry) => !isDrop(entry));
  const keptIds = new Set(kept.map((entry) => entry.id));
  const entries = kept.map((entry) => {
    let parentId = entry.parentId;
    while (parentId && !keptIds.has(parentId)) parentId = parents.get(parentId) ?? null;
    return parentId === entry.parentId ? entry : { ...entry, parentId };
  });
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  return {
    projection: buildSessionProjection(entries, entries.at(-1)?.id ?? null, byId),
    omitted,
  };
}
