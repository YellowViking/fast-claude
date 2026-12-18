// Key proof for the Claude Code fast rows: with the entries Fast Claude writes to Claude Code's
// settings file, the real Claude Code CLI lists the four rows, signs in through the apiKeyHelper,
// and its requests for a row reach the API as the real model with speed "fast" (via the proxy).
// Runs VS Code's cached CLI and, when installed, the Claude Code extension's CLI against a local
// mock upstream with a dummy key in an isolated environment; nothing is billed and the user's
// ~/.claude is not read.
import assert from 'node:assert/strict';
import { promises as fsp, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { ClaudeCodeFastModels } from '../../src/claudeCode/fastModels';
import { FastProxy } from '../../src/claudeCode/proxy';
import { FAST_ROWS } from '../../src/claudeCode/rows';
import { ClaudeCodeSettings } from '../../src/claudeCode/settings';
import { createMemoryLogger } from '../../src/log';
import { computeSdkTarget } from '../../src/shim';
import { startCliUpstream, type CliUpstream } from '../mock/cliUpstream';

interface SdkMessage {
  type: string;
  subtype?: string;
  is_error?: boolean;
  result?: unknown;
}
interface SdkQuery extends AsyncIterable<SdkMessage> {
  supportedModels(): Promise<Array<{ value: string; displayName: string }>>;
  setModel(model: string): Promise<void>;
}
interface SdkModule {
  query(params: { prompt: AsyncIterable<unknown>; options: Record<string, unknown> }): SdkQuery;
}

const target = computeSdkTarget();
const appData = process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming');

/** The newest complete Claude Agent SDK in VS Code's cache. */
function findCachedSdk(): string | undefined {
  if (!target) return undefined;
  const root = path.join(appData, 'Code', 'agent-host', 'sdk-cache', 'claude');
  if (!existsSync(root)) return undefined;
  for (const version of readdirSync(root).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))) {
    const modules = path.join(root, version, target, 'node_modules', '@anthropic-ai');
    if (existsSync(path.join(root, version, target, '.complete')) && existsSync(path.join(modules, 'claude-agent-sdk', 'sdk.mjs'))) return modules;
  }
  return undefined;
}

/** The CLI of the newest installed Claude Code extension. */
function findExtensionCli(): string | undefined {
  const root = path.join(os.homedir(), '.vscode', 'extensions');
  if (!existsSync(root)) return undefined;
  const dirs = readdirSync(root)
    .filter((name) => name.startsWith('anthropic.claude-code-'))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  for (const dir of dirs) {
    const exe = path.join(root, dir, 'resources', 'native-binary', 'claude.exe');
    if (existsSync(exe) && statSync(exe).isFile()) return exe;
  }
  return undefined;
}

const sdkModules = findCachedSdk();
const extensionCli = findExtensionCli();
// The sign-in entry is a cmd.exe command line.
const skipReason = process.platform !== 'win32' ? 'Windows only' : sdkModules ? false : "no completed Claude SDK in VS Code's cache";

describe('Claude Code fast rows + real CLI (proxy, mock upstream)', { skip: skipReason, timeout: 10 * 60_000 }, () => {
  let tmp = '';
  let upstream: CliUpstream;
  let proxy: FastProxy;
  let sdk: SdkModule;
  let env: Record<string, string>;
  let settingsFile = '';
  let workDir = '';
  const log = createMemoryLogger();

  before(async () => {
    assert.ok(sdkModules);
    tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'fast-opus-cc-it-'));
    const home = path.join(tmp, 'user');
    const dirs = {
      HOME: home,
      USERPROFILE: home,
      APPDATA: path.join(home, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
      CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
      TEMP: path.join(tmp, 'tmp'),
      TMP: path.join(tmp, 'tmp'),
    };
    for (const d of Object.values(dirs)) await fsp.mkdir(d, { recursive: true });
    workDir = path.join(tmp, 'work');
    await fsp.mkdir(workDir, { recursive: true });
    settingsFile = path.join(dirs.CLAUDE_CONFIG_DIR, 'settings.json');

    upstream = await startCliUpstream();
    proxy = new FastProxy({ getUpstream: () => upstream.url, log, version: 'test' });
    const models = new ClaudeCodeFastModels({
      settings: new ClaudeCodeSettings({ home: path.join(tmp, 'fast-opus'), file: settingsFile, processEnv: {} }),
      proxy,
      log,
      ports: [0],
    });
    const status = await models.enable(true);
    assert.deepEqual([status.settings.state, status.settings.rows, status.settings.signIn, status.proxy.kind], ['on', 4, 'helper', 'listening']);

    // Built explicitly: never the machine's real key. No ANTHROPIC_BASE_URL: the address must come from the settings file.
    env = { ...dirs, ANTHROPIC_API_KEY: 'sk-ant-test-dummy', DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1' };
    for (const k of ['PATH', 'SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATHEXT', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS']) {
      const v = process.env[k];
      if (v !== undefined) env[k] = v;
    }
    sdk = (await import(pathToFileURL(path.join(sdkModules, 'claude-agent-sdk', 'sdk.mjs')).href)) as SdkModule;
  });

  after(async () => {
    await proxy?.stop();
    await upstream?.close();
    if (tmp) {
      // The CLI may need a moment to exit and release its files.
      for (let i = 0; i < 20; i++) {
        try {
          await fsp.rm(tmp, { recursive: true, force: true });
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 500));
        }
      }
    }
  });

  /** One session: lists the models, then sends one message with each fast row selected. */
  async function runRows(cli: string, diagnostic: (line: string) => void): Promise<void> {
    upstream.clear();
    const abortController = new AbortController();
    const timer = setTimeout(() => abortController.abort(), 240_000);
    const stderr: string[] = [];
    const prompts = FAST_ROWS.map((row) => `Reply with one word. ROW-${row.model}-${Date.now()}`);
    let release: () => void = () => undefined;
    let gate = new Promise<void>((resolve) => (release = resolve));
    async function* input(): AsyncGenerator<unknown> {
      for (const text of prompts) {
        await gate;
        gate = new Promise<void>((resolve) => (release = resolve));
        yield { type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, session_id: '' };
      }
      // Keep the session open until the test aborts it.
      await new Promise<void>((resolve) => abortController.signal.addEventListener('abort', () => resolve()));
    }
    const describeRun = (): string =>
      JSON.stringify({
        requests: upstream.requests.map((r) => `${r.method} ${r.path} model=${(r.body as { model?: unknown } | undefined)?.model ?? '-'} speed=${(r.body as { speed?: unknown } | undefined)?.speed ?? '-'}`),
        proxy: log.lines.filter((l) => l.includes('[proxy]')).slice(-12),
        stderrTail: stderr.join('').slice(-1500),
      });
    try {
      const q = sdk.query({
        prompt: input(),
        options: {
          pathToClaudeCodeExecutable: cli,
          cwd: workDir,
          env,
          abortController,
          // Reads the user settings file, as the Claude Code extension and a native Claude agent session do.
          settingSources: ['user'],
          settings: { env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } },
          stderr: (line: string) => stderr.push(line),
        },
      });
      const listed = await q.supportedModels();
      for (const row of FAST_ROWS) {
        assert.equal(listed.find((m) => m.value === row.model)?.displayName, row.label, `the picker lists ${row.model}: ${JSON.stringify(listed.map((m) => m.value))}`);
      }
      const messages = q[Symbol.asyncIterator]();
      for (const [i, row] of FAST_ROWS.entries()) {
        await q.setModel(row.model);
        release();
        for (;;) {
          const { value, done } = await messages.next();
          assert.ok(!done, `the session ended early: ${describeRun()}`);
          if (value.type !== 'result') continue;
          assert.ok(!value.is_error, `${row.model} failed: ${String(value.result)} ${describeRun()}`);
          break;
        }
        const main = upstream.requests.filter((r) => r.method === 'POST' && r.path === '/v1/messages' && JSON.stringify((r.body as { messages?: unknown }).messages ?? '').includes(prompts[i]));
        assert.ok(main.length >= 1, `no request for ${row.model} reached the upstream: ${describeRun()}`);
        for (const r of main) {
          const body = r.body as { model?: unknown; speed?: unknown };
          assert.deepEqual([body.model, body.speed], [row.behavesAs, 'fast'], describeRun());
          // The dummy key is not an approved key, so only the apiKeyHelper can have supplied it.
          assert.deepEqual([r.headers['x-api-key'], r.headers.authorization], ['<redacted>', '<redacted>'], 'signed in through the apiKeyHelper');
        }
      }
      const rowIds = new Set(FAST_ROWS.map((r) => r.model));
      for (const body of upstream.messageBodies()) assert.ok(!rowIds.has(String(body.model)), `a row id reached the upstream: ${describeRun()}`);
      diagnostic(`${cli}: ${describeRun()}`);
    } finally {
      clearTimeout(timer);
      abortController.abort();
    }
  }

  it("VS Code's Claude agent CLI lists the rows and sends them as the real model at fast speed", async (t) => {
    assert.ok(sdkModules && target);
    await runRows(path.join(sdkModules, `claude-agent-sdk-${target}`, 'claude.exe'), (line) => t.diagnostic(line));
  });

  it("the Claude Code extension's CLI does the same", { skip: extensionCli ? false : 'the Claude Code extension is not installed' }, async (t) => {
    await runRows(extensionCli!, (line) => t.diagnostic(line));
  });

  it('leaves the settings file holding no key', () => {
    assert.doesNotMatch(readFileSync(settingsFile, 'utf8'), /sk-ant-/);
  });
});
