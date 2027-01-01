// Mapping a sprite pack onto the composer's moods, and stepping through one of its strips. Kept free
// of React and of the DOM so both can be tested without a renderer.
import type { PetAnim, PetPack } from './packs';

/** What the pet is doing right now; `Clawd`'s `Mood` is exactly this. */
export type PetActivity =
  | 'idle'
  | 'thinking'
  | 'typing'
  | 'running'
  | 'reading'
  | 'talking'
  /** Another session is running while this one is idle; tier picks the pack's "working" strip. */
  | 'working'
  | 'juggling'
  | 'sweeping'
  | 'waiting'
  | 'carrying'
  | 'done'
  | 'attention'
  | 'error';

/**
 * The strip each mood plays. The packs have no read pose, so reading borrows the "looking around" idle;
 * command runs get the conducting pose, and a reply that is streaming is the one that makes noise.
 * States a pack names itself (sweeping, carrying, attention) prefer its `states` map; the names below
 * are the shared fallbacks.
 */
export const ACTIVITY_ANIM: Record<PetActivity, string> = {
  idle: 'idle',
  thinking: 'thinking',
  typing: 'typing',
  running: 'conducting',
  reading: 'idle-look',
  talking: 'music',
  working: 'typing',
  juggling: 'music',
  sweeping: 'compacting',
  waiting: 'notification',
  carrying: 'carrying',
  done: 'happy',
  attention: 'happy',
  error: 'error',
};

/** Which half of the body was clicked; the pack plays its `tapLeft` / `tapRight` reaction once. */
export type TapSide = 'left' | 'right';

/** A one-shot poke; `n` changes on every click so clicking the same side again replays the strip. */
export interface PetTap {
  side: TapSide;
  n: number;
}

export interface PetPose {
  activity: PetActivity;
  /** How many things run at once: working tier (1–3) or juggling tier (1–2). */
  tier?: number;
  /** A one-off attention variation (smile-hearts, thumbs-up) chosen by the mood reducer. */
  bonus?: string;
  /** Strolling along the composer, so the pack's roam strip wins over the mood. */
  walking: boolean;
  /** Double-clicked: the pack's tickle reaction. */
  joy: boolean;
  /** Clicked on one half of the body: the pack's poke reaction for that side, played once. */
  tap?: TapSide;
  sleeping: boolean;
  /** Just woke up: play the waking strip once before going back to the mood. */
  waking: boolean;
}

/** The pack's strip for a state by its tier (highest `min` at or below `tier`). */
export function tierAnim(pack: PetPack, state: string, tier: number): string | undefined {
  const tiers = [...(pack.tiers?.[state] ?? [])].sort((a, b) => b.min - a.min);
  return tiers.find((entry) => entry.min <= tier)?.anim;
}

/** The strip for a level state, preferring the pack's own `states` naming. */
function stateAnim(pack: PetPack, state: string, fallback: string): string {
  const named = pack.states?.[state]?.[0];
  return named && pack.animations[named] ? named : fallback;
}

/** The strip the current activity maps to, before the pose's overrides (walk, poke, sleep…). */
export function activityAnim(pack: PetPack, pose: Pick<PetPose, 'activity' | 'tier' | 'bonus'>): string {
  const { activity, tier = 0 } = pose;
  if (activity === 'attention' || activity === 'done') {
    if (pose.bonus && pack.animations[pose.bonus]) return pose.bonus;
    return stateAnim(pack, 'attention', ACTIVITY_ANIM.attention);
  }
  if (activity === 'juggling') {
    return tierAnim(pack, 'juggling', Math.max(1, tier)) ?? stateAnim(pack, 'juggling', ACTIVITY_ANIM.juggling);
  }
  if (activity === 'sweeping') return stateAnim(pack, 'sweeping', ACTIVITY_ANIM.sweeping);
  if (activity === 'carrying') return stateAnim(pack, 'carrying', ACTIVITY_ANIM.carrying);
  if (activity === 'waiting') return stateAnim(pack, 'notification', ACTIVITY_ANIM.waiting);
  if (
    tier >= 2 &&
    (activity === 'typing' ||
      activity === 'running' ||
      activity === 'reading' ||
      activity === 'talking' ||
      activity === 'working')
  ) {
    const tiered = tierAnim(pack, 'working', tier);
    if (tiered && pack.animations[tiered]) return tiered;
  }
  return ACTIVITY_ANIM[activity] ?? 'idle';
}

/**
 * The strip to play right now. Anything a pack does not have falls back to `idle`.
 * A pack's drag reaction is used while the pet is held above the floor (cropped by its shadow), not
 * in the standing pose.
 */
export function poseAnim(pack: PetPack, pose: PetPose): string {
  const wanted = pose.joy
    ? pack.reactions.tickle
    : pose.waking
      ? 'waking'
      : pose.tap === 'left'
        ? pack.reactions.tapLeft
        : pose.tap === 'right'
          ? pack.reactions.tapRight
          : pose.sleeping
            ? 'sleeping'
            : pose.walking
              ? pack.roam.anim
              : activityAnim(pack, pose);
  return pack.animations[wanted] ? wanted : 'idle';
}

/**
 * How much of a pack's drag strip sits below the body (floor shadow), in canvas units. The strip is
 * cropped by this much while floating, so the body's own bottom — not the shadow — lands on the pet's
 * position, and switching to the floating pose does not move it.
 */
export function dragCropUnits(pack: PetPack): number {
  const anim = pack.animations[pack.reactions.drag];
  if (!anim) return 0;
  // Per-strip body box when the pack provides one; otherwise the pack baseline is the floor the body
  // stands on (whale-girl only defines hit boxes for her swim strip).
  const body = pack.hitBoxes?.byAnim?.[pack.reactions.drag];
  const bodyBottom = body ? body.y + body.h : pack.anchor.baseline;
  return Math.max(0, anim.box.y + anim.box.h - bodyBottom);
}

/** The strip's frame index `elapsed` ms in; non-looping strips hold their last frame. */
export function frameAt(anim: PetAnim, elapsed: number): number {
  if (!anim.frames.length) return 0;
  let t = Math.max(0, elapsed);
  const total = anim.frames.reduce((sum, f) => sum + f.ms, 0);
  if (anim.loop && total > 0) t %= total;
  let end = 0;
  for (const frame of anim.frames) {
    end += frame.ms;
    if (t < end) return frame.i;
  }
  return anim.frames.at(-1)!.i;
}

/** How long one pass through the strip takes, for callers that need to know when a one-shot ends. */
export const animDuration = (anim: PetAnim) => anim.frames.reduce((sum, f) => sum + f.ms, 0);

/**
 * Milliseconds until `frameAt` would return a different frame, or null when a one-shot has finished.
 * The sprite preview uses this to schedule one timer per frame instead of rendering every animation frame.
 */
export function nextFrameIn(anim: PetAnim, elapsed: number): number | null {
  if (!anim.frames.length) return null;
  const total = animDuration(anim);
  let t = Math.max(0, elapsed);
  if (anim.loop) {
    if (total <= 0) return null;
    t %= total;
  } else if (t >= total) {
    return null;
  }
  let end = 0;
  for (const frame of anim.frames) {
    end += frame.ms;
    if (t < end) return Math.max(0, end - t);
  }
  return null;
}

/** Which cell of the strip a frame index points at. */
export function cellOf(anim: PetAnim, index: number) {
  return { col: index % anim.cols, row: Math.floor(index / anim.cols) };
}

/** How many rows the strip has, so the scaled background can be sized once. */
export function stripRows(anim: PetAnim): number {
  const last = anim.frames.length ? Math.max(...anim.frames.map((f) => f.i)) : 0;
  return Math.ceil((last + 1) / anim.cols);
}

/** A weighted random idle diversion (blowing a spout, looking around) the pack offers, if it has one. */
export function idleBreak(pack: PetPack, random: () => number = Math.random): { anim: string; ms: number } | undefined {
  const pool = (pack.idlePool?.anims ?? []).filter((item) => pack.animations[item.anim]);
  if (!pool.length) return undefined;
  const weights = pool.map((item) => Math.max(0, item.weight ?? 1));
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  let roll = random() * total;
  let pick = pool.length - 1;
  for (let i = 0; i < pool.length; i++) {
    roll -= weights[i];
    if (roll < 0) {
      pick = i;
      break;
    }
  }
  const item = pool[pick];
  return { anim: item.anim, ms: item.ms || animDuration(pack.animations[item.anim]) };
}

/** Milliseconds until the next idle diversion, sampled from the pack's own interval (triangular around mean). */
export function idleBreakDelay(pack: PetPack, random: () => number = Math.random): number {
  const every = pack.idlePool?.everyMs;
  const min = Math.max(0, every?.min ?? 45_000);
  const max = Math.max(min, every?.max ?? 120_000);
  if (max <= min) return min;
  const mean = Math.min(max, Math.max(min, every?.mean ?? (min + max) / 2));
  const mode = (mean - min) / (max - min);
  const u = random();
  if (u < mode) return min + Math.sqrt(u * (max - min) * (mean - min));
  return max - Math.sqrt((1 - u) * (max - min) * (max - mean));
}
