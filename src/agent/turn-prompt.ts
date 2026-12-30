// The prompt contributions desktop-kit adds before each turn: the persona, the user's own profile, the
// project's standing context and the selected output style. They are named sections rather than one
// appended blob, so pi can diff and replace each of them, and removing a card or switching a style
// withdraws exactly that section instead of rebuilding the whole prompt.
import { PERSONA_SECTION, PERSONA_SUFFIX_SECTION, personaPromptParts, type PersonaText } from '@shared/personas';

/** Section names owned by desktop-kit; `persona` and `persona_suffix` are shared with the card model. */
export const TURN_SECTIONS = {
  persona: PERSONA_SECTION,
  personaSuffix: PERSONA_SUFFIX_SECTION,
  user: 'user_profile',
  project: 'project',
  style: 'output_style',
  knowledge: 'knowledge',
  personaPolicy: 'persona_policy',
  personaTeam: 'persona_team',
} as const;

/** The sections this module owns, in reading order. */
export const TURN_SECTION_NAMES: readonly string[] = [
  TURN_SECTIONS.persona,
  TURN_SECTIONS.user,
  TURN_SECTIONS.project,
  TURN_SECTIONS.style,
  TURN_SECTIONS.knowledge,
  TURN_SECTIONS.personaPolicy,
  TURN_SECTIONS.personaTeam,
  TURN_SECTIONS.personaSuffix,
];

/** The subset of pi's mutable prompt options this module touches. */
export interface PromptSectionTarget {
  customPrompt?: string;
  sections: Record<string, string>;
}

export interface TurnPromptExtras {
  /** The card the session adopted, read fresh for this turn. */
  persona: PersonaText | null;
  /** The user's own profile, in their words, or null while Settings holds nothing. */
  user: string | null;
  /** The project's standing context, if the session runs in one. */
  project: string | null;
  /** The selected output style's prompt, or null for the default style. */
  style: string | null;
  /** The knowledge-base instructions while this conversation has a base attached. */
  knowledge: string | null;
  /** Instruction redirecting persona edits to the system-assistant persona, or null for that persona. */
  personaPolicy?: string | null;
  /** Team members a lead persona may assign to subagents, or null when the session leads no team. */
  personaTeam?: string | null;
}

/** A closing tag in the content would end the section wrapping it, so escape it. */
export const escapeClosingTag = (text: string, tag: string) =>
  text.replace(new RegExp(`</${tag}`, 'gi'), `&lt;/${tag}`);

function setSection(target: PromptSectionTarget, name: string, text: string | null | undefined) {
  if (text?.trim()) target.sections[name] = escapeClosingTag(text, name);
  else delete target.sections[name];
}

function putSection(sections: Record<string, string>, name: string, text: string | null | undefined) {
  if (text?.trim()) sections[name] = escapeClosingTag(text, name);
}

/**
 * Apply this turn's contributions in reading order: persona, the user's profile, project context, output
 * style, then the persona's standing instructions. pi appends custom sections after its built-ins
 * (including `cwd`), so ordering here decides how the five sections read relative to each other; the
 * suffix stays last, after the app's own guidance.
 */
export function applyTurnPrompt(target: PromptSectionTarget, extras: TurnPromptExtras): void {
  const persona = personaPromptParts(extras.persona);
  delete target.sections[TURN_SECTIONS.persona];
  delete target.sections[TURN_SECTIONS.personaSuffix];
  delete target.sections[TURN_SECTIONS.personaPolicy];
  delete target.sections[TURN_SECTIONS.personaTeam];

  if (persona?.replaceIdentity && persona.prefix) target.customPrompt = persona.prefix;
  else if (persona?.prefix) target.sections[TURN_SECTIONS.persona] = persona.prefix;

  setSection(target, TURN_SECTIONS.user, extras.user);
  setSection(target, TURN_SECTIONS.project, extras.project);
  setSection(target, TURN_SECTIONS.style, extras.style);
  setSection(target, TURN_SECTIONS.knowledge, extras.knowledge);
  setSection(target, TURN_SECTIONS.personaPolicy, extras.personaPolicy);
  setSection(target, TURN_SECTIONS.personaTeam, extras.personaTeam);

  if (persona?.suffix) target.sections[TURN_SECTIONS.personaSuffix] = persona.suffix;
}

/**
 * The sections the session wants right now, with the persona as its own section. Used when the
 * model route cannot take in-history system updates: the leading prompt keeps the values it was
 * built with, and a later change is appended as one context message instead.
 */
export function turnPromptSections(extras: TurnPromptExtras): Record<string, string> {
  const sections: Record<string, string> = {};
  const persona = personaPromptParts(extras.persona);
  if (persona?.prefix) sections[TURN_SECTIONS.persona] = persona.prefix;
  putSection(sections, TURN_SECTIONS.user, extras.user);
  putSection(sections, TURN_SECTIONS.project, extras.project);
  putSection(sections, TURN_SECTIONS.style, extras.style);
  putSection(sections, TURN_SECTIONS.knowledge, extras.knowledge);
  putSection(sections, TURN_SECTIONS.personaPolicy, extras.personaPolicy);
  putSection(sections, TURN_SECTIONS.personaTeam, extras.personaTeam);
  if (persona?.suffix) sections[TURN_SECTIONS.personaSuffix] = persona.suffix;
  return sections;
}
