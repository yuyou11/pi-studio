// One-shot reactions for the pet: a turn finished, failed, or was stopped.
export type PetCueKind = 'done' | 'error' | 'stopped';

export interface PetCue {
  kind: PetCueKind;
  /** The session the alert belongs to, so a quick next round in it cancels the celebration. */
  sessionId?: string;
}

type Listener = (cue: PetCue) => void;

const listeners = new Set<Listener>();

export function cuePet(kind: PetCueKind, sessionId?: string) {
  listeners.forEach((l) => l({ kind, sessionId }));
}

export function onPetCue(listener: Listener) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}
