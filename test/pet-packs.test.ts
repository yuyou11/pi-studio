// The bundled sprite-sheet pets: their strips must load, and every composer mood must map to a strip
// the pack actually has (an unknown name silently falls back to idle, which hides a broken mapping).
import { describe, expect, it } from 'vitest';
import { BUILTIN_PET_IDS, BUILTIN_SHEET_PETS, allPets, isSheetPet } from '../src/shared/pets';
import {
  ACTIVITY_ANIM,
  animDuration,
  cellOf,
  dragCropUnits,
  frameAt,
  idleBreak,
  idleBreakDelay,
  nextFrameIn,
  poseAnim,
  stripRows,
  type PetPose,
} from '../src/renderer/src/pets/anim';
import { SHEET_PACKS, type PetAnim } from '../src/renderer/src/pets/packs';

const packs = Object.values(SHEET_PACKS);

describe('bundled sprite packs', () => {
  it('ships one pack per built-in sheet pet', () => {
    expect(packs.map((p) => p.id).sort()).toEqual(BUILTIN_SHEET_PETS.map((p) => p.id).sort());
    for (const pet of BUILTIN_SHEET_PETS) expect(BUILTIN_PET_IDS).toContain(pet.id);
  });

  it('inlines every strip in the pack', () => {
    for (const pack of packs) {
      expect(pack.animations.idle).toBeTruthy();
      for (const anim of Object.values(pack.animations)) {
        expect(anim.src, `${pack.id}/${anim.sheet}`).toBeTruthy();
        expect(anim.frames.length).toBeGreaterThan(0);
        expect(anim.frameW).toBeGreaterThan(0);
        expect(anim.frameH).toBeGreaterThan(0);
        expect(anim.box.w).toBeGreaterThan(0);
        expect(stripRows(anim)).toBeGreaterThanOrEqual(1);
      }
    }
  });

  it('has a strip for every mood the composer reports', () => {
    for (const pack of packs)
      for (const name of Object.values(ACTIVITY_ANIM))
        expect(pack.animations[name], `${pack.id} is missing "${name}"`).toBeTruthy();
  });

  it('has a strip for both half-body poke reactions', () => {
    for (const pack of packs)
      for (const name of [pack.reactions.tapLeft, pack.reactions.tapRight])
        expect(pack.animations[name], `${pack.id} is missing "${name}"`).toBeTruthy();
  });

  it('can show every strip a pack ships through some state, tier or reaction', () => {
    for (const pack of packs) {
      const reachable = new Set<string>([
        'waking',
        'sleeping',
        pack.roam.anim,
        pack.reactions.tapLeft,
        pack.reactions.tapRight,
        pack.reactions.tickle,
        pack.reactions.drag,
        ...Object.values(ACTIVITY_ANIM),
      ]);
      for (const item of pack.idlePool?.anims ?? []) reachable.add(item.anim);
      for (const tiers of Object.values(pack.tiers ?? {})) for (const tier of tiers) reachable.add(tier.anim);
      for (const bonus of Object.values(pack.bonus ?? {})) for (const anim of bonus.anims) reachable.add(anim);
      for (const anims of Object.values(pack.states ?? {})) for (const anim of anims) reachable.add(anim);
      const unreachable = Object.keys(pack.animations).filter((name) => !reachable.has(name));
      expect(unreachable).toEqual([]);
    }
  });

  it('lists the sheet pets next to the rectangle ones, and marks them as sheets', () => {
    const skins = allPets([]);
    expect(skins.filter(isSheetPet).map((p) => p.id)).toEqual(BUILTIN_SHEET_PETS.map((p) => p.id));
    expect(skins.some((p) => !isSheetPet(p) && 'shapes' in p)).toBe(true);
  });
});

const pose = (over: Partial<PetPose> = {}): PetPose => ({
  activity: 'idle',
  walking: false,
  joy: false,
  sleeping: false,
  waking: false,
  ...over,
});

describe('poseAnim', () => {
  const pack = SHEET_PACKS['deepy-whale'];

  it('plays the strip for the current activity', () => {
    expect(poseAnim(pack, pose({ activity: 'typing' }))).toBe('typing');
    expect(poseAnim(pack, pose({ activity: 'waiting' }))).toBe('notification');
    expect(poseAnim(pack, pose({ activity: 'done' }))).toBe('happy');
  });

  it('lets roaming, holding, tickling, sleeping and waking win over the mood', () => {
    expect(poseAnim(pack, pose({ activity: 'typing', walking: true }))).toBe(pack.roam.anim);
    expect(poseAnim(pack, pose({ activity: 'typing', joy: true }))).toBe(pack.reactions.tickle);
    expect(poseAnim(pack, pose({ activity: 'typing', sleeping: true }))).toBe('sleeping');
    expect(poseAnim(pack, pose({ activity: 'typing', waking: true }))).toBe('waking');
  });

  it('plays the poke reaction for the half that was clicked', () => {
    expect(poseAnim(pack, pose({ activity: 'typing', tap: 'left' }))).toBe(pack.reactions.tapLeft);
    expect(poseAnim(pack, pose({ activity: 'typing', tap: 'right' }))).toBe(pack.reactions.tapRight);
  });

  it('finishes waking or tickling before poking', () => {
    expect(poseAnim(pack, pose({ tap: 'left', waking: true }))).toBe('waking');
    expect(poseAnim(pack, pose({ tap: 'left', joy: true }))).toBe(pack.reactions.tickle);
  });

  it('falls back to idle for a strip the pack does not have', () => {
    const bare = { ...pack, animations: { idle: pack.animations.idle } };
    expect(poseAnim(bare, pose({ activity: 'typing' }))).toBe('idle');
    expect(poseAnim(bare, pose({ tap: 'left' }))).toBe('idle');
  });

  it('shows sweeping, carrying, juggling and the working tiers', () => {
    expect(poseAnim(pack, pose({ activity: 'sweeping' }))).toBe('compacting');
    expect(poseAnim(pack, pose({ activity: 'carrying' }))).toBe('carrying');
    expect(poseAnim(pack, pose({ activity: 'juggling', tier: 1 }))).toBe('music');
    expect(poseAnim(pack, pose({ activity: 'juggling', tier: 2 }))).toBe('conducting');
    expect(poseAnim(pack, pose({ activity: 'working', tier: 1 }))).toBe('typing');
    expect(poseAnim(pack, pose({ activity: 'typing', tier: 2 }))).toBe('music');
    expect(poseAnim(pack, pose({ activity: 'typing', tier: 3 }))).toBe('building');
  });

  it('uses the bonus attention strip only when the pack has it', () => {
    const girl = SHEET_PACKS['whale-girl'];
    expect(poseAnim(girl, pose({ activity: 'attention', bonus: 'smile-hearts' }))).toBe('smile-hearts');
    expect(poseAnim(girl, pose({ activity: 'attention', bonus: 'thumbs-up' }))).toBe('thumbs-up');
    expect(poseAnim(pack, pose({ activity: 'attention', bonus: 'smile-hearts' }))).toBe('happy');
  });
});

describe('idleBreak', () => {
  it('picks a weightier strip and uses the pack interval', () => {
    const pack = {
      ...SHEET_PACKS['deepy-whale'],
      idlePool: {
        everyMs: { min: 10, mean: 15, max: 20 },
        anims: [
          { anim: 'idle-look', ms: 100, weight: 1 },
          { anim: 'idle-spout', ms: 200, weight: 3 },
        ],
      },
    };
    expect(idleBreak(pack, () => 0)).toEqual({ anim: 'idle-look', ms: 100 });
    expect(idleBreak(pack, () => 0.3)).toEqual({ anim: 'idle-spout', ms: 200 });
    expect(idleBreak({ ...pack, idlePool: { ...pack.idlePool, anims: [] } }, () => 0)).toBeUndefined();
    for (const roll of [0, 0.25, 0.5, 0.75, 0.999]) {
      const delay = idleBreakDelay(pack, () => roll);
      expect(delay).toBeGreaterThanOrEqual(10);
      expect(delay).toBeLessThanOrEqual(20);
    }
  });
});

describe('dragCropUnits', () => {
  it('measures the floor shadow a drag strip hangs below the body', () => {
    // deepy-whale's floating strip hangs the body well above its shadow; whale-girl draws it on her
    // baseline already, leaving only the strip's single row of shadow.
    expect(dragCropUnits(SHEET_PACKS['deepy-whale'])).toBe(18);
    expect(dragCropUnits(SHEET_PACKS['whale-girl'])).toBe(1);
  });
});

describe('frameAt', () => {
  const strip: PetAnim = {
    sheet: 'x.png',
    frameW: 10,
    frameH: 10,
    cols: 2,
    box: { x: 0, y: 0, w: 10, h: 10 },
    loop: true,
    ms: 300,
    frames: [
      { i: 0, ms: 100 },
      { i: 1, ms: 100 },
      { i: 2, ms: 100 },
    ],
    src: 'data:,',
  };

  it('steps through the frames and loops', () => {
    expect(frameAt(strip, 0)).toBe(0);
    expect(frameAt(strip, 99)).toBe(0);
    expect(frameAt(strip, 100)).toBe(1);
    expect(frameAt(strip, 250)).toBe(2);
    expect(frameAt(strip, 300)).toBe(0);
    expect(frameAt(strip, 350)).toBe(0);
    expect(animDuration(strip)).toBe(300);
  });

  it('holds the last frame of a one-shot strip', () => {
    const once = { ...strip, loop: false };
    expect(frameAt(once, 150)).toBe(1);
    expect(frameAt(once, 5000)).toBe(2);
  });

  it('finds the cell a frame index points at', () => {
    expect(cellOf(strip, 0)).toEqual({ col: 0, row: 0 });
    expect(cellOf(strip, 1)).toEqual({ col: 1, row: 0 });
    expect(cellOf(strip, 2)).toEqual({ col: 0, row: 1 });
    expect(stripRows({ ...strip, frames: [{ i: 4, ms: 100 }] })).toBe(3);
  });

  it('reports how long until the next frame instead of needing every animation frame', () => {
    expect(nextFrameIn(strip, 0)).toBe(100);
    expect(nextFrameIn(strip, 99)).toBe(1);
    expect(nextFrameIn(strip, 100)).toBe(100);
    expect(nextFrameIn(strip, 250)).toBe(50);
    expect(nextFrameIn(strip, 300)).toBe(100);
    expect(nextFrameIn(strip, 350)).toBe(50);
  });

  it('stops scheduling a one-shot after its last frame', () => {
    const once = { ...strip, loop: false };
    expect(nextFrameIn(once, 0)).toBe(100);
    expect(nextFrameIn(once, 250)).toBe(50);
    expect(nextFrameIn(once, 300)).toBeNull();
    expect(nextFrameIn(once, 5000)).toBeNull();
    expect(nextFrameIn({ ...strip, frames: [] }, 0)).toBeNull();
  });
});
