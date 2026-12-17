// Drives the real @anthropic-ai/sdk client against the local mock server. No network beyond 127.0.0.1.
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';
import { createMemoryLogger } from '../../src/log';
import { RefusalFallbackSupport, describeChatError, runChatTurn, type ChatTurnOutcome } from '../../src/provider/chat';
import { createClient } from '../../src/provider/client';
import { TOOL_REQUIRED_NUDGE, prepareRequest, type MessageLike, type ToolLike } from '../../src/provider/convert';
import { FastSpeedState } from '../../src/provider/fastState';
import { runFastProbe, runSpeedBenchmark } from '../../src/provider/probe';
import { CONTEXT_LIMIT_NOTICE, EMPTY_REPLY_NOTICE, OUTPUT_LIMIT_NOTICE } from '../../src/provider/stream';
import { DEFAULT_PROVIDER_CONFIG, FastOpusError, REFUSAL_FALLBACK_BETA, type ModelKind, type ProviderConfig } from '../../src/provider/types';
import { apiError, midStreamError, sse, startMockAnthropic, type MockAnthropicServer } from '../mock/anthropicServer';
import { TextPart, ToolCallPart, ToolResultPart, assistant, collector, isThinkingPart, recordingFactory, textOf, user, type FakePart } from './providerFakes';

const DUMMY_KEY = 'sk-ant-test-provider-dummy';

// The machine running these tests may have real credentials and a proxy base URL in its environment.
// Clear them for this process only, and point the SDK's profile lookup at an empty temp dir, so nothing
// real can be picked up even by the no-key test. Every client below also gets an explicit mock base URL.
for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_PROFILE', 'ANTHROPIC_FEDERATION_RULE_ID', 'ANTHROPIC_IDENTITY_TOKEN_FILE']) {
  delete process.env[name];
}
const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fast-opus-provider-test-'));
process.env.ANTHROPIC_CONFIG_DIR = configDir;

let mock: MockAnthropicServer;
let client: Anthropic;
let speedState: FastSpeedState;
let log: ReturnType<typeof createMemoryLogger>;
/** Delays runChatTurn asked to wait (the injected sleep returns at once). */
let sleeps: number[];
let refusalFallback: RefusalFallbackSupport;

before(async () => {
  mock = await startMockAnthropic();
});
after(async () => {
  await mock.close();
  fs.rmSync(configDir, { recursive: true, force: true });
});
beforeEach(() => {
  mock.requests.length = 0;
  client = createClient({ apiKey: DUMMY_KEY, baseUrl: mock.url });
  speedState = new FastSpeedState();
  log = createMemoryLogger();
  sleeps = [];
  refusalFallback = new RefusalFallbackSupport();
});

interface TurnOptions {
  model?: ModelKind;
  apiModel?: string;
  config?: Partial<ProviderConfig>;
  messages?: MessageLike[];
  tools?: ToolLike[];
  toolMode?: number;
  effort?: ProviderConfig['effort'];
  signal?: AbortSignal;
  withThinking?: boolean;
  progress?: { parts: FakePart[]; report(p: FakePart): void };
}

async function turn(opts: TurnOptions = {}): Promise<{ outcome: ChatTurnOutcome; parts: FakePart[] }> {
  const progress = opts.progress ?? collector();
  const config = { ...DEFAULT_PROVIDER_CONFIG, baseUrl: mock.url, ...opts.config };
  const prepared = prepareRequest(opts.messages ?? [user(new TextPart('Hello'))], {
    tools: opts.tools,
    toolMode: opts.toolMode,
    isThinkingPart,
  });
  const outcome = await runChatTurn(
    { client, speedState, log, refusalFallback, sleep: async (ms) => void sleeps.push(ms) },
    {
      apiModel: opts.apiModel,
      model: opts.model ?? 'fast',
      prepared,
      config,
      effort: opts.effort ?? config.effort,
      factory: recordingFactory(opts.withThinking ?? true),
      progress,
      signal: opts.signal,
    },
  );
  return { outcome, parts: progress.parts };
}

const bodyAt = (i: number) => mock.requests[i].body;
const usagePart = (parts: FakePart[]) => parts.find((p): p is Extract<FakePart, { kind: 'data' }> => p.kind === 'data' && p.mimeType === 'usage');

describe('provider request fields', () => {
  it('fast model with refusal fallback: beta endpoint, speed fast, adaptive thinking, effort, cache_control, no sampling params', async () => {
    const { outcome, parts } = await turn({ effort: 'xhigh' });
    assert.equal(outcome.kind, 'done');
    assert.equal(mock.requests.length, 1);
    const req = mock.requests[0];
    assert.equal(req.path.split('?')[0], '/v1/messages');
    assert.equal(req.headers['anthropic-beta'], REFUSAL_FALLBACK_BETA);
    assert.equal(req.headers.authorization, `Bearer ${DUMMY_KEY}`);
    const b = req.body;
    assert.equal(b.model, 'claude-opus-5-5');
    assert.equal(b.speed, 'fast');
    assert.equal(b.max_tokens, 128_000);
    assert.equal(b.stream, true);
    assert.deepEqual(b.thinking, { type: 'adaptive', display: 'summarized' });
    assert.deepEqual(b.output_config, { effort: 'xhigh' });
    assert.deepEqual(b.cache_control, { type: 'ephemeral' });
    assert.equal(b.fallbacks, 'default');
    assert.equal(b.betas, undefined, 'betas travel as a header, not in the body');
    for (const k of ['temperature', 'top_p', 'top_k', 'tools', 'tool_choice', 'system']) assert.ok(!(k in b), `unexpected ${k}`);
    assert.ok(!Object.keys(b).some((k) => k.startsWith('_')));
    assert.equal(textOf(parts), 'Hello from mock');
  });

  it('Fable fast sends its own model id with speed fast and is not flagged as a refusal fallback', async () => {
    mock.enqueue(sse({ model: 'claude-fable-5-2', blocks: [{ type: 'text', text: 'Hi from Fable' }] }));
    const { outcome, parts } = await turn({ apiModel: 'claude-fable-5-2' });
    assert.equal(outcome.kind, 'done');
    const b = bodyAt(0);
    assert.equal(b.model, 'claude-fable-5-2');
    assert.equal(b.speed, 'fast');
    if (outcome.kind === 'done') {
      assert.equal(outcome.turn.fallbackModel, undefined);
      assert.equal(outcome.info.requestedModel, 'claude-fable-5-2');
      assert.ok(Math.abs((outcome.info.costUsd ?? 0) - (100 * 16 + 42 * 80) / 1e6) < 1e-12);
    }
    assert.equal(textOf(parts), 'Hi from Fable');
  });

  it('standard model omits speed; refusalFallback off uses the plain endpoint; showThinking off sends display omitted', async () => {
    await turn({ model: 'standard', config: { refusalFallback: false, showThinking: false, maxOutputTokens: 1234 } });
    const req = mock.requests[0];
    assert.equal(req.path, '/v1/messages');
    assert.equal(req.headers['anthropic-beta'], undefined);
    assert.ok(!('speed' in req.body));
    assert.ok(!('fallbacks' in req.body));
    assert.equal(req.body.max_tokens, 1234);
    assert.deepEqual(req.body.thinking, { type: 'adaptive', display: 'omitted' });
  });

  it('sends system, sanitized tools with tool_choice auto, and the toolMode Required nudge', async () => {
    mock.enqueue(sse({ blocks: [{ type: 'tool_use', id: 'toolu_1', name: 'my_tool', inputJson: '{"q":"x"}' }] }));
    const { parts } = await turn({
      messages: [{ role: 3, content: [new TextPart('Be brief.')] }, user(new TextPart('use the tool'))],
      tools: [{ name: 'my.tool', description: 'does things', inputSchema: { type: 'object', properties: { q: { type: 'string' } } } }],
      toolMode: 2,
    });
    const b = bodyAt(0);
    assert.equal(b.system, 'Be brief.');
    assert.deepEqual(b.tool_choice, { type: 'auto' });
    assert.deepEqual(b.tools, [{ name: 'my_tool', description: 'does things', input_schema: { type: 'object', properties: { q: { type: 'string' } } } }]);
    const messages = b.messages as Array<{ role: string; content: unknown }>;
    assert.deepEqual(messages.at(-1), { role: 'system', content: TOOL_REQUIRED_NUDGE });
    // The reusable cache entry ends on the last user block, before the per-request nudge.
    assert.deepEqual((messages.at(-2)?.content as Array<Record<string, unknown>>).at(-1), { type: 'text', text: 'use the tool', cache_control: { type: 'ephemeral' } });
    assert.deepEqual(parts.filter((p) => p.kind === 'toolCall'), [{ kind: 'toolCall', callId: 'toolu_1', name: 'my.tool', input: { q: 'x' } }]);
  });

  it('toolMode Required without a tool call in the response is an error', async () => {
    await assert.rejects(
      turn({ tools: [{ name: 't', description: 'd' }], toolMode: 2 }),
      (e: unknown) => e instanceof FastOpusError && e.code === 'tool-required',
    );
  });

  it('round-trips a tool result in history', async () => {
    await turn({
      messages: [user(new TextPart('q')), assistant(new ToolCallPart('toolu_9', 'x', { a: 1 })), user(new ToolResultPart('toolu_9', [new TextPart('result!')]))],
      tools: [{ name: 'x', description: 'x' }],
    });
    const messages = bodyAt(0).messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    assert.deepEqual(messages.map((m) => m.role), ['user', 'assistant', 'user']);
    assert.equal(messages[2].content[0].type, 'tool_result');
    assert.equal(messages[2].content[0].tool_use_id, 'toolu_9');
  });
});

describe('provider streaming', () => {
  it('streams text and thinking (with an id and a done marker) and reports usage with the observed speed', async () => {
    mock.enqueue(
      sse({
        blocks: [{ type: 'thinking', thinking: 'pondering' }, { type: 'text', text: 'The answer is 42.', chunks: 3 }],
        inputTokens: 10,
        cacheReadTokens: 90,
        outputTokens: 7,
      }),
    );
    const { outcome, parts } = await turn();
    const thinking = parts.filter((p) => p.kind === 'thinking');
    assert.equal(thinking.length, 2);
    assert.equal(thinking[0].kind === 'thinking' && thinking[0].value, 'pondering');
    assert.ok(thinking[0].kind === 'thinking' && thinking[0].id.length > 0);
    assert.deepEqual(thinking[1].kind === 'thinking' && thinking[1].metadata, { vscode_reasoning_done: true });
    assert.equal(textOf(parts), 'The answer is 42.');
    assert.ok(parts.filter((p) => p.kind === 'text').length >= 3, 'text arrives incrementally');
    assert.deepEqual(usagePart(parts)?.json, { prompt_tokens: 100, completion_tokens: 7, total_tokens: 107, prompt_tokens_details: { cached_tokens: 90 } });
    assert.equal(outcome.kind === 'done' && outcome.info.observedSpeed, 'fast');
    assert.equal(outcome.kind === 'done' && outcome.info.requestedSpeed, 'fast');
    assert.equal(outcome.kind === 'done' && outcome.info.outputTokens, 7);
    assert.equal(outcome.kind === 'done' && outcome.info.inputTokens, 100);
    // Opus 5.5 fast: 10 uncached and 90 cache-read input tokens, 7 output tokens.
    const expected = (10 * 8 + 90 * 8 * 0.05 + 7 * 40) / 1e6;
    assert.ok(outcome.kind === 'done' && Math.abs((outcome.info.costUsd ?? 0) - expected) < 1e-12);
  });

  it('skips thinking when the runtime has no thinking part class', async () => {
    mock.enqueue(sse({ blocks: [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text: 'ok' }] }));
    const { parts } = await turn({ withThinking: false });
    assert.ok(!parts.some((p) => p.kind === 'thinking'));
    assert.equal(textOf(parts), 'ok');
  });

  it('reports observed usage.speed, not the requested one', async () => {
    mock.enqueue(sse({ speed: 'standard', blocks: [{ type: 'text', text: 'x' }] }));
    const { outcome } = await turn();
    assert.equal(bodyAt(0).speed, 'fast');
    assert.ok(outcome.kind === 'done');
    assert.equal(outcome.info.requestedSpeed, 'fast');
    assert.equal(outcome.info.observedSpeed, 'standard');
  });

  it('buffers tool input until the stop reason and emits validated calls with the original name, after the text', async () => {
    mock.enqueue(
      sse({
        blocks: [
          { type: 'text', text: 'Let me check.' },
          { type: 'tool_use', id: 'toolu_a', name: 'read_file', inputJson: '{"path":"src/a.ts","lines":[1,2]}' },
          { type: 'tool_use', id: 'toolu_b', name: 'read_file', inputJson: '' },
        ],
      }),
    );
    const { parts } = await turn({ tools: [{ name: 'read.file', description: 'r' }] });
    const kinds = parts.map((p) => p.kind);
    assert.ok(kinds.lastIndexOf('text') < kinds.indexOf('toolCall'));
    assert.deepEqual(parts.filter((p) => p.kind === 'toolCall'), [
      { kind: 'toolCall', callId: 'toolu_a', name: 'read.file', input: { path: 'src/a.ts', lines: [1, 2] } },
      { kind: 'toolCall', callId: 'toolu_b', name: 'read.file', input: {} },
    ]);
  });

  it('invalid or non-object tool input is an error and no call is emitted', async () => {
    mock.enqueue(sse({ blocks: [{ type: 'tool_use', id: 'toolu_x', name: 't', inputJson: '[1,2]' }] }));
    const progress = collector();
    await assert.rejects(turn({ tools: [{ name: 't', description: 'd' }], progress }), (e: unknown) => e instanceof FastOpusError && e.code === 'bad-tool-input');
    assert.ok(!progress.parts.some((p) => p.kind === 'toolCall'));
  });
});

describe('provider stop reasons', () => {
  it('max_tokens with a pending tool call throws a truncation error and emits no call', async () => {
    mock.enqueue(sse({ stopReason: 'max_tokens', blocks: [{ type: 'text', text: 'Working' }, { type: 'tool_use', id: 'toolu_t', name: 't', inputJson: '{"a":' }] }));
    const progress = collector();
    await assert.rejects(turn({ tools: [{ name: 't', description: 'd' }], progress }), (e: unknown) => e instanceof FastOpusError && e.code === 'truncated' && /truncated/.test(e.message));
    assert.ok(!progress.parts.some((p) => p.kind === 'toolCall'));
  });

  it('refusal reports a short notice with the category and drops tool calls', async () => {
    mock.enqueue(
      sse({
        stopReason: 'refusal',
        stopDetails: { type: 'refusal', category: 'cyber', explanation: null },
        blocks: [{ type: 'text', text: 'Partial' }, { type: 'tool_use', id: 'toolu_r', name: 't', inputJson: '{}' }],
      }),
    );
    const { parts } = await turn({ tools: [{ name: 't', description: 'd' }] });
    assert.match(textOf(parts), /declined.*category: cyber/);
    assert.ok(!parts.some((p) => p.kind === 'toolCall'));
  });

  it('a mid-stream refusal fallback block is announced and tool calls before it are dropped', async () => {
    mock.enqueue(
      sse({
        // Mid-stream: message_start still names the requested model; the block marks the switch.
        model: 'claude-opus-5-5',
        blocks: [
          { type: 'tool_use', id: 'toolu_old', name: 't', inputJson: '{}' },
          { type: 'fallback', from: 'claude-opus-5-5', to: 'claude-opus-4-8' },
          { type: 'text', text: 'Fallback answer' },
        ],
        stopReason: 'end_turn',
      }),
    );
    const { parts, outcome } = await turn({ tools: [{ name: 't', description: 'd' }] });
    assert.match(textOf(parts), /continuing on claude-opus-4-8/);
    assert.match(textOf(parts), /Fallback answer$/);
    assert.ok(!parts.some((p) => p.kind === 'toolCall'));
    assert.equal(outcome.kind === 'done' && outcome.turn.fallbackModel, 'claude-opus-4-8');
    assert.equal(textOf(parts).match(/claude-opus-4-8/g)?.length, 1, 'one notice');
  });

  it('a pre-output fallback (message_start names the fallback model, block first) gives exactly one notice', async () => {
    mock.enqueue(sse({ model: 'claude-opus-4-8', blocks: [{ type: 'fallback', from: 'claude-opus-5-5', to: 'claude-opus-4-8' }, { type: 'text', text: 'Answer' }] }));
    const { parts, outcome } = await turn();
    assert.equal(textOf(parts).match(/claude-opus-4-8/g)?.length, 1);
    assert.match(textOf(parts), /continuing on claude-opus-4-8/);
    assert.equal(outcome.kind === 'done' && outcome.turn.fallbackModel, 'claude-opus-4-8');
  });

  it('a sticky-routed turn (no fallback block, message_start names another model) is announced', async () => {
    mock.enqueue(sse({ model: 'claude-opus-4-8', speed: 'standard', blocks: [{ type: 'text', text: 'Sticky answer' }] }));
    const { parts, outcome } = await turn();
    const text = textOf(parts);
    assert.match(text, /^_\(Answered by claude-opus-4-8, the refusal fallback model/);
    assert.match(text, /Sticky answer$/);
    assert.ok(outcome.kind === 'done');
    assert.equal(outcome.turn.fallbackModel, 'claude-opus-4-8');
    assert.equal(outcome.info.model, 'claude-opus-4-8');
    // Priced as the model that answered: 100 input and 42 output tokens at Opus 4.8 standard prices.
    assert.ok(Math.abs((outcome.info.costUsd ?? 0) - (100 * 5 + 42 * 25) / 1e6) < 1e-12);
  });

  it('usage.iterations with a fallback_message entry also marks a fallback-served turn', async () => {
    mock.enqueue(sse({ model: 'claude-opus-5-5', iterations: [{ type: 'fallback_message' }], blocks: [{ type: 'text', text: 'x' }] }));
    const { parts, outcome } = await turn();
    assert.match(textOf(parts), /refusal fallback model/);
    assert.equal(outcome.kind === 'done' && outcome.turn.fallbackModel, 'claude-opus-5-5');
  });

  it('max_tokens and context-window stops without a tool call end with a notice', async () => {
    mock.enqueue(sse({ stopReason: 'max_tokens', blocks: [{ type: 'text', text: 'long...' }] }));
    let r = await turn();
    assert.equal(r.outcome.kind === 'done' && r.outcome.turn.stopReason, 'max_tokens');
    assert.ok(textOf(r.parts).endsWith(OUTPUT_LIMIT_NOTICE));
    mock.enqueue(sse({ stopReason: 'model_context_window_exceeded', blocks: [{ type: 'thinking', thinking: 'hmm' }] }));
    r = await turn();
    assert.equal(textOf(r.parts), CONTEXT_LIMIT_NOTICE);
  });

  it('a thinking-only reply gets a short notice instead of an empty answer', async () => {
    mock.enqueue(sse({ blocks: [{ type: 'thinking', thinking: 'only thoughts' }] }));
    const { parts } = await turn();
    assert.equal(textOf(parts), EMPTY_REPLY_NOTICE);
  });

  it('a stop reason other than tool_use/end_turn with a pending tool call runs nothing', async () => {
    mock.enqueue(sse({ stopReason: 'pause_turn', blocks: [{ type: 'tool_use', id: 'toolu_p', name: 't', inputJson: '{}' }] }));
    const progress = collector();
    await assert.rejects(turn({ tools: [{ name: 't', description: 'd' }], progress }), (e: unknown) => e instanceof FastOpusError && e.code === 'truncated' && /pause_turn/.test(e.message));
    assert.ok(!progress.parts.some((p) => p.kind === 'toolCall'));
  });
});

describe('provider usage and incomplete streams', () => {
  it('message_delta usage without input/cache counters keeps the message_start values (numeric usage part)', async () => {
    mock.enqueue(sse({ omitUsageCounters: true, inputTokens: 10, cacheReadTokens: 90, outputTokens: 12, blocks: [{ type: 'text', text: 'hi' }] }));
    const { parts, outcome } = await turn();
    const usage = usagePart(parts)?.json as Record<string, unknown>;
    for (const key of ['prompt_tokens', 'completion_tokens', 'total_tokens']) assert.equal(typeof usage[key], 'number', key);
    assert.deepEqual(usage, { prompt_tokens: 100, completion_tokens: 12, total_tokens: 112, prompt_tokens_details: { cached_tokens: 90 } });
    assert.ok(outcome.kind === 'done');
    assert.equal(outcome.turn.inputTokens, 10);
    assert.equal(outcome.turn.cacheReadTokens, 90);
  });

  it('a stream that ends after content without message_delta/message_stop is an error and runs no tool call', async () => {
    const cut = () => sse({ endAfterContent: true, blocks: [{ type: 'text', text: 'Partial' }, { type: 'tool_use', id: 'toolu_1', name: 'rm', inputJson: '{"path":"x"}' }] });
    mock.enqueue(cut());
    const progress = collector();
    // Output was already shown, so it is not retried.
    await assert.rejects(
      turn({ tools: [{ name: 'rm', description: 'd' }], progress }),
      (e: unknown) => e instanceof FastOpusError && e.code === 'incomplete' && /ended before Claude finished/.test(e.message),
    );
    assert.ok(!progress.parts.some((p) => p.kind === 'toolCall'));
    assert.ok(!progress.parts.some((p) => p.kind === 'data'), 'no usage part for an incomplete reply');
    assert.equal(mock.requests.length, 1);
  });

  it('a cut stream before any output is retried at fast speed', async () => {
    mock.enqueue(sse({ endAfterContent: true, blocks: [{ type: 'tool_use', id: 'toolu_1', name: 'rm', inputJson: '{"path":"x"}' }] }));
    const { parts, outcome } = await turn({ tools: [{ name: 'rm', description: 'd' }] });
    assert.equal(mock.requests.length, 2);
    assert.equal(bodyAt(1).speed, 'fast');
    assert.equal(textOf(parts), 'Hello from mock');
    assert.ok(!parts.some((p) => p.kind === 'toolCall'));
    assert.equal(outcome.kind === 'done' && outcome.fellBack, false);
  });
});

describe('provider fast fallback', () => {
  it('429 with retry-after: retries once at standard speed and enters cooldown for that long', async () => {
    mock.enqueue(apiError(429, 'rate_limit_error', 'Fast mode rate limit exceeded', { headers: { 'retry-after': '120' } }));
    const before = Date.now();
    const { outcome, parts } = await turn();
    assert.equal(mock.requests.length, 2, 'fast attempt has maxRetries 0, then exactly one standard retry');
    assert.equal(bodyAt(0).speed, 'fast');
    assert.ok(!('speed' in bodyAt(1)));
    assert.ok(outcome.kind === 'done' && outcome.fellBack && outcome.requestedSpeed === 'standard');
    assert.equal(outcome.info.observedSpeed, 'standard');
    assert.equal(textOf(parts), 'Hello from mock');
    const state = speedState.get();
    assert.equal(state.kind, 'cooldown');
    assert.ok(state.kind === 'cooldown' && state.until >= before + 120_000 && state.until <= Date.now() + 120_000);

    // Sticky: the next request stays standard without trying fast first.
    mock.requests.length = 0;
    await turn();
    assert.equal(mock.requests.length, 1);
    assert.ok(!('speed' in bodyAt(0)));
  });

  it('529 overloaded falls back with the default 60 s cooldown', async () => {
    mock.enqueue(apiError(529, 'overloaded_error', 'Overloaded'));
    const { outcome } = await turn();
    assert.equal(mock.requests.length, 2);
    assert.ok(outcome.kind === 'done' && outcome.fellBack);
    const state = speedState.get();
    assert.ok(state.kind === 'cooldown' && state.until - Date.now() > 55_000 && state.until - Date.now() <= 60_000);
  });

  it('speed-unsupported 400 gives standard-only once the standard retry worked', async () => {
    mock.enqueue(apiError(400, 'invalid_request_error', 'This model does not support the `speed` parameter.'));
    const { outcome } = await turn();
    assert.equal(mock.requests.length, 2);
    assert.ok(outcome.kind === 'done' && outcome.fellBack);
    const state = speedState.get();
    assert.equal(state.kind, 'standard-only');
    assert.equal(state.kind === 'standard-only' && state.reason, 'This model does not support the `speed` parameter.');
  });

  it('a 400 that mentions speed but fails at standard speed too does not make the state sticky', async () => {
    const bad = apiError(400, 'invalid_request_error', 'tools.0.input_schema.properties.speed: invalid schema');
    mock.enqueue(bad, bad);
    await assert.rejects(turn(), /invalid schema/);
    assert.equal(mock.requests.length, 2);
    assert.equal(speedState.get().kind, 'fast');
  });

  it('a 403 saying the organization has no fast mode falls back like a speed rejection', async () => {
    mock.enqueue(apiError(403, 'permission_error', 'Your organization does not have access to fast mode.'));
    const { outcome } = await turn();
    assert.ok(outcome.kind === 'done' && outcome.fellBack);
    assert.equal(speedState.get().kind, 'standard-only');
  });

  it('a short retry-after (<= 3 s) is waited out once and retried fast, keeping the fast cache', async () => {
    mock.enqueue(apiError(429, 'rate_limit_error', 'Fast mode rate limit exceeded', { headers: { 'retry-after': '2' } }));
    const { outcome } = await turn();
    assert.deepEqual(sleeps, [2000]);
    assert.equal(mock.requests.length, 2);
    assert.equal(bodyAt(0).speed, 'fast');
    assert.equal(bodyAt(1).speed, 'fast');
    assert.ok(outcome.kind === 'done' && !outcome.fellBack && outcome.requestedSpeed === 'fast');
    assert.equal(speedState.get().kind, 'fast');
  });

  it('rate-limited again after the short wait: falls back with at least the default cooldown', async () => {
    const short = apiError(429, 'rate_limit_error', 'Fast mode rate limit exceeded', { headers: { 'retry-after': '1' } });
    mock.enqueue(short, short);
    const { outcome } = await turn();
    assert.deepEqual(sleeps, [1000]);
    assert.equal(mock.requests.length, 3);
    assert.ok(!('speed' in bodyAt(2)));
    assert.ok(outcome.kind === 'done' && outcome.fellBack);
    const state = speedState.get();
    assert.ok(state.kind === 'cooldown' && state.until - Date.now() > 55_000, JSON.stringify(state));
  });

  it('a transient 500 on the fast attempt is retried at fast speed and leaves the state alone', async () => {
    mock.enqueue(apiError(500, 'api_error', 'Internal server error'));
    const { outcome } = await turn();
    assert.equal(mock.requests.length, 2);
    assert.equal(bodyAt(0).speed, 'fast');
    assert.equal(bodyAt(1).speed, 'fast');
    assert.ok(outcome.kind === 'done' && !outcome.fellBack);
    assert.equal(sleeps.length, 1);
    assert.equal(speedState.get().kind, 'fast');
  });

  it('503, a connection reset and a mid-stream api_error before output are retried; retries are bounded', async () => {
    mock.enqueue(apiError(503, 'api_error', 'Service unavailable'), { type: 'reset' });
    let r = await turn();
    assert.equal(mock.requests.length, 3);
    assert.ok(r.outcome.kind === 'done');
    assert.deepEqual(mock.requests.map((q) => q.body.speed), ['fast', 'fast', 'fast']);

    mock.requests.length = 0;
    mock.enqueue(midStreamError({ blocks: [] }, 'api_error', 'Internal error inside the stream'));
    r = await turn();
    assert.equal(mock.requests.length, 2);
    assert.ok(r.outcome.kind === 'done');

    mock.requests.length = 0;
    const err = apiError(500, 'api_error', 'still broken');
    mock.enqueue(err, err, err);
    await assert.rejects(turn(), /still broken/);
    assert.equal(mock.requests.length, 3, 'one attempt plus two retries');
  });

  it('500 then 429: the transient retry still takes the standard fallback and cooldown', async () => {
    mock.enqueue(apiError(500, 'api_error', 'Internal server error'), apiError(429, 'rate_limit_error', 'Fast mode rate limit exceeded', { headers: { 'retry-after': '30' } }));
    const { outcome } = await turn();
    assert.equal(mock.requests.length, 3);
    assert.deepEqual(mock.requests.map((q) => q.body.speed ?? null), ['fast', 'fast', null]);
    assert.ok(outcome.kind === 'done' && outcome.fellBack);
    assert.equal(speedState.get().kind, 'cooldown');
  });

  it('a rejected refusal-fallback beta is retried once without it and remembered for the session', async () => {
    mock.enqueue(apiError(400, 'invalid_request_error', 'Unexpected value(s) `server-side-fallback-2026-07-01` for the `anthropic-beta` header.'));
    const { outcome } = await turn();
    assert.ok(outcome.kind === 'done' && !outcome.fellBack);
    assert.equal(mock.requests.length, 2);
    assert.equal(mock.requests[0].headers['anthropic-beta'], REFUSAL_FALLBACK_BETA);
    assert.equal(mock.requests[1].headers['anthropic-beta'], undefined);
    assert.ok(!('fallbacks' in bodyAt(1)));
    assert.equal(bodyAt(1).speed, 'fast', 'still fast: this is not a speed problem');
    assert.equal(speedState.get().kind, 'fast');
    assert.ok(refusalFallback.unavailable);
    assert.ok(log.lines.some((l) => l.includes('fastOpus.refusalFallback')));
    mock.requests.length = 0;
    await turn();
    assert.equal(mock.requests[0].headers['anthropic-beta'], undefined, 'not tried again this session');
  });

  it('a 429 after output started is not retried', async () => {
    mock.enqueue(midStreamError({ blocks: [{ type: 'text', text: 'Some output' }] }, 'rate_limit_error', 'Rate limited mid-stream'));
    const progress = collector();
    await assert.rejects(turn({ progress }), /Rate limited mid-stream/);
    assert.equal(mock.requests.length, 1);
    assert.equal(textOf(progress.parts), 'Some output');
    assert.equal(speedState.get().kind, 'fast');
  });

  it('a spend-limit 429 is not a fallback', async () => {
    mock.enqueue(apiError(429, 'rate_limit_error', 'Monthly spend limit reached', { errorCode: 'enforced_spend_limit_reached' }));
    await assert.rejects(turn(), (e: unknown) => /spend limit/i.test(describeChatError(e).message));
    assert.equal(mock.requests.length, 1);
    assert.equal(speedState.get().kind, 'fast');
  });

  it('fallbackToStandard off: a speed-400 surfaces and the state stays fast', async () => {
    mock.enqueue(apiError(400, 'invalid_request_error', 'This model does not support the `speed` parameter.'));
    await assert.rejects(turn({ config: { fallbackToStandard: false } }), /speed/);
    assert.equal(mock.requests.length, 1);
    assert.equal(speedState.get().kind, 'fast');
  });

  it('a 403 keeps the server message and is not reported as a bad key', async () => {
    mock.enqueue(apiError(403, 'permission_error', 'This workspace is restricted to the EU region. Ask an admin to allow it.'));
    await assert.rejects(turn(), (e: unknown) => {
      const d = describeChatError(e);
      return d.code === 'forbidden' && d.message === 'Anthropic denied the request (403): This workspace is restricted to the EU region. Ask an admin to allow it.' && !/API key/.test(d.message);
    });
    assert.equal(mock.requests.length, 1);
    mock.enqueue(apiError(401, 'authentication_error', 'invalid x-api-key'));
    await assert.rejects(turn(), (e: unknown) => describeChatError(e).code === 'auth' && /Set Anthropic API Key/.test(describeChatError(e).message));
  });

  it('other errors surface with a readable message and no retry', async () => {
    mock.enqueue(apiError(400, 'invalid_request_error', 'messages: something else is wrong'));
    await assert.rejects(turn(), (e: unknown) => describeChatError(e).message === 'Anthropic API error (400): messages: something else is wrong');
    assert.equal(mock.requests.length, 1);
  });
});

describe('provider cancellation and credentials', () => {
  it('cancelling mid-stream finishes quietly and closes the connection', async () => {
    mock.enqueue(sse({ blocks: [{ type: 'text', text: 'abcdefghijklmnopqrstuvwxyz', chunks: 26 }] }, { delayMs: 20, hang: true }));
    const controller = new AbortController();
    const progress = {
      parts: [] as FakePart[],
      report(p: FakePart) {
        this.parts.push(p);
        if (this.parts.length === 2) controller.abort();
      },
    };
    const aborted = mock.waitForClientAbort();
    const { outcome } = await turn({ signal: controller.signal, progress });
    assert.equal(outcome.kind, 'cancelled');
    await aborted;
    assert.ok(progress.parts.length < 26);
    assert.equal(mock.requests.length, 1);
  });

  it('already-cancelled before the request starts sends nothing billable and returns cancelled', async () => {
    const controller = new AbortController();
    controller.abort();
    const { outcome } = await turn({ signal: controller.signal });
    assert.equal(outcome.kind, 'cancelled');
    assert.equal(mock.requests.length, 0, 'nothing was sent');
  });

  it('cancelling during a retry wait returns cancelled without another request', async () => {
    const controller = new AbortController();
    mock.enqueue(apiError(500, 'api_error', 'Internal server error'));
    const outcome = await runChatTurn(
      { client, speedState, log, sleep: async () => controller.abort() },
      {
        model: 'fast',
        prepared: prepareRequest([user(new TextPart('Hello'))], { isThinkingPart }),
        config: { ...DEFAULT_PROVIDER_CONFIG, baseUrl: mock.url },
        effort: 'high',
        factory: recordingFactory(),
        progress: collector(),
        signal: controller.signal,
      },
    );
    assert.equal(outcome.kind, 'cancelled');
    assert.equal(mock.requests.length, 1);
  });

  it('no stored key and no env credentials gives an actionable error', async () => {
    client = createClient({ apiKey: undefined, baseUrl: mock.url });
    await assert.rejects(turn(), (e: unknown) => {
      const d = describeChatError(e);
      return d.code === 'no-credentials' && d.message.includes('Run "Fast Claude: Set Anthropic API Key"');
    });
    assert.equal(mock.requests.length, 0);
  });

  it('the fast-mode probe sends a tiny fast request without retries and reports the observed speed', async () => {
    mock.enqueue(sse({ blocks: [{ type: 'text', text: 'OK' }], outputTokens: 3 }));
    const r = await runFastProbe(client);
    assert.equal(r.observedSpeed, 'fast');
    assert.equal(r.outputTokens, 3);
    assert.equal(r.text, 'OK');
    assert.deepEqual({ ...r.cost, costUsd: r.cost.costUsd?.toFixed(6) }, { costUsd: '0.000920', inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 3 });
    const b = bodyAt(0);
    assert.equal(b.speed, 'fast');
    assert.equal(b.max_tokens, 64);
    assert.equal(mock.requests[0].path, '/v1/messages');
  });

  it('the speed benchmark sends one fast and one standard request and reports the speedup', async () => {
    const text = 'word '.repeat(40);
    mock.enqueue(
      sse({ blocks: [{ type: 'text', text, chunks: 20 }], outputTokens: 400 }, { delayMs: 1 }),
      sse({ blocks: [{ type: 'text', text, chunks: 20 }], outputTokens: 400 }, { delayMs: 30 }),
    );
    const r = await runSpeedBenchmark(client);
    assert.equal(mock.requests.length, 2, 'no retries');
    assert.equal(bodyAt(0).speed, 'fast');
    assert.ok(!('speed' in bodyAt(1)));
    for (const i of [0, 1]) {
      assert.deepEqual(bodyAt(i).output_config, { effort: 'low' });
      assert.equal(mock.requests[i].path, '/v1/messages');
      assert.ok(!('fallbacks' in bodyAt(i)));
    }
    assert.equal(r.fast.observedSpeed, 'fast');
    assert.equal(r.standard.observedSpeed, 'standard');
    assert.equal(r.fast.outputTokens, 400);
    assert.equal(r.fast.cost.costUsd?.toFixed(4), '0.0168', 'fast prices');
    assert.equal(r.standard.cost.costUsd?.toFixed(4), '0.0084', 'standard prices');
    assert.ok(r.standard.generationMs > r.fast.generationMs, JSON.stringify(r));
    assert.ok(r.speedup !== undefined && r.speedup > 1, JSON.stringify(r));
  });
});
