// Reasoning-effort probing: the value list is read from the provider's own
// rejection, per-level fallback only runs when the provider says "invalid"
// without naming its values, and servers that ignore unknown values teach
// nothing (so no map is written).
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { probeSupportedEfforts, probeThinkingLevels, type ProbeTarget } from '../src/agent/effort-probe';
import {
  parseAllowedEfforts,
  resolveThinkingLevelMap,
  thinkingLevelMapFromEfforts,
} from '../src/shared/model-metadata';

const ALIYUN = "'reasoning_effort' must be one of: 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'";
const DEEPSEEK =
  'Failed to deserialize the JSON body into the target type: reasoning_effort: unknown variant `banana`, ' +
  'expected one of `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `ultra`, `max` at line 1 column 139';
const OPENAI =
  "Invalid value: 'banana'. Supported values are: 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'.";

interface ProbeRequest {
  url: string;
  authorization?: string;
  body: Record<string, unknown>;
}

let server: http.Server;
let baseUrl: string;
let requests: ProbeRequest[] = [];
let respond: (request: ProbeRequest) => { status: number; body: unknown } = () => ({ status: 200, body: {} });

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const request: ProbeRequest = {
        url: req.url ?? '',
        authorization: req.headers.authorization,
        body: JSON.parse(raw || '{}'),
      };
      requests.push(request);
      const reply = respond(request);
      res.writeHead(reply.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No test server address');
  baseUrl = `http://127.0.0.1:${address.port}/v1`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const target = (over: Partial<ProbeTarget> = {}): ProbeTarget => ({
  model: 'probe-model',
  api: 'openai-completions',
  baseUrl,
  apiKey: 'secret',
  ...over,
});

describe('parseAllowedEfforts', () => {
  it('reads the list from the three provider message shapes', () => {
    expect(parseAllowedEfforts(ALIYUN)).toEqual(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
    expect(parseAllowedEfforts(DEEPSEEK)).toEqual([
      'none',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'ultra',
      'max',
    ]);
    expect(parseAllowedEfforts(OPENAI)).toEqual(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
  });

  it('reads an unquoted list after the list phrase', () => {
    expect(parseAllowedEfforts('reasoning_effort is invalid: must be one of none, low, high.')).toEqual([
      'none',
      'low',
      'high',
    ]);
  });

  it('returns undefined when the message names no effort values', () => {
    expect(parseAllowedEfforts('url error, please check url！')).toBeUndefined();
    expect(parseAllowedEfforts("Unknown parameter: 'temperature'")).toBeUndefined();
  });
});

describe('thinkingLevelMapFromEfforts', () => {
  it('maps off to none and hides unlisted levels', () => {
    expect(thinkingLevelMapFromEfforts(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'])).toEqual({
      off: 'none',
      minimal: 'minimal',
      low: 'low',
      medium: 'medium',
      high: 'high',
      xhigh: 'xhigh',
      max: 'max',
    });
    expect(thinkingLevelMapFromEfforts(['low', 'high', 'max'])).toEqual({
      off: null,
      minimal: null,
      low: 'low',
      medium: null,
      high: 'high',
      xhigh: null,
      max: 'max',
    });
  });

  it('maps off to the provider side off value when none is absent', () => {
    expect(thinkingLevelMapFromEfforts(['off', 'low'])).toMatchObject({ off: 'off', low: 'low', max: null });
  });

  it('gives no map when no pi level is usable', () => {
    expect(thinkingLevelMapFromEfforts([])).toBeUndefined();
    expect(thinkingLevelMapFromEfforts(['ultra'])).toBeUndefined();
  });
});

describe('resolveThinkingLevelMap', () => {
  const OFFICIAL = { minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: 'max' };

  it('keeps only the official levels the endpoint accepts', () => {
    expect(
      resolveThinkingLevelMap(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'], OFFICIAL),
    ).toEqual({ off: 'none', minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: 'max' });
  });

  it('drops an official level the endpoint rejects', () => {
    expect(resolveThinkingLevelMap(['high', 'max'], OFFICIAL)).toEqual({
      off: null,
      minimal: null,
      low: null,
      medium: null,
      high: 'high',
      xhigh: null,
      max: 'max',
    });
  });

  it('honors an official off: null and an explicit provider off value', () => {
    expect(resolveThinkingLevelMap(['none', 'high'], { off: null, high: 'high' })).toMatchObject({ off: null });
    expect(resolveThinkingLevelMap(['none', 'high'], { off: 'none', high: 'high' })).toMatchObject({ off: 'none' });
  });

  it('needs accepted effort names to decide anything', () => {
    expect(resolveThinkingLevelMap(undefined, OFFICIAL)).toBeUndefined();
    expect(resolveThinkingLevelMap([], OFFICIAL)).toBeUndefined();
  });

  it('falls back to every accepted value when no official map exists', () => {
    expect(resolveThinkingLevelMap(['none', 'low', 'high'])).toMatchObject({
      off: 'none',
      minimal: null,
      low: 'low',
      medium: null,
      high: 'high',
      xhigh: null,
      max: null,
    });
  });
});

describe('probeSupportedEfforts', () => {
  it('learns the list from a single rejected sentinel request', async () => {
    requests = [];
    respond = () => ({ status: 400, body: { error: { message: ALIYUN } } });
    expect(await probeSupportedEfforts(target())).toEqual([
      'none',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
      'ultra',
    ]);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      url: '/v1/chat/completions',
      authorization: 'Bearer secret',
      body: {
        model: 'probe-model',
        stream: false,
        reasoning_effort: '__probe__',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'ping' }],
      },
    });
  });

  it('asks each candidate when the rejection names no values', async () => {
    requests = [];
    const allowed = new Set(['low', 'high']);
    respond = ({ body }) => {
      const effort = body.reasoning_effort as string;
      if (effort === '__probe__') return { status: 400, body: { error: { message: 'invalid reasoning_effort' } } };
      return allowed.has(effort)
        ? { status: 200, body: { choices: [] } }
        : { status: 400, body: { error: { message: 'invalid reasoning_effort' } } };
    };
    expect(await probeSupportedEfforts(target())).toEqual(['low', 'high']);
    // sentinel + none/minimal/low/medium/high/xhigh/max + off alias
    expect(requests.map((request) => request.body.reasoning_effort)).toEqual([
      '__probe__',
      'none',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
      'off',
    ]);
  });

  it('skips the off alias when none is accepted', async () => {
    requests = [];
    respond = ({ body }) => {
      const effort = body.reasoning_effort as string;
      if (effort === '__probe__') return { status: 400, body: { error: { message: 'bad reasoning_effort' } } };
      return effort === 'none' || effort === 'high'
        ? { status: 200, body: {} }
        : { status: 400, body: { error: { message: 'bad reasoning_effort' } } };
    };
    expect(await probeSupportedEfforts(target())).toEqual(['none', 'high']);
    expect(requests.map((request) => request.body.reasoning_effort)).not.toContain('off');
  });

  it('learns nothing from a server that accepts unknown values', async () => {
    requests = [];
    respond = () => ({ status: 200, body: { choices: [] } });
    expect(await probeSupportedEfforts(target())).toBeUndefined();
    expect(requests).toHaveLength(1);
  });

  it('stops when the failure is not about the effort value', async () => {
    requests = [];
    respond = () => ({ status: 401, body: { error: { message: 'invalid api key' } } });
    expect(await probeSupportedEfforts(target())).toBeUndefined();
    expect(requests).toHaveLength(1);
  });

  it('does not judge candidate values by non-validation failures', async () => {
    requests = [];
    respond = ({ body }) => {
      const effort = body.reasoning_effort as string;
      if (effort === '__probe__') return { status: 400, body: { error: { message: 'invalid reasoning_effort' } } };
      return { status: 429, body: { error: { message: 'rate limited' } } };
    };
    expect(await probeSupportedEfforts(target())).toBeUndefined();
    expect(requests).toHaveLength(2);
  });

  it('retries with max_completion_tokens for models that reject max_tokens', async () => {
    requests = [];
    respond = ({ body }) => {
      if ('max_tokens' in body)
        return {
          status: 400,
          body: {
            error: {
              message:
                "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
            },
          },
        };
      return { status: 400, body: { error: { message: OPENAI } } };
    };
    expect(await probeSupportedEfforts(target())).toEqual(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
    expect(requests).toHaveLength(2);
    expect(requests[1].body).toMatchObject({ max_completion_tokens: 16, reasoning_effort: '__probe__' });
  });

  it('asks the responses endpoint in its own shape', async () => {
    requests = [];
    respond = () => ({ status: 400, body: { error: { message: OPENAI } } });
    expect(await probeSupportedEfforts(target({ api: 'openai-responses' }))).toContain('high');
    expect(requests[0]).toMatchObject({
      url: '/v1/responses',
      body: { model: 'probe-model', input: 'ping', max_output_tokens: 16, reasoning: { effort: '__probe__' } },
    });
  });

  it('does not probe APIs that express reasoning as a token budget', async () => {
    requests = [];
    expect(await probeSupportedEfforts(target({ api: 'anthropic-messages' }))).toBeUndefined();
    expect(requests).toHaveLength(0);
  });
});

describe('probeThinkingLevels', () => {
  it('keys the maps by model and keeps going past a failing model', async () => {
    requests = [];
    respond = ({ body }) => {
      if (body.model === 'broken') return { status: 500, body: { error: { message: 'boom' } } };
      return { status: 400, body: { error: { message: ALIYUN } } };
    };
    const levels = await probeThinkingLevels([
      target({ model: 'broken' }),
      target({ model: 'first' }),
      target({ model: 'second' }),
    ]);
    expect([...levels.keys()].sort()).toEqual(['first', 'second']);
    expect(levels.get('first')).toMatchObject({ off: 'none', high: 'high', max: 'max' });
  });

  it('trims a probed list to the model’s official levels when one is supplied', async () => {
    respond = () => ({ status: 400, body: { error: { message: ALIYUN } } });
    const levels = await probeThinkingLevels([
      target({
        model: 'known',
        official: { minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: 'max' },
      }),
    ]);
    expect(levels.get('known')).toEqual({
      off: 'none',
      minimal: null,
      low: 'low',
      medium: null,
      high: 'high',
      xhigh: null,
      max: 'max',
    });
  });
});
