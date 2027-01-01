// The pet's mood reducer. Kept free of React and the DOM so the state rules can be tested on
// their own: a pure function from the app's signals (what runs, what waits on the person, how
// turns ended, whether a file is being carried) to the activity the sprite shows.
//
// States, priority and timings follow Clawd on Desk's theme packs (the same schema the bundled
// packs use): error > notification > sweeping > attention > carrying = juggling > working >
// thinking > idle, with per-state `minDisplay` hold times, `autoReturn` caps and a short hold
// before a finished turn celebrates (so a next round starting at once is not a finish).
import type { PetActivity } from './anim';
import type { PetPack } from './packs';

/** A finished turn waits this long for a next round before it celebrates. */
export const DONE_HOLD_MS = 1500;
/** A lower working/juggling tier must hold this long before it steps down. */
export const TIER_HOLD_MS = 5000;

export const DEFAULT_MIN_DISPLAY: Readonly<Record<string, number>> = {
  attention: 5200,
  error: 4800,
  sweeping: 5600,
  notification: 3200,
  carrying: 3200,
  working: 1000,
  thinking: 1000,
};
export const DEFAULT_AUTO_RETURN: Readonly<Record<string, number>> = {
  attention: 5200,
  error: 4800,
  sweeping: 300_000,
  carrying: 3200,
};

export type PetEventKind = 'done' | 'error' | 'stopped';

/** A one-off alert from the app: a turn finished, failed, or was stopped. */
export interface PetEvent {
  kind: PetEventKind;
  sessionId?: string;
  at: number;
}

/** What the app reports right now, reduced into the pet's activity. */
export interface PetSignals {
  /** The session whose composer the pet stands on. */
  focusId?: string;
  /** That session is running a turn. */
  running: boolean;
  /** That session is compacting its context. */
  compacting: boolean;
  /** A permission/question card waits on the user. */
  waiting: boolean;
  stopping: boolean;
  /** That session's own pose (typing, reading, running, talking, thinking, idle). */
  activity: PetActivity;
  /** Subagents/background tasks running in this session. */
  subagents: number;
  /** Top-level sessions running now, this one included (drives the working tier). */
  runningSessions: number;
  runningIds: readonly string[];
  /** The composer is importing/preparing files for this session. */
  carrying: boolean;
}

export interface PetFlash {
  kind: 'attention' | 'error';
  until: number;
  /** The bonus attention strip chosen when this flash started (smile-hearts, thumbs-up…). */
  bonus?: string;
}

export interface HeldDone {
  sessionId?: string;
  at: number;
}

export interface PetMoodState {
  shown: PetActivity;
  tier: number;
  since: number;
  flash?: PetFlash;
  held: HeldDone[];
  compactSince?: number;
  lowerTier?: number;
  lowerSince?: number;
  /** When the reducer next needs to run (a timer ran out); undefined means wait for a signal. */
  next?: number;
}

export function initialPetMood(now: number): PetMoodState {
  return { shown: 'idle', tier: 0, since: now, held: [] };
}

/** The state priority shared by the packs; a higher one takes over at once, a lower one waits. */
export function petPriority(activity: PetActivity): number {
  switch (activity) {
    case 'error':
      return 8;
    case 'waiting':
      return 7;
    case 'sweeping':
      return 6;
    case 'attention':
    case 'done':
      return 5;
    case 'carrying':
    case 'juggling':
      return 4;
    case 'typing':
    case 'running':
    case 'reading':
    case 'talking':
    case 'working':
      return 3;
    case 'thinking':
      return 2;
    default:
      return 1;
  }
}

const WORKING: ReadonlySet<PetActivity> = new Set<PetActivity>(['typing', 'running', 'reading', 'talking', 'working']);

/** The timing key a pose uses: working poses share `working`, waiting is `notification`, done is `attention`. */
function timingKey(activity: PetActivity): string {
  if (WORKING.has(activity)) return 'working';
  if (activity === 'waiting') return 'notification';
  if (activity === 'done') return 'attention';
  return activity;
}

function packTimings(pack: PetPack | undefined) {
  const minDisplay = { ...DEFAULT_MIN_DISPLAY, ...pack?.timings?.minDisplay };
  const autoReturn: Record<string, number> = { ...DEFAULT_AUTO_RETURN, ...pack?.timings?.autoReturn };
  // A waiting request stays until handled: no automatic fold-back for notification.
  delete autoReturn.notification;
  return { minDisplay, autoReturn };
}

function attentionBonus(pack: PetPack | undefined, random: () => number): string | undefined {
  const bonus = pack?.bonus?.attention;
  if (!bonus || bonus.chance <= 0) return undefined;
  if (random() >= bonus.chance) return undefined;
  const anims = bonus.anims.filter((anim) => !pack?.animations || pack.animations[anim]);
  if (!anims.length) return undefined;
  return anims[Math.min(anims.length - 1, Math.floor(random() * anims.length))];
}

/** Reduce the app's signals and the events since the last run into the next mood. */
export function reducePetMood(
  prev: PetMoodState,
  signals: PetSignals,
  events: readonly PetEvent[],
  now: number,
  pack?: PetPack,
  random: () => number = Math.random,
): PetMoodState {
  const timings = packTimings(pack);
  const future: number[] = [];
  const at = (time: number | undefined) => {
    if (time !== undefined && time > now) future.push(time);
  };

  let flash = prev.flash && prev.flash.until > now ? prev.flash : undefined;
  const holdOf = (state: PetActivity) => {
    const key = timingKey(state);
    return timings.autoReturn[key] ?? timings.minDisplay[key] ?? 0;
  };
  const setFlash = (kind: 'attention' | 'error') => {
    if (flash && petPriority(flash.kind) > petPriority(kind)) return;
    flash = {
      kind,
      until: now + holdOf(kind),
      ...(kind === 'attention' ? { bonus: attentionBonus(pack, random) } : {}),
    };
  };

  let held = [...prev.held];
  for (const event of events) {
    if (event.kind === 'done') held.push({ sessionId: event.sessionId, at: event.at });
    else if (event.kind === 'stopped') {
      held = held.filter((entry) => (event.sessionId === undefined ? false : entry.sessionId !== event.sessionId));
    } else setFlash('error');
  }

  const isRunning = (sessionId: string | undefined) => {
    if (sessionId === undefined) return signals.running;
    if (signals.runningIds.includes(sessionId)) return true;
    return signals.focusId === sessionId && signals.running;
  };
  const waitingHeld: HeldDone[] = [];
  for (const entry of held) {
    // A new round started at once: not a finish.
    if (isRunning(entry.sessionId)) continue;
    const ripe = entry.at + DONE_HOLD_MS;
    if (ripe > now) {
      waitingHeld.push(entry);
      at(ripe);
      continue;
    }
    setFlash('attention');
  }
  held = waitingHeld;
  if (flash) at(flash.until);

  let compactSince: number | undefined;
  if (signals.compacting) {
    compactSince = prev.compactSince ?? now;
    const fold = timings.autoReturn.sweeping;
    if (fold !== undefined && fold > 0) {
      const end = compactSince + fold;
      if (end <= now) compactSince = undefined;
      else at(end);
    }
  }

  const candidates: { activity: PetActivity; tier: number }[] = [];
  if (flash?.kind === 'error') candidates.push({ activity: 'error', tier: 0 });
  if (signals.waiting) candidates.push({ activity: 'waiting', tier: 0 });
  if (compactSince !== undefined) candidates.push({ activity: 'sweeping', tier: 0 });
  if (flash?.kind === 'attention') candidates.push({ activity: 'attention', tier: 0 });
  if (signals.carrying) candidates.push({ activity: 'carrying', tier: 0 });
  if (signals.subagents > 0) {
    candidates.push({ activity: 'juggling', tier: Math.min(2, Math.max(1, Math.round(signals.subagents))) });
  }
  const workingTier = Math.min(3, Math.max(1, Math.round(signals.runningSessions)));
  const othersRunning = Math.max(0, signals.runningSessions - (signals.running ? 1 : 0));
  if (WORKING.has(signals.activity)) candidates.push({ activity: signals.activity, tier: workingTier });
  else if (othersRunning > 0) candidates.push({ activity: 'working', tier: workingTier });
  else if (signals.running && signals.activity === 'thinking') candidates.push({ activity: 'thinking', tier: 0 });

  candidates.sort((a, b) => petPriority(b.activity) - petPriority(a.activity));
  const target = candidates[0] ?? { activity: 'idle' as PetActivity, tier: 0 };

  const settle = (activity: PetActivity, tier: number, lower?: { tier: number; since: number }): PetMoodState => ({
    shown: activity,
    tier,
    since: activity === prev.shown ? prev.since : now,
    flash,
    held,
    compactSince,
    lowerTier: lower?.tier,
    lowerSince: lower?.since,
    next: future.length ? Math.min(...future) : undefined,
  });

  if (target.activity === prev.shown) {
    if (target.tier >= prev.tier) return settle(target.activity, target.tier);
    const lowerTier = target.tier;
    const lowerSince = prev.lowerTier === lowerTier ? (prev.lowerSince ?? now) : now;
    const end = lowerSince + TIER_HOLD_MS;
    if (end > now) {
      at(end);
      return settle(prev.shown, prev.tier, { tier: lowerTier, since: lowerSince });
    }
    return settle(target.activity, target.tier);
  }
  if (petPriority(target.activity) <= petPriority(prev.shown)) {
    const end = prev.since + (timings.minDisplay[timingKey(prev.shown)] ?? 0);
    if (end > now) {
      at(end);
      return settle(prev.shown, prev.tier);
    }
  }
  return settle(target.activity, target.tier);
}

/** True when two reducer results display the same thing and schedule the same next timer. */
export function samePetMood(a: PetMoodState, b: PetMoodState): boolean {
  return (
    a.shown === b.shown &&
    a.tier === b.tier &&
    a.since === b.since &&
    a.next === b.next &&
    a.compactSince === b.compactSince &&
    a.lowerTier === b.lowerTier &&
    a.lowerSince === b.lowerSince &&
    a.flash?.kind === b.flash?.kind &&
    a.flash?.until === b.flash?.until &&
    a.flash?.bonus === b.flash?.bonus &&
    a.held.length === b.held.length &&
    a.held.every((entry, index) => entry.sessionId === b.held[index]?.sessionId && entry.at === b.held[index]?.at)
  );
}
