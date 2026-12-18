// Extension-host tests. They run inside an isolated VS Code instance started by ../run.ts, against
// the local mock Anthropic server (fastOpus.baseUrl is pre-seeded) with a dummy API key.
// "Enable Fast Mode for Claude Agent" is deliberately not exercised here: it would set a real user
// environment variable. The shim manager is covered by unit and integration tests instead.
import * as assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { FastOpusApi } from '../../../src/api';
import { ControlClient, ENV_MOCK_URL, type ControlRequest } from '../control';

const EXTENSION_ID = 'local.fast-opus';
const control = ControlClient.fromEnv();

async function waitFor<T>(what: string, fn: () => Promise<T | undefined>, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

async function fastModel(): Promise<vscode.LanguageModelChat> {
  return waitFor('the Fast Claude model', async () => {
    const models = await vscode.lm.selectChatModels({ vendor: 'fast-opus', id: 'claude-opus-5-5-fast' });
    return models[0];
  });
}

async function collect(response: vscode.LanguageModelChatResponse): Promise<{ text: string; toolCalls: vscode.LanguageModelToolCallPart[] }> {
  let text = '';
  const toolCalls: vscode.LanguageModelToolCallPart[] = [];
  for await (const part of response.stream) {
    if (part instanceof vscode.LanguageModelTextPart) text += part.value;
    else if (part instanceof vscode.LanguageModelToolCallPart) toolCalls.push(part);
  }
  return { text, toolCalls };
}

function messagesRequests(requests: ControlRequest[]): ControlRequest[] {
  return requests.filter((r) => r.method === 'POST' && r.path.startsWith('/v1/messages'));
}

function token(): vscode.CancellationToken {
  return new vscode.CancellationTokenSource().token;
}

suite('Fast Claude extension', () => {
  let api: FastOpusApi;

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<FastOpusApi>(EXTENSION_ID);
    assert.ok(ext, `${EXTENSION_ID} is loaded`);
    api = await ext.activate();
  });

  setup(async () => {
    await control.reset();
  });

  test('the test instance is pointed at the mock server', () => {
    const configured = vscode.workspace.getConfiguration('fastOpus').get<string>('baseUrl');
    assert.equal(configured, process.env[ENV_MOCK_URL]);
    assert.match(configured ?? '', /^http:\/\/127\.0\.0\.1:\d+$/);
  });

  test('all contributed commands are registered', async () => {
    const ext = vscode.extensions.getExtension(EXTENSION_ID);
    const contributed = (ext?.packageJSON as { contributes: { commands: Array<{ command: string }> } }).contributes.commands.map((c) => c.command);
    assert.ok(contributed.length >= 9);
    const registered = new Set(await vscode.commands.getCommands(true));
    for (const id of contributed) assert.ok(registered.has(id), `command ${id} is registered`);
  });

  test('the Claude Agent SDK is kept up to date unless the setting says otherwise', () => {
    const setting = vscode.workspace.getConfiguration('fastOpus').inspect<string>('claudeAgent.sdkVersion');
    assert.equal(setting?.defaultValue, 'latest');
  });

  test('exported API works', async () => {
    assert.equal(api.apiVersion, 1);
    assert.equal(api.vendor, 'fast-opus');
    assert.equal(api.modelIds.fast, 'claude-opus-5-5-fast');
    assert.equal(api.modelIds.standard, 'claude-opus-5-5-standard');
    assert.equal(api.modelIds.fableFast, 'claude-fable-5-2-fast');
    assert.equal(api.modelIds.fastLong, 'claude-opus-5-5-fast-long');
    const options = api.agentSdkFastOptions();
    assert.deepEqual(options, { settings: { fastMode: true } });
    (options.settings as { fastMode: boolean }).fastMode = false;
    assert.deepEqual(api.agentSdkFastOptions(), { settings: { fastMode: true } }, 'each call returns a fresh object');
    const status = await api.getStatus();
    assert.equal(status.copilot.kind, 'fast');
    // Test mode uses an in-memory env var store and a home under the extension's global storage.
    assert.equal(status.claudeAgent.state, 'not-installed');
    assert.match(status.claudeAgent.shimRoot, /test-home/);
  });

  test('the provider registers the fast model', async () => {
    const model = await fastModel();
    assert.equal(model.vendor, 'fast-opus');
    assert.equal(model.id, 'claude-opus-5-5-fast');
    assert.equal(model.name, 'Claude Opus 5.5 (Fast)');
    assert.equal(model.family, 'claude-opus-5-5');
    assert.equal(model.maxInputTokens, 400_000);
    const long = await vscode.lm.selectChatModels({ vendor: 'fast-opus', id: 'claude-opus-5-5-fast-long' });
    assert.equal(long.length, 1, 'the long-context model is registered');
    assert.equal(long[0].maxInputTokens, 1_000_000);
    const fable = await vscode.lm.selectChatModels({ vendor: 'fast-opus', id: 'claude-fable-5-2-fast' });
    assert.equal(fable.length, 1, 'the Fable fast model is registered');
    assert.equal(fable[0].family, 'claude-fable-5-2');
    const standard = await vscode.lm.selectChatModels({ vendor: 'fast-opus', id: 'claude-opus-5-5-standard' });
    assert.equal(standard.length, 0, 'the standard model is hidden by default');
  });

  test('sendRequest streams text and sends speed "fast", the effort, and no sampling params', async () => {
    await control.enqueue({ type: 'sse', spec: { blocks: [{ type: 'text', text: 'Hello from the mock server', chunks: 4 }] } });
    const model = await fastModel();
    const response = await model.sendRequest([vscode.LanguageModelChatMessage.User('Say hello')], {}, token());
    const { text } = await collect(response);
    assert.equal(text, 'Hello from the mock server');

    const [req, ...rest] = messagesRequests(await control.requests());
    assert.equal(rest.length, 0, 'exactly one API request');
    assert.equal(req.credential, 'dummy', 'the dummy test key is used, never a real one');
    const body = req.body;
    assert.equal(body.model, 'claude-opus-5-5');
    assert.equal(body.speed, 'fast');
    assert.deepEqual(body.output_config, { effort: 'high' });
    assert.equal(body.stream, true);
    assert.deepEqual(body.thinking, { type: 'adaptive', display: 'summarized' });
    assert.deepEqual(body.cache_control, { type: 'ephemeral' });
    for (const key of ['temperature', 'top_p', 'top_k']) assert.ok(!(key in body), `no ${key}`);
    assert.match(req.anthropicBeta ?? '', /server-side-fallback-2026-07-01/);
  });

  test('a chat request is added to the estimated cost file under the test home', async () => {
    await control.enqueue({ type: 'sse', spec: { blocks: [{ type: 'text', text: 'counted' }] } });
    const model = await fastModel();
    await collect(await model.sendRequest([vscode.LanguageModelChatMessage.User('Count me')], {}, token()));
    const { claudeAgent } = await api.getStatus();
    const file = path.join(path.dirname(claudeAgent.shimRoot), 'cost.json');
    assert.match(file, /test-home/);
    const copilot = await waitFor('the request in cost.json', async () => {
      const text = await fsp.readFile(file, 'utf8').catch(() => undefined);
      const counted = text ? (JSON.parse(text) as { total?: { copilot?: { requests: number; usd: number; outputTokens: number } } }).total?.copilot : undefined;
      return counted && counted.requests > 0 ? counted : undefined;
    });
    assert.ok(copilot.usd > 0 && copilot.outputTokens > 0, JSON.stringify(copilot));
  });

  test('the effort setting applies to the next request', async () => {
    const config = vscode.workspace.getConfiguration('fastOpus');
    await config.update('copilot.effort', 'max', vscode.ConfigurationTarget.Global);
    try {
      const model = await fastModel();
      await collect(await model.sendRequest([vscode.LanguageModelChatMessage.User('Hi')], {}, token()));
      const [req] = messagesRequests(await control.requests());
      assert.deepEqual(req.body.output_config, { effort: 'max' });
    } finally {
      await config.update('copilot.effort', undefined, vscode.ConfigurationTarget.Global);
    }
  });

  test('a tool call round-trips', async () => {
    const tools: vscode.LanguageModelChatTool[] = [
      {
        name: 'get_weather',
        description: 'Current weather for a city',
        inputSchema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
      },
    ];
    await control.enqueue({
      type: 'sse',
      spec: { blocks: [{ type: 'text', text: 'Checking.' }, { type: 'tool_use', id: 'toolu_mock_1', name: 'get_weather', inputJson: '{"city":"Paris"}' }] },
    });
    const model = await fastModel();
    const question = vscode.LanguageModelChatMessage.User('What is the weather in Paris?');
    const first = await collect(await model.sendRequest([question], { tools }, token()));
    assert.equal(first.toolCalls.length, 1);
    const call = first.toolCalls[0];
    assert.equal(call.name, 'get_weather');
    assert.equal(call.callId, 'toolu_mock_1');
    assert.deepEqual(call.input, { city: 'Paris' });

    await control.enqueue({ type: 'sse', spec: { blocks: [{ type: 'text', text: 'It is sunny in Paris.' }] } });
    const second = await collect(
      await model.sendRequest(
        [
          question,
          vscode.LanguageModelChatMessage.Assistant([new vscode.LanguageModelTextPart('Checking.'), call]),
          vscode.LanguageModelChatMessage.User([new vscode.LanguageModelToolResultPart(call.callId, [new vscode.LanguageModelTextPart('Sunny, 21 C')])]),
        ],
        { tools },
        token(),
      ),
    );
    assert.equal(second.text, 'It is sunny in Paris.');

    const requests = messagesRequests(await control.requests());
    assert.equal(requests.length, 2);
    const firstTools = requests[0].body.tools as Array<{ name: string; input_schema: unknown }>;
    assert.equal(firstTools[0].name, 'get_weather');
    const messages = requests[1].body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    const toolUse = messages.find((m) => m.role === 'assistant')?.content.find((b) => b.type === 'tool_use');
    assert.deepEqual(toolUse && { id: toolUse.id, name: toolUse.name, input: toolUse.input }, { id: 'toolu_mock_1', name: 'get_weather', input: { city: 'Paris' } });
    const last = messages[messages.length - 1];
    assert.equal(last.role, 'user');
    const result = last.content.find((b) => b.type === 'tool_result');
    assert.ok(result, 'the last user message carries the tool_result');
    assert.equal(result.tool_use_id, 'toolu_mock_1');
    assert.match(JSON.stringify(result.content), /Sunny, 21 C/);
  });

  test('cancelling a request through the VS Code API stops the stream quietly', async () => {
    const words = Array.from({ length: 50 }, (_, i) => `word${i}`).join(' ');
    await control.enqueue({ type: 'sse', spec: { blocks: [{ type: 'text', text: words, chunks: 50 }] }, delayMs: 100 });
    const model = await fastModel();
    const cts = new vscode.CancellationTokenSource();
    const started = Date.now();
    const response = await model.sendRequest([vscode.LanguageModelChatMessage.User('Count slowly')], {}, cts.token);
    const timer = setTimeout(() => cts.cancel(), 300);
    let text = '';
    let error: unknown;
    try {
      for await (const part of response.stream) {
        if (part instanceof vscode.LanguageModelTextPart) text += part.value;
      }
    } catch (err) {
      error = err;
    } finally {
      clearTimeout(timer);
    }
    assert.ok(Date.now() - started < 3000, `the stream ended ${Date.now() - started} ms after the request`);
    assert.ok(text.length < words.length, 'only part of the reply arrived');
    // VS Code may end the stream or surface its own cancellation, but never a provider error.
    if (error !== undefined) {
      const e = error as { name?: string; message?: string };
      assert.ok(error instanceof vscode.CancellationError || e.name === 'Canceled' || /cancel/i.test(e.message ?? ''), `unexpected error: ${String(error)}`);
    }
    assert.equal(messagesRequests(await control.requests()).length, 1, 'no retry after cancelling');
  });

  // Keep last: it leaves the provider in a cooldown. A retry-after above 3 s falls back at once
  // (shorter ones are waited out once at fast speed).
  test('a fast-mode 429 falls back to standard speed and starts a cooldown', async () => {
    await control.enqueue(
      { type: 'error', status: 429, errorType: 'rate_limit_error', message: 'Fast mode rate limit exceeded', headers: { 'retry-after': '30' } },
      { type: 'sse', spec: { blocks: [{ type: 'text', text: 'Standard answer' }] } },
      { type: 'sse', spec: { blocks: [{ type: 'text', text: 'Still standard' }] } },
    );
    const model = await fastModel();
    const { text } = await collect(await model.sendRequest([vscode.LanguageModelChatMessage.User('Hi')], {}, token()));
    assert.equal(text, 'Standard answer');

    let requests = messagesRequests(await control.requests());
    assert.equal(requests.length, 2, 'one fast attempt and one standard retry');
    assert.equal(requests[0].body.speed, 'fast');
    assert.ok(!('speed' in requests[1].body), 'the retry omits speed');

    const status = await api.getStatus();
    assert.equal(status.copilot.kind, 'cooldown');

    // Sticky: the next request goes straight to standard speed while the cooldown lasts.
    await collect(await model.sendRequest([vscode.LanguageModelChatMessage.User('Again')], {}, token()));
    requests = messagesRequests(await control.requests());
    assert.equal(requests.length, 3);
    assert.ok(!('speed' in requests[2].body));
  });
});
