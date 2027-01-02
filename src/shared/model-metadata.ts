import {
  THINKING_LEVELS,
  type EndpointModel,
  type ModelCost,
  type ModelMeta,
  type ThinkingLevel,
  type ThinkingLevelMap,
} from './protocol';

export const COST_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;

export const positiveLimit = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;

export const nonNegativePrice = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;

/** Drop unknown levels and non-string values from a hand-edited or wire level map. */
export function cleanThinkingLevelMap(value: unknown): ThinkingLevelMap | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: ThinkingLevelMap = {};
  for (const level of THINKING_LEVELS) {
    const mapped = (value as Record<string, unknown>)[level];
    if (mapped === null) out[level] = null;
    else if (typeof mapped === 'string' && mapped.trim()) out[level] = mapped.trim();
  }
  return Object.keys(out).length ? out : undefined;
}

/** Effort names providers use on the wire; pi's level names differ only at off. */
const PROVIDER_EFFORTS = new Set(['none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);

/**
 * The effort values a provider accepts, read from its own validation message: OpenAI lists
 * "Supported values are: ...", DeepSeek says "expected one of ...", Aliyun "must be one of: ...".
 * Returns undefined when the message names no effort values at all.
 */
export function parseAllowedEfforts(message: string): string[] | undefined {
  const found = new Set<string>();
  for (const match of message.matchAll(/[`'"]([a-z_]+)[`'"]/gi)) {
    const word = match[1].toLowerCase();
    if (PROVIDER_EFFORTS.has(word)) found.add(word);
  }
  if (!found.size) {
    const list =
      /(?:must be one of|expected one of|supported values are|allowed values are|supported values:?)([^.;\n]*)/i.exec(
        message,
      );
    for (const word of list?.[1].toLowerCase().split(/[^a-z_]+/) ?? []) {
      if (PROVIDER_EFFORTS.has(word)) found.add(word);
    }
  }
  return found.size ? [...found] : undefined;
}

/**
 * The `thinkingLevelMap` a probed effort list implies: off maps to the provider's own off value,
 * a level it did not list is null (hidden), and a list with no usable level gives no map at all.
 */
export function thinkingLevelMapFromEfforts(efforts: readonly string[]): ThinkingLevelMap | undefined {
  const allowed = new Set(efforts.map((effort) => effort.toLowerCase()));
  const off = allowed.has('none') ? 'none' : allowed.has('off') ? 'off' : null;
  const map: ThinkingLevelMap = { off };
  for (const level of THINKING_LEVELS) {
    if (level === 'off') continue;
    map[level] = allowed.has(level) ? level : null;
  }
  return THINKING_LEVELS.some((level) => level !== 'off' && map[level]) ? map : undefined;
}

/**
 * The levels to offer for a model whose endpoint accepted `efforts`. A model the platform's official
 * catalog describes (`official`) keeps only the levels that catalog declares; otherwise every
 * accepted effort becomes a level. The accepted names still win: a level the endpoint rejects is null.
 * Off uses the endpoint's own off value ("none" or "off"), since a raw effort API has no separate switch.
 */
export function resolveThinkingLevelMap(
  efforts: readonly string[] | undefined,
  official?: ThinkingLevelMap,
): ThinkingLevelMap | undefined {
  const allowed = new Set((efforts ?? []).map((effort) => effort.toLowerCase()));
  if (!allowed.size) return undefined;
  const accepts = (value: string) => allowed.has(value.toLowerCase());
  if (!official) return thinkingLevelMapFromEfforts([...allowed]);
  const offValue = accepts('none') ? 'none' : accepts('off') ? 'off' : null;
  const map: ThinkingLevelMap = {};
  for (const level of THINKING_LEVELS) {
    const mapped = official[level];
    if (level === 'off') {
      map[level] = mapped === null ? null : typeof mapped === 'string' && accepts(mapped) ? mapped : offValue;
      continue;
    }
    if (mapped === null) {
      map[level] = null;
      continue;
    }
    if (level === 'xhigh' || level === 'max') {
      map[level] = typeof mapped === 'string' && accepts(mapped) ? mapped : null;
      continue;
    }
    // Unset off..high means the level's own name is the provider value.
    const value = typeof mapped === 'string' ? mapped : level;
    map[level] = accepts(value) ? value : null;
  }
  return THINKING_LEVELS.some((level) => level !== 'off' && map[level]) ? map : undefined;
}

/** pi's rule: unset levels through high use the provider default; xhigh and max need an explicit value. */
export function levelSupported(thinkingLevelMap: ThinkingLevelMap | undefined, level: ThinkingLevel): boolean {
  const mapped = thinkingLevelMap?.[level];
  if (mapped === null) return false;
  return level === 'xhigh' || level === 'max' ? mapped !== undefined : true;
}

/** The levels the thinking-level picker offers for this model, as pi computes them. */
export function supportedThinkingLevels(model: {
  reasoning?: boolean;
  thinkingLevelMap?: ThinkingLevelMap;
}): ThinkingLevel[] {
  if (!model.reasoning) return ['off'];
  return THINKING_LEVELS.filter((level) => levelSupported(model.thinkingLevelMap, level));
}

/** Catalog metadata fills gaps only; explicit zero prices and false capabilities win. */
export function alignModel(model: EndpointModel, meta: ModelMeta | undefined): EndpointModel {
  if (!meta) return model;
  const cost: ModelCost = {};
  for (const key of COST_FIELDS) {
    const value = model.cost?.[key] ?? nonNegativePrice(meta.cost?.[key]);
    if (value !== undefined) cost[key] = value;
  }
  const hasOwnMeta =
    model.name !== undefined ||
    model.contextWindow !== undefined ||
    model.maxTokens !== undefined ||
    model.reasoning !== undefined ||
    model.thinkingLevelMap !== undefined ||
    model.input !== undefined ||
    COST_FIELDS.some((key) => model.cost?.[key] !== undefined);
  return {
    ...model,
    name: model.name ?? meta.name,
    contextWindow: model.contextWindow ?? positiveLimit(meta.contextWindow),
    maxTokens: model.maxTokens ?? positiveLimit(meta.maxTokens),
    reasoning: model.reasoning ?? meta.reasoning,
    thinkingLevelMap: model.thinkingLevelMap ?? meta.thinkingLevelMap,
    input: model.input ?? meta.input,
    cost: Object.keys(cost).length ? cost : undefined,
    source: hasOwnMeta ? (model.source ?? 'manual') : 'models.dev',
  };
}
