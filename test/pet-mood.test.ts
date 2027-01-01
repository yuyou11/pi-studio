// The pet's mood reducer: which pack state shows for a given set of app signals, and how long it
// holds, steps tiers, celebrates a finished turn or folds back.
import { describe, expect, it } from 'vitest';
import {
  DONE_HOLD_MS,
  TIER_HOLD_MS,
  initialPetMood,
  petPriority,
  reducePetMood,
  type PetEvent,
  type PetSignals,
} from '../src/renderer/src/pets/mood';
import { SHEET_PACKS } from '../src/renderer/src/pets/packs';

const deepy = SHEET_PACKS['deepy-whale'];
const whaleGirl = SHEET_PACKS['whale-girl'];

const base: PetSignals = {
  focusId: 's1',
  running: false,
  compacting: false,
  waiting: false,
  stopping: false,
  activity: 'idle',
  subagents: 0,
  runningSessions: 0,
  runningIds: [],
  carrying: false,
};
const signals = (over: Partial<PetSignals> = {}): PetSignals => ({ ...base, ...over });
const event = (kind: PetEvent['kind'], at: number, sessionId = 's1'): PetEvent => ({ kind, sessionId, at });

describe('reducePetMood levels', () => {
  it('starts idle and follows the session activity', () => {
    let mood = initialPetMood(0);
    expect(mood.shown).toBe('idle');
    mood = reducePetMood(
      mood,
      signals({ running: true, runningSessions: 1, runningIds: ['s1'], activity: 'typing' }),
      [],
      100,
    );
    expect(mood.shown).toBe('typing');
    mood = reducePetMood(
      mood,
      signals({ running: true, runningSessions: 1, runningIds: ['s1'], activity: 'thinking' }),
      [],
      200,
    );
    // Thinking has a lower priority than working, so it waits for working's 1s minimum display.
    expect(mood.shown).toBe('typing');
    expect(mood.next).toBe(1100);
    mood = reducePetMood(
      mood,
      signals({ running: true, runningSessions: 1, runningIds: ['s1'], activity: 'thinking' }),
      [],
      1101,
    );
    expect(mood.shown).toBe('thinking');
  });

  it('shows another running session as working with a capped tier', () => {
    const mood = reducePetMood(initialPetMood(0), signals({ runningSessions: 2, runningIds: ['s2', 's3'] }), [], 100);
    expect(mood.shown).toBe('working');
    expect(mood.tier).toBe(2);
    const many = reducePetMood(initialPetMood(0), signals({ runningSessions: 9, runningIds: ['s2', 's3'] }), [], 100);
    expect(many.tier).toBe(3);
  });

  it('holds a lower working tier for five seconds before stepping down', () => {
    const three = signals({ running: true, runningSessions: 3, runningIds: ['s1', 's2', 's3'], activity: 'typing' });
    const one = signals({ running: true, runningSessions: 1, runningIds: ['s1'], activity: 'typing' });
    let mood = reducePetMood(initialPetMood(0), three, [], 100);
    expect(mood.tier).toBe(3);
    mood = reducePetMood(mood, one, [], 5000);
    expect(mood.tier).toBe(3);
    expect(mood.next).toBe(5000 + TIER_HOLD_MS);
    mood = reducePetMood(mood, one, [], 5000 + TIER_HOLD_MS + 1);
    expect(mood.tier).toBe(1);
  });

  it('shows juggling for running subagents and prefers it to working', () => {
    let mood = reducePetMood(
      initialPetMood(0),
      signals({ running: true, runningSessions: 1, runningIds: ['s1'], activity: 'reading', subagents: 1 }),
      [],
      100,
    );
    expect(mood.shown).toBe('juggling');
    expect(mood.tier).toBe(1);
    mood = reducePetMood(
      mood,
      signals({ running: true, runningSessions: 1, runningIds: ['s1'], activity: 'reading', subagents: 2 }),
      [],
      200,
    );
    expect(mood.shown).toBe('juggling');
    expect(mood.tier).toBe(2);
  });

  it('keeps a waiting request above working and holds it for its minimum display', () => {
    const waiting = signals({
      waiting: true,
      running: true,
      runningSessions: 1,
      runningIds: ['s1'],
      activity: 'thinking',
    });
    let mood = reducePetMood(initialPetMood(0), waiting, [], 100);
    expect(mood.shown).toBe('waiting');
    mood = reducePetMood(
      mood,
      signals({ running: true, runningSessions: 1, runningIds: ['s1'], activity: 'thinking' }),
      [],
      500,
    );
    expect(mood.shown).toBe('waiting');
    expect(mood.next).toBe(100 + deepy.timings!.minDisplay!.notification!);
    mood = reducePetMood(
      mood,
      signals({ running: true, runningSessions: 1, runningIds: ['s1'], activity: 'thinking' }),
      [],
      4000,
    );
    expect(mood.shown).toBe('thinking');
  });

  it('shows sweeping while compacting and folds it back after the pack cap', () => {
    let mood = reducePetMood(initialPetMood(0), signals({ compacting: true }), [], 100);
    expect(mood.shown).toBe('sweeping');
    expect(mood.next).toBe(100 + deepy.timings!.autoReturn!.sweeping!);
    mood = reducePetMood(mood, signals({ compacting: true }), [], 100 + deepy.timings!.autoReturn!.sweeping! + 1);
    expect(mood.shown).toBe('idle');
  });

  it('shows carrying while files are prepared and holds it briefly afterwards', () => {
    let mood = reducePetMood(initialPetMood(0), signals({ carrying: true }), [], 100);
    expect(mood.shown).toBe('carrying');
    mood = reducePetMood(mood, signals(), [], 500);
    expect(mood.shown).toBe('carrying');
    expect(mood.next).toBe(100 + deepy.timings!.minDisplay!.carrying!);
    mood = reducePetMood(mood, signals(), [], 4000);
    expect(mood.shown).toBe('idle');
  });

  it('prioritises error over everything else', () => {
    expect(petPriority('error')).toBeGreaterThan(petPriority('waiting'));
    const mood = reducePetMood(
      initialPetMood(0),
      signals({ waiting: true, compacting: true, running: true, runningSessions: 1, runningIds: ['s1'] }),
      [event('error', 100)],
      100,
      deepy,
    );
    expect(mood.shown).toBe('error');
  });
});

describe('reducePetMood turn ends', () => {
  it('celebrates a finished turn only after the next-round hold', () => {
    let mood = reducePetMood(initialPetMood(0), signals(), [event('done', 1000)], 1000, deepy);
    expect(mood.shown).toBe('idle');
    expect(mood.next).toBe(1000 + DONE_HOLD_MS);
    mood = reducePetMood(mood, signals(), [], 1000 + DONE_HOLD_MS + 1, deepy);
    expect(mood.shown).toBe('attention');
  });

  it('cancels the celebration when the next round started at once', () => {
    let mood = reducePetMood(initialPetMood(0), signals(), [event('done', 1000)], 1000, deepy);
    mood = reducePetMood(
      mood,
      signals({ running: true, runningSessions: 1, runningIds: ['s1'], activity: 'thinking' }),
      [],
      1200,
      deepy,
    );
    expect(mood.shown).toBe('thinking');
    expect(mood.held).toEqual([]);
  });

  it('picks a bonus attention strip from the pack with its chance', () => {
    const started = reducePetMood(initialPetMood(0), signals(), [event('done', 0)], 0, whaleGirl, () => 0.99);
    const noBonus = reducePetMood(started, signals(), [], DONE_HOLD_MS + 1, whaleGirl, () => 0.99);
    expect(noBonus.shown).toBe('attention');
    expect(noBonus.flash?.bonus).toBeUndefined();

    const another = reducePetMood(initialPetMood(0), signals(), [event('done', 0)], 0, whaleGirl, () => 0);
    const bonus = reducePetMood(another, signals(), [], DONE_HOLD_MS + 1, whaleGirl, () => 0.1);
    expect(bonus.shown).toBe('attention');
    expect(bonus.flash?.bonus).toBe('smile-hearts');
  });

  it('lets a stopped turn go quietly and clears a held finish', () => {
    let mood = reducePetMood(initialPetMood(0), signals(), [event('done', 1000)], 1000);
    mood = reducePetMood(mood, signals(), [event('stopped', 1200)], 1200);
    expect(mood.held).toEqual([]);
    expect(mood.next).toBeUndefined();
  });

  it('keeps an error flash stronger than a finish', () => {
    let mood = reducePetMood(initialPetMood(0), signals(), [event('error', 1000)], 1000, deepy);
    mood = reducePetMood(mood, signals(), [event('done', 1100)], 1100, deepy);
    mood = reducePetMood(mood, signals(), [], 1100 + DONE_HOLD_MS + 1, deepy);
    expect(mood.shown).toBe('error');
    expect(mood.flash?.kind).toBe('error');
  });
});
