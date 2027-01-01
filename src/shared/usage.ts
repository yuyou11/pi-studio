/** Prompt tokens of one model call or of a whole session, split by how the provider served them. */
export interface PromptTokens {
  /** Sent uncached. */
  input: number;
  /** Read from the provider's prompt cache. */
  cacheRead: number;
  /** Written to the prompt cache for later calls. */
  cacheWrite: number;
}

/**
 * Share of the prompt tokens served from the cache (0-1), or null when the
 * provider never reported any cache activity: there is no rate to show.
 */
export function cacheHitRate({ input, cacheRead, cacheWrite }: PromptTokens): number | null {
  const prompt = input + cacheRead + cacheWrite;
  if (prompt <= 0 || cacheRead + cacheWrite <= 0) return null;
  return cacheRead / prompt;
}

/** One turn's usage summed over all of its model calls, with the models that answered. */
export interface TurnUsage extends PromptTokens {
  output: number;
  /** `provider/model` ids in the order they first answered; more than one when the turn switched models. */
  models: string[];
}

export const emptyTurnUsage = (): TurnUsage => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0, models: [] });

const tokenCount = (value: unknown): number => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

/** Add one assistant message's reported usage (and model id) to a turn accumulator. */
export function addTurnUsage(
  turn: TurnUsage,
  raw: { input?: unknown; output?: unknown; cacheRead?: unknown; cacheWrite?: unknown } | undefined,
  modelId?: string,
): void {
  if (!raw) return;
  turn.input += tokenCount(raw.input);
  turn.output += tokenCount(raw.output);
  turn.cacheRead += tokenCount(raw.cacheRead);
  turn.cacheWrite += tokenCount(raw.cacheWrite);
  if (modelId && !turn.models.includes(modelId)) turn.models.push(modelId);
}

export const turnUsageTotal = (u: Pick<TurnUsage, 'input' | 'cacheRead' | 'cacheWrite' | 'output'>): number =>
  u.input + u.cacheRead + u.cacheWrite + u.output;

export const hasTurnUsage = (u: TurnUsage): boolean => turnUsageTotal(u) > 0 || u.models.length > 0;
