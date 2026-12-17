import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  CANCELLED_TOOL_RESULT,
  CONTINUE_PROMPT,
  TOOL_REQUIRED_NUDGE,
  extractText,
  prepareRequest,
  prepareTools,
  sanitizeIdentifier,
} from '../../src/provider/convert';
import { buildModelInfos, modelRouteForId } from '../../src/provider/models';
import { readModelOptions, resolveEffort } from '../../src/provider/request';
import { IMAGE_TOKENS, PDF_PAGE_TOKENS, estimatePdfPages, estimateTokens } from '../../src/provider/tokenCount';
import { DEFAULT_PROVIDER_CONFIG, MODEL_IDS } from '../../src/provider/types';
import {
  DataPart,
  PromptTsxPart,
  TextPart,
  ThinkingPart,
  ToolCallPart,
  ToolResultPart,
  assistant,
  isThinkingPart,
  system,
  user,
} from './providerFakes';

const prep = (messages: Parameters<typeof prepareRequest>[0], options: Parameters<typeof prepareRequest>[1] = {}) =>
  prepareRequest(messages, { isThinkingPart, ...options });
const TOOLS = [{ name: 'tool', description: 'a tool' }];

describe('provider conversion', () => {
  it('joins every System-role message in order into top-level system, text parts only', () => {
    const r = prep([
      system(new TextPart('You are helpful.'), DataPart.text('ephemeral', 'cache_control')),
      user(new TextPart('hi')),
      system(new TextPart('Second instruction.')),
    ]);
    assert.equal(r.system, 'You are helpful.\n\nSecond instruction.');
    assert.deepEqual(r.messages, [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]);
  });

  it('omits system when there is none and drops empty and whitespace-only messages', () => {
    const r = prep([user(new TextPart('  ')), user(new TextPart('hello'))]);
    assert.equal(r.system, undefined);
    assert.deepEqual(r.messages, [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }]);
  });

  it('sanitizes tool names to the API pattern, keeps a reverse map, defaults the schema and strips $schema', () => {
    const t = prepareTools([
      { name: 'mcp.server/read file', description: 'Reads', inputSchema: { $schema: 'x', type: 'object', properties: { p: { type: 'string' } } } },
      { name: 'mcp.server_read file', description: '' },
      { name: 'x'.repeat(80), description: 'long' },
    ]);
    assert.deepEqual(t.tools.map((x) => x.name), ['mcp_server_read_file', 'mcp_server_read_file_2', 'x'.repeat(64)]);
    for (const tool of t.tools) assert.match(tool.name, /^[a-zA-Z0-9_-]{1,64}$/);
    assert.equal(t.originalNames.get('mcp_server_read_file'), 'mcp.server/read file');
    assert.equal(t.originalNames.get('mcp_server_read_file_2'), 'mcp.server_read file');
    assert.deepEqual(t.tools[0].input_schema, { type: 'object', properties: { p: { type: 'string' } } });
    assert.deepEqual(t.tools[1].input_schema, { type: 'object', properties: {} });
    assert.equal(t.tools[1].description, 'mcp.server_read file');
    assert.equal(sanitizeIdentifier(''), '_');
  });

  it('converts images to base64 image blocks and JSON/text data parts to text', () => {
    const png = new Uint8Array([137, 80, 78, 71]);
    const r = prep([
      user(
        new TextPart('look'),
        new DataPart(png, 'image/png'),
        DataPart.text('{"a":1}', 'application/json'),
        DataPart.text('notes', 'text/markdown'),
        DataPart.text('{}', 'stateful_marker'),
      ),
    ]);
    assert.deepEqual(r.messages[0].content, [
      { type: 'text', text: 'look' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: Buffer.from(png).toString('base64') } },
      { type: 'text', text: '{"a":1}' },
      { type: 'text', text: 'notes' },
    ]);
  });

  it('maps tool calls and results, with sanitized ids, original names, is_error and prompt-tsx text extraction', () => {
    const tsx = { node: { type: 1, ctor: 2, children: [{ type: 2, text: 'line one', priority: 1 }, { type: 2, text: 'line two', lineBreakBefore: true }] } };
    const r = prep(
      [
        user(new TextPart('read it')),
        assistant(new TextPart('ok'), new ToolCallPart('call:1', 'mcp.read', { path: 'a' })),
        user(new ToolResultPart('call:1', [new PromptTsxPart(tsx), new TextPart('tail')], true)),
      ],
      { tools: [{ name: 'mcp.read', description: 'read' }] },
    );
    assert.deepEqual(r.messages[1], {
      role: 'assistant',
      content: [
        { type: 'text', text: 'ok' },
        { type: 'tool_use', id: 'call_1', name: 'mcp_read', input: { path: 'a' } },
      ],
    });
    assert.deepEqual(r.messages[2], {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'call_1',
          is_error: true,
          content: [
            { type: 'text', text: 'line one\nline two' },
            { type: 'text', text: 'tail' },
          ],
        },
      ],
    });
    assert.equal(extractText({ some: { nested: 1 } }), '', 'structure without text never becomes raw JSON');
  });

  it('repairs pairing: orphan tool_result becomes text, a tool_use without result gets a cancelled is_error result', () => {
    const r = prep(
      [
        user(new TextPart('go')),
        assistant(new ToolCallPart('a', 'tool', {}), new ToolCallPart('b', 'tool', {})),
        user(new ToolResultPart('b', [new TextPart('B done')])),
        user(new ToolResultPart('zzz', [new TextPart('stray')]), new TextPart('next')),
      ],
      { tools: TOOLS },
    );
    assert.equal(r.messages.length, 3);
    assert.deepEqual(r.messages[2], {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'a', content: CANCELLED_TOOL_RESULT, is_error: true },
        { type: 'tool_result', tool_use_id: 'b', content: [{ type: 'text', text: 'B done' }] },
        { type: 'text', text: 'Tool result (zzz): stray' },
        { type: 'text', text: 'next' },
      ],
    });
  });

  it('merges consecutive same-role messages and puts tool_result blocks first', () => {
    const r = prep(
      [
        user(new TextPart('q')),
        assistant(new ToolCallPart('t1', 'tool', {})),
        assistant(new ToolCallPart('t2', 'tool', {})),
        user(new TextPart('extra context')),
        user(new ToolResultPart('t1', [new TextPart('1')])),
        user(new ToolResultPart('t2', [new TextPart('2')])),
      ],
      { tools: TOOLS },
    );
    assert.equal(r.messages.length, 3);
    assert.deepEqual(
      (r.messages[2].content as Array<{ type: string }>).map((b) => b.type),
      ['tool_result', 'tool_result', 'text'],
    );
  });

  it('prefill guard: history ending with assistant text gets a trailing "Continue." user turn', () => {
    const r = prep([user(new TextPart('hi')), assistant(new TextPart('partial answer'))]);
    assert.deepEqual(r.messages.at(-1), { role: 'user', content: [{ type: 'text', text: CONTINUE_PROMPT }] });
    assert.deepEqual(r.messages[1], { role: 'assistant', content: [{ type: 'text', text: 'partial answer' }] });
  });

  it('starts with a user turn even when history starts with the assistant', () => {
    const r = prep([assistant(new TextPart('earlier')), user(new TextPart('now'))]);
    assert.equal(r.messages[0].role, 'user');
    assert.equal(r.messages[1].role, 'assistant');
  });

  it('strips every thinking part from history without reordering the rest', () => {
    const r = prep([
      user(new TextPart('q')),
      assistant(new ThinkingPart('hmm', 't1', { signature: 's' }), new TextPart('a'), new ThinkingPart('more'), new TextPart('b')),
      user(new TextPart('q2')),
    ]);
    assert.deepEqual(r.messages[1].content, [
      { type: 'text', text: 'a' },
      { type: 'text', text: 'b' },
    ]);
    assert.ok(!JSON.stringify(r.messages).includes('hmm'));
  });

  it('tool call ids that differ only in invalid characters stay distinct and pair exactly', () => {
    const r = prep(
      [
        user(new TextPart('go')),
        assistant(new ToolCallPart('call:1', 'tool', { n: 1 }), new ToolCallPart('call.1', 'tool', { n: 2 })),
        user(new ToolResultPart('call.1', [new TextPart('second')]), new ToolResultPart('call:1', [new TextPart('first')])),
        assistant(new ToolCallPart('functions.read:0', 'tool', {})),
        user(new ToolResultPart('functions.read:0', [new TextPart('r1')])),
        assistant(new ToolCallPart('functions_read_0', 'tool', {})),
        user(new ToolResultPart('functions_read_0', [new TextPart('r2')])),
      ],
      { tools: TOOLS },
    );
    const blocks = r.messages.flatMap((m) => m.content as unknown as Array<Record<string, unknown>>);
    const uses = blocks.filter((b) => b.type === 'tool_use').map((b) => [b.id, (b.input as { n?: number }).n]);
    assert.deepEqual(uses, [['call_1', 1], ['call_1_2', 2], ['functions_read_0', undefined], ['functions_read_0_2', undefined]]);
    const results = blocks.filter((b) => b.type === 'tool_result').map((b) => [b.tool_use_id, (b.content as Array<{ text: string }>)[0].text]);
    assert.deepEqual(results, [['call_1_2', 'second'], ['call_1', 'first'], ['functions_read_0', 'r1'], ['functions_read_0_2', 'r2']]);
    for (const [id] of uses) assert.match(String(id), /^[a-zA-Z0-9_-]+$/);
    // Same history, same ids: the replayed prefix stays byte-identical.
    assert.deepEqual(prep([user(new TextPart('go')), assistant(new ToolCallPart('call:1', 'tool', {}), new ToolCallPart('call.1', 'tool', {}))], { tools: TOOLS }).messages[1], {
      role: 'assistant',
      content: [
        { type: 'tool_use', id: 'call_1', name: 'tool', input: {} },
        { type: 'tool_use', id: 'call_1_2', name: 'tool', input: {} },
      ],
    });
  });

  it('without tool definitions, tool calls and results in history become text', () => {
    const r = prep([
      user(new TextPart('summarize')),
      assistant(new TextPart('checking'), new ToolCallPart('c1', 'read_file', { path: 'a.ts' })),
      user(new ToolResultPart('c1', [new TextPart('file body')])),
    ]);
    assert.equal(r.tools.tools.length, 0);
    assert.ok(!JSON.stringify(r.messages).includes('"tool_use"') && !JSON.stringify(r.messages).includes('"tool_result"'));
    assert.deepEqual(r.messages[1].content, [
      { type: 'text', text: 'checking' },
      { type: 'text', text: '(Called tool "read_file" with input {"path":"a.ts"})' },
    ]);
    assert.deepEqual(r.messages[2].content, [{ type: 'text', text: 'Tool result (c1): file body' }]);
  });

  it('normalizes image/jpg and replaces unsupported images with a note', () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const r = prep([user(new DataPart(bytes, 'image/jpg'), new DataPart(bytes, 'image/bmp'), new TextPart('what is this?'))]);
    assert.deepEqual(r.messages[0].content, [
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: Buffer.from(bytes).toString('base64') } },
      { type: 'text', text: '[An image (image/bmp) was attached but omitted: only PNG, JPEG, GIF and WebP images are supported.]' },
      { type: 'text', text: 'what is this?' },
    ]);
  });

  it('toolMode Required appends a trailing system nudge after the last user message', () => {
    const r = prep([user(new TextPart('do it'))], { tools: [{ name: 't', description: 'd' }], toolMode: 2 });
    assert.equal(r.toolRequired, true);
    assert.deepEqual(r.messages.at(-1), { role: 'system', content: TOOL_REQUIRED_NUDGE });
    assert.equal(r.messages.at(-2)?.role, 'user');
    const auto = prep([user(new TextPart('do it'))], { tools: [{ name: 't', description: 'd' }], toolMode: 1 });
    assert.equal(auto.toolRequired, false);
    assert.equal(auto.messages.at(-1)?.role, 'user');
  });
});

describe('provider model options and effort', () => {
  it('drops _-prefixed modelOptions and never honours sampling parameters', () => {
    const r = readModelOptions({ _capturingTokenCorrelationId: 'x', _otelTraceContext: null, temperature: 0.2, effort: 'low' });
    assert.equal(r.effort, 'low');
    assert.deepEqual(r.ignored, ['temperature']);
  });

  it('effort precedence: modelConfiguration > modelOptions > config', () => {
    assert.equal(resolveEffort({ reasoningEffort: 'max' }, { effort: 'low' }, 'high'), 'max');
    assert.equal(resolveEffort({ effort: 'xhigh' }, { effort: 'low' }, 'high'), 'xhigh', 'the older key still works');
    assert.equal(resolveEffort({ reasoningEffort: 'low', effort: 'max' }, {}, 'high'), 'low', 'the standard key wins');
    assert.equal(resolveEffort(undefined, { effort: 'low' }, 'high'), 'low');
    assert.equal(resolveEffort({ reasoningEffort: 'none' }, {}, 'medium'), 'medium', "VS Code's 'none' is not an Opus 5.5 effort");
    assert.equal(resolveEffort({ effort: 'bogus' }, {}, 'medium'), 'medium');
  });
});

describe('provider models and token count', () => {
  it('advertises the fast models always and the standard models only when enabled, without forbidden capabilities', () => {
    const base = { ...DEFAULT_PROVIDER_CONFIG, maxInputTokens: 400_000 };
    const fastOnly = buildModelInfos(base);
    assert.deepEqual(fastOnly.map((m) => m.id), [MODEL_IDS.fast, MODEL_IDS.fableFast]);
    const m = fastOnly[0];
    assert.ok(m.id.startsWith('claude-opus-5'));
    assert.equal(m.family, 'claude-opus-5-5');
    assert.deepEqual(m.capabilities, { toolCalling: true, imageInput: true });
    assert.equal(m.maxInputTokens, 400_000);
    assert.equal(m.maxOutputTokens, 128_000);
    assert.equal(m.configurationSchema.properties.reasoningEffort.default, 'high');
    assert.match(m.detail, /\$8\/\$40/);
    const fable = fastOnly[1];
    assert.equal(fable.name, 'Claude Fable 5.2 (Fast)');
    assert.equal(fable.family, 'claude-fable-5-2');
    assert.match(fable.detail, /\$16\/\$80/);
    for (const info of fastOnly) {
      for (const forbidden of ['editTools', 'apiType', 'adaptiveThinking']) assert.ok(!(forbidden in info.capabilities));
    }
    const all = buildModelInfos({ ...base, showStandardModel: true, effort: 'low' });
    assert.deepEqual(all.map((x) => x.id), [MODEL_IDS.fast, MODEL_IDS.fableFast, MODEL_IDS.standard, MODEL_IDS.fableStandard]);
    assert.equal(all[2].name, 'Claude Opus 5.5 (Standard)');
    assert.equal(all[3].name, 'Claude Fable 5.2 (Standard)');
    assert.equal(all[2].configurationSchema.properties.reasoningEffort.default, 'low');
  });

  it('adds a long-context twin after each model when the budget exceeds 400K', () => {
    const models = buildModelInfos(DEFAULT_PROVIDER_CONFIG);
    assert.deepEqual(models.map((m) => m.id), [MODEL_IDS.fast, MODEL_IDS.fastLong, MODEL_IDS.fableFast, MODEL_IDS.fableFastLong]);
    assert.deepEqual(models.map((m) => m.maxInputTokens), [400_000, 1_000_000, 400_000, 1_000_000]);
    assert.equal(models[1].name, 'Claude Opus 5.5 (Fast, 1M)');
    assert.equal(models[3].name, 'Claude Fable 5.2 (Fast, 1M)');
    assert.match(models[3].detail, /^1M context · .*\$16\/\$80/);
    const custom = buildModelInfos({ ...DEFAULT_PROVIDER_CONFIG, maxInputTokens: 600_000, showStandardModel: true });
    assert.equal(custom.length, 8);
    assert.equal(custom[1].name, 'Claude Opus 5.5 (Fast, 600K)');
    assert.equal(custom[5].id, MODEL_IDS.standardLong);
    const small = buildModelInfos({ ...DEFAULT_PROVIDER_CONFIG, maxInputTokens: 100_000 });
    assert.deepEqual(small.map((m) => m.maxInputTokens), [100_000, 100_000], 'a budget under 400K caps the regular models');
  });

  it('routes each picker id to its API model and speed kind', () => {
    for (const [id, long] of [[MODEL_IDS.fast, MODEL_IDS.fastLong], [MODEL_IDS.standard, MODEL_IDS.standardLong]] as const) {
      const kind = id === MODEL_IDS.fast ? 'fast' : 'standard';
      assert.deepEqual(modelRouteForId(id), { apiModel: 'claude-opus-5-5', kind });
      assert.deepEqual(modelRouteForId(long), { apiModel: 'claude-opus-5-5', kind });
    }
    for (const [id, long] of [[MODEL_IDS.fableFast, MODEL_IDS.fableFastLong], [MODEL_IDS.fableStandard, MODEL_IDS.fableStandardLong]] as const) {
      const kind = id === MODEL_IDS.fableFast ? 'fast' : 'standard';
      assert.deepEqual(modelRouteForId(id), { apiModel: 'claude-fable-5-2', kind });
      assert.deepEqual(modelRouteForId(long), { apiModel: 'claude-fable-5-2', kind });
    }
  });

  it('estimates ceil(chars/3.5) and a fixed cost per image', () => {
    assert.equal(estimateTokens('1234567'), 2);
    const n = estimateTokens(
      user(new TextPart('x'.repeat(35)), new DataPart(new Uint8Array(10), 'image/png'), new ToolResultPart('c', [new TextPart('y'.repeat(7))])),
    );
    assert.equal(n, 4 + Math.ceil(42 / 3.5) + IMAGE_TOKENS);
  });

  it('counts only what reaches the API: internal mimes and dropped binaries are free, PDFs go by page', () => {
    const big = new Uint8Array(3_000_000);
    assert.equal(estimateTokens(user(DataPart.text('x'.repeat(5000), 'cache_control'), DataPart.text('{}', 'stateful_marker'))), 4);
    assert.equal(estimateTokens(user(new DataPart(big, 'application/octet-stream'))), 4, 'dropped by the converter');
    const pdf = Buffer.from('%PDF-1.7\n1 0 obj << /Type /Pages /Count 2 >>\n2 0 obj << /Type /Page >>\n3 0 obj << /Type/Page >>\n%%EOF');
    assert.equal(estimatePdfPages(pdf), 2);
    assert.equal(estimateTokens(user(new DataPart(pdf, 'application/pdf'))), 4 + 2 * PDF_PAGE_TOKENS);
    // A 3 MB PDF with compressed page objects is estimated from its size, far below one char per byte.
    assert.ok(estimateTokens(user(new DataPart(big, 'application/pdf'))) < 200_000);
    assert.equal(estimateTokens(user(new DataPart(new Uint8Array(10), 'image/jpg'))), 4 + IMAGE_TOKENS);
    assert.ok(estimateTokens(user(new DataPart(big, 'image/bmp'))) < 100, 'an unsupported image is only a short note');
  });
});
