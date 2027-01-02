// Probing a custom endpoint for the reasoning efforts it accepts. An
// OpenAI-compatible server validates `reasoning_effort` and names the values it
// allows in the rejection, so a single small request settles one model; when a
// server only says "invalid", each candidate level is asked for in turn. Servers
// that accept unknown values cannot be interrogated this way and stay unprobed.
import type { ThinkingLevelMap } from '@shared/protocol';
import { parseAllowedEfforts, resolveThinkingLevelMap } from '@shared/model-metadata';
import { authHeaders } from './endpoints';

/** APIs that carry the effort as a named value; Anthropic and Google use token budgets instead. */
export const PROBEABLE_APIS = new Set(['openai-completions', 'openai-responses']);

/** A value no provider knows, sent to make the server list the values it does know. */
const PROBE_SENTINEL = '__probe__';
const PROBE_PROMPT = 'ping';
/** Small enough to cost nothing, large enough for reasoning models that refuse a tiny cap. */
const PROBE_MAX_TOKENS = 16;
const PROBE_REQUEST_TIMEOUT_MS = 15_000;
/** One model's whole probe, including the per-level fallback. */
const PROBE_MODEL_BUDGET_MS = 45_000;
/** One batch (a discovery, a re-sync). */
export const PROBE_BUDGET_MS = 30_000;
const PROBE_CONCURRENCY = 4;
/** A failure whose message says nothing about effort came from something else (auth, bad model…). */
const EFFORT_MESSAGE = /effort|reasoning/i;
/** Levels asked for one by one when the rejection does not name the allowed values. */
const FALLBACK_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
/** Some gateways spell "off" as its own value instead of "none". */
const OFF_ALIAS = 'off';
const MAX_ERROR_CHARS = 4000;

type TokenField = 'max_tokens' | 'max_completion_tokens' | 'max_output_tokens';

export interface ProbeTarget {
  model: string;
  api: string;
  baseUrl: string;
  apiKey?: string;
  headers?: Record<string, string>;
  /** The official catalog's levels for this model id, when a built-in provider describes it. */
  official?: ThinkingLevelMap;
}

interface ProbeReply {
  ok: boolean;
  /** 0 when the request never got an HTTP answer. */
  status: number;
  message: string;
}

/** The value rejection statuses; anything else means the server did not judge the value. */
const REJECTED = new Set([400, 422]);

function probeUrl(target: ProbeTarget): string {
  const base = target.baseUrl.trim().replace(/\/+$/, '');
  return target.api === 'openai-responses' ? `${base}/responses` : `${base}/chat/completions`;
}

function probeBody(target: ProbeTarget, effort: string, tokens: TokenField): Record<string, unknown> {
  if (target.api === 'openai-responses') {
    return { model: target.model, input: PROBE_PROMPT, [tokens]: PROBE_MAX_TOKENS, reasoning: { effort } };
  }
  return {
    model: target.model,
    messages: [{ role: 'user', content: PROBE_PROMPT }],
    stream: false,
    [tokens]: PROBE_MAX_TOKENS,
    reasoning_effort: effort,
  };
}

/** The message an error body carries, falling back to the raw text (proxies often answer in plain text). */
function errorMessage(text: string): string {
  const bounded = text.slice(0, MAX_ERROR_CHARS);
  try {
    const payload = JSON.parse(text) as { error?: { message?: unknown } | string; message?: unknown };
    const message = typeof payload.error === 'string' ? payload.error : (payload.error?.message ?? payload.message);
    if (typeof message === 'string') return message;
  } catch {
    // Not JSON: keep the raw text.
  }
  return bounded;
}

async function sendProbe(
  target: ProbeTarget,
  effort: string,
  tokens: TokenField,
  signal: AbortSignal,
): Promise<ProbeReply> {
  const headers = { ...authHeaders(target.api, target.apiKey, target.headers), 'content-type': 'application/json' };
  try {
    const res = await fetch(probeUrl(target), {
      method: 'POST',
      headers,
      body: JSON.stringify(probeBody(target, effort, tokens)),
      signal: AbortSignal.any([signal, AbortSignal.timeout(PROBE_REQUEST_TIMEOUT_MS)]),
    });
    const text = await res.text();
    return { ok: res.ok, status: res.status, message: res.ok ? '' : errorMessage(text) };
  } catch (error) {
    return { ok: false, status: 0, message: (error as Error).message };
  }
}

/** Newer OpenAI reasoning models reject `max_tokens` and want `max_completion_tokens`. */
async function ask(target: ProbeTarget, effort: string, signal: AbortSignal): Promise<ProbeReply> {
  const completions = target.api !== 'openai-responses';
  const first = await sendProbe(target, effort, completions ? 'max_tokens' : 'max_output_tokens', signal);
  if (completions && !first.ok && first.status === 400 && /max_completion_tokens/i.test(first.message)) {
    return sendProbe(target, effort, 'max_completion_tokens', signal);
  }
  return first;
}

/**
 * The effort names one model accepts, or undefined when the endpoint did not say
 * (unsupported API, ignored values, auth failure, timeout…).
 */
export async function probeSupportedEfforts(target: ProbeTarget, signal?: AbortSignal): Promise<string[] | undefined> {
  if (!PROBEABLE_APIS.has(target.api) || !target.baseUrl.trim()) return undefined;
  const stop = signal ?? new AbortController().signal;
  const sentinel = await ask(target, PROBE_SENTINEL, stop);
  // Unknown values pass: this server does not tell what it supports.
  if (sentinel.ok) return undefined;
  const listed = parseAllowedEfforts(sentinel.message);
  if (listed?.length) return listed;
  // A failure that says nothing about effort came from something other than the value.
  if (!EFFORT_MESSAGE.test(sentinel.message)) return undefined;

  const accepted: string[] = [];
  for (const effort of FALLBACK_EFFORTS) {
    if (stop.aborted) return undefined;
    const reply = await ask(target, effort, stop);
    if (reply.ok) accepted.push(effort);
    // Auth, quota and server errors are not the server judging the value.
    else if (!REJECTED.has(reply.status)) return undefined;
  }
  if (!accepted.includes('none') && !stop.aborted) {
    const off = await ask(target, OFF_ALIAS, stop);
    if (off.ok) accepted.push(OFF_ALIAS);
  }
  return accepted.length ? accepted : undefined;
}

/**
 * Probe a batch of models (concurrently, bounded by a total budget) and return the
 * thinking-level map for each model that answered with usable effort names.
 */
export async function probeThinkingLevels(
  targets: readonly ProbeTarget[],
  options: { signal?: AbortSignal; concurrency?: number; budgetMs?: number } = {},
): Promise<Map<string, ThinkingLevelMap>> {
  const results = new Map<string, ThinkingLevelMap>();
  if (!targets.length) return results;
  const budget = AbortSignal.timeout(options.budgetMs ?? PROBE_BUDGET_MS);
  const run = options.signal ? AbortSignal.any([options.signal, budget]) : budget;
  const queue = [...targets];
  const worker = async () => {
    while (queue.length && !run.aborted) {
      const target = queue.shift()!;
      try {
        const stop = AbortSignal.any([run, AbortSignal.timeout(PROBE_MODEL_BUDGET_MS)]);
        const efforts = await probeSupportedEfforts(target, stop);
        const levels = resolveThinkingLevelMap(efforts, target.official);
        if (levels) results.set(target.model, levels);
      } catch {
        // A model without an answer keeps whatever levels it already has.
      }
    }
  };
  const workers = Math.min(options.concurrency ?? PROBE_CONCURRENCY, queue.length);
  await Promise.all(Array.from({ length: workers }, worker));
  return results;
}
