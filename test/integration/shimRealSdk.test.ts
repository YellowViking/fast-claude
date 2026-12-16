// Key proof for the Claude agent shim (docs/ARCHITECTURE.md, Part B): the generated shim, wrapping
// VS Code's real cached Claude Agent SDK (and its bundled Claude Code CLI), makes the CLI send
// speed:"fast" for Claude Opus 5.5 in an
// agent-host-like session, and only then. The CLI talks to a local mock upstream with a dummy
// key in a fully isolated environment; nothing is billed and the user's config is not read.
import assert from 'node:assert/strict';
import { promises as fsp, readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createMemoryLogger } from '../../src/log';
import { ClaudeAgentShimManager, SDK_ROOT_ENV_VAR, computeSdkTarget, type UserEnvVar } from '../../src/shim';
import { shimEntryFor } from '../../src/shim/shimFiles';
import { storeDirFor } from '../../src/shim/sdkStore';
import { startCliUpstream, type CliUpstream } from '../mock/cliUpstream';

// --- The slice of the SDK surface this test uses (the module is loaded at runtime). -------
interface SdkMessage {
  type: string;
  subtype?: string;
  [k: string]: unknown;
}
interface SdkQuery extends AsyncIterable<SdkMessage> {
  close(): void;
}
interface SdkWarmQuery {
  query(prompt: string): SdkQuery;
  close(): void;
}
interface SdkModule {
  startup(params: { options: Record<string, unknown>; initializeTimeoutMs?: number }): Promise<SdkWarmQuery>;
  query(params: { prompt: string; options: Record<string, unknown> }): SdkQuery;
  listSessions: unknown;
  tool: unknown;
  /** Diagnostics exported by the generated shim. */
  __fastOpus: { selected: { sdkVersion: string; source: string } };
}

const appData = process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming');
const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
const target = computeSdkTarget();
const vscodeUserData = path.join(appData, 'Code');

function findCachedSdk(): { version: string; sha256: string } | undefined {
  if (!target) return undefined;
  const root = path.join(vscodeUserData, 'agent-host', 'sdk-cache', 'claude');
  if (!existsSync(root)) return undefined;
  const versions = readdirSync(root).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  for (const version of versions) {
    const marker = path.join(root, version, target, '.complete');
    try {
      const m = /^v1:([a-f0-9]{64})\n$/.exec(readFileSync(marker, 'utf8'));
      if (m && statSync(path.join(root, version, target, 'node_modules')).isDirectory()) return { version, sha256: m[1] };
    } catch {
      // not complete
    }
  }
  return undefined;
}

const cached = findCachedSdk();
const skipReason = cached ? false : `no completed VS Code Claude SDK cache under ${path.join(vscodeUserData, 'agent-host', 'sdk-cache', 'claude', '*', target ?? '<target>')}`;

function memoryEnvVar(): UserEnvVar & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    automatic: true,
    get: async (n) => values.get(n),
    set: async (n, v) => void values.set(n, v),
    unset: async (n) => void values.delete(n),
  };
}

describe('shim + real Claude Agent SDK + real CLI (mock upstream)', { skip: skipReason, timeout: 15 * 60_000 }, () => {
  let tmp = '';
  let upstream: CliUpstream;
  let manager: ClaudeAgentShimManager;
  let sdk: SdkModule;
  let isolatedEnv: Record<string, string>;
  let workDir = '';
  const envVar = memoryEnvVar();

  before(async () => {
    assert.ok(cached);
    // Same volume as %APPDATA% so the store can hard-link instead of copying ~290 MB.
    const tempBase = path.join(localAppData, 'Temp');
    await fsp.mkdir(tempBase, { recursive: true });
    tmp = await fsp.mkdtemp(path.join(tempBase, 'fast-opus-it-'));
    const appRoot = path.join(tmp, 'app');
    await fsp.mkdir(appRoot, { recursive: true });
    // A product.json describing the SDK VS Code already has in its cache.
    await fsp.writeFile(
      path.join(appRoot, 'product.json'),
      JSON.stringify({
        agentSdks: {
          claude: {
            version: cached.version,
            urlTemplate: 'http://127.0.0.1:9/must-not-download/{sdkTarget}.tgz',
            integrityByTarget: { [target!]: cached.sha256 },
          },
        },
      }),
    );
    const fetchImpl: typeof fetch = async () => {
      throw new Error('integration test must not download');
    };
    manager = new ClaudeAgentShimManager({
      log: createMemoryLogger(),
      appRoot,
      userDataPath: vscodeUserData,
      home: path.join(tmp, 'home'),
      envVar,
      processEnv: {},
      fetchImpl,
      extensionVersion: '0.0.0-test',
    });

    const status = await manager.enable();
    assert.equal(status.state, 'pending-restart', JSON.stringify(status));
    assert.equal(envVar.values.get(SDK_ROOT_ENV_VAR), manager.shimRoot);
    const exe = path.join(storeDirFor(path.join(tmp, 'home'), cached.version, target!), 'node_modules', '@anthropic-ai', `claude-agent-sdk-${target}`, process.platform === 'win32' ? 'claude.exe' : 'claude');
    if (existsSync(exe)) assert.ok(statSync(exe).nlink >= 2, 'store binary should be a hard link into the VS Code cache');

    upstream = await startCliUpstream();
    sdk = (await import(pathToFileURL(shimEntryFor(manager.shimRoot)).href)) as SdkModule;
    assert.equal(typeof sdk.listSessions, 'function');
    assert.equal(typeof sdk.tool, 'function');
    // The real SDK's export list parses, so the shim picks the copy registered for this installation.
    assert.match(readFileSync(shimEntryFor(manager.shimRoot), 'utf8'), /const real = await import\(/);
    assert.deepEqual([sdk.__fastOpus.selected.source, sdk.__fastOpus.selected.sdkVersion], ['install', cached.version]);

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

    // Built explicitly: never inherit the machine's real ANTHROPIC_API_KEY or settings.
    isolatedEnv = { ...dirs, ANTHROPIC_API_KEY: 'sk-ant-test-dummy', ANTHROPIC_BASE_URL: upstream.url, DISABLE_AUTOUPDATER: '1' };
    // Non-secret system variables the CLI needs to find Git Bash, the shell and system DLLs.
    for (const k of ['PATH', 'SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATHEXT', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS']) {
      const v = process.env[k];
      if (v !== undefined) isolatedEnv[k] = v;
    }
  });

  after(async () => {
    await upstream?.close();
    if (tmp) {
      // The CLI may need a moment to exit and release the hard-linked binary.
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

  async function runSession(
    model: string,
    marker: string,
    shape: { env?: Record<string, string>; settingsEnv?: Record<string, string> } = {},
  ): Promise<{ messages: SdkMessage[]; stderr: string }> {
    const abortController = new AbortController();
    const timer = setTimeout(() => abortController.abort(), 180_000);
    const stderr: string[] = [];
    const messages: SdkMessage[] = [];
    // Modeled on VS Code's agent host options (ipe()) for a native session: flag-tier settings.env
    // with CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 only (VS Code adds ANTHROPIC_BASE_URL and
    // ANTHROPIC_AUTH_TOKEN there only for Copilot-routed sessions), explicit model, explicit env.
    const options: Record<string, unknown> = {
      cwd: workDir,
      env: shape.env ?? isolatedEnv,
      model,
      maxTurns: 1,
      abortController,
      settingSources: [],
      settings: { env: shape.settingsEnv ?? { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } },
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      stderr: (line: string) => stderr.push(line),
    };
    let warm: SdkWarmQuery | undefined;
    let q: SdkQuery | undefined;
    try {
      warm = await sdk.startup({ options, initializeTimeoutMs: 120_000 });
      q = warm.query(`Reply with one word. ${marker}`);
      for await (const m of q) {
        messages.push(m);
        if (m.type === 'result') break;
      }
    } finally {
      clearTimeout(timer);
      try {
        q?.close();
      } catch {
        // already closed
      }
      try {
        warm?.close();
      } catch {
        // already closed
      }
      abortController.abort();
    }
    return { messages, stderr: stderr.join('') };
  }

  function mainRequests(model: string, marker: string): Record<string, unknown>[] {
    return upstream.messageBodies().filter((b) => b.model === model && JSON.stringify(b.messages ?? '').includes(marker));
  }

  function describeRun(run: { messages: SdkMessage[]; stderr: string }): string {
    const init = run.messages.find((m) => m.type === 'system' && m.subtype === 'init');
    const result = run.messages.find((m) => m.type === 'result');
    return JSON.stringify({
      init_fast_mode_state: init?.fast_mode_state,
      init_fast_mode_disabled_reason: init?.fast_mode_disabled_reason,
      result_subtype: result?.subtype,
      result_fast_mode_state: result?.fast_mode_state,
      requests: upstream.requests.map((r) => `${r.method} ${r.path} speed=${(r.body as { speed?: unknown } | undefined)?.speed ?? '-'} model=${(r.body as { model?: unknown } | undefined)?.model ?? '-'}`),
      stderrTail: run.stderr.slice(-1500),
    });
  }

  it('fastMode on: the main Opus 5.5 request carries speed:"fast"', async (t) => {
    upstream.clear();
    const marker = `FASTON-${Date.now()}`;
    const run = await runSession('claude-opus-5-5', marker);
    t.diagnostic(describeRun(run));
    const main = mainRequests('claude-opus-5-5', marker);
    assert.ok(main.length >= 1, `no main conversation request reached the mock: ${describeRun(run)}`);
    for (const body of main) assert.equal(body.speed, 'fast', describeRun(run));
    const result = run.messages.find((m) => m.type === 'result');
    assert.ok(result, 'session produced a result message');
  });

  it('fastMode off (config toggle, no re-import): no speed', async (t) => {
    await manager.setFastMode(false);
    upstream.clear();
    const marker = `FASTOFF-${Date.now()}`;
    const run = await runSession('claude-opus-5-5', marker);
    t.diagnostic(describeRun(run));
    const main = mainRequests('claude-opus-5-5', marker);
    assert.ok(main.length >= 1, `no main conversation request reached the mock: ${describeRun(run)}`);
    for (const body of upstream.messageBodies()) assert.equal(body.speed, undefined, describeRun(run));
  });

  it('fastMode on with a non-fast model (claude-sonnet-5-5): no speed', async (t) => {
    await manager.setFastMode(true);
    upstream.clear();
    const marker = `SONNET-${Date.now()}`;
    const run = await runSession('claude-sonnet-5-5', marker);
    t.diagnostic(describeRun(run));
    const main = mainRequests('claude-sonnet-5-5', marker);
    assert.ok(main.length >= 1, `no main conversation request reached the mock: ${describeRun(run)}`);
    for (const body of upstream.messageBodies()) assert.equal(body.speed, undefined, describeRun(run));
  });

  it('query({prompt, options}) through the shim also gets speed:"fast"', async (t) => {
    upstream.clear();
    const marker = `QUERY-${Date.now()}`;
    const abortController = new AbortController();
    const timer = setTimeout(() => abortController.abort(), 180_000);
    const stderr: string[] = [];
    const messages: SdkMessage[] = [];
    const q = sdk.query({
      prompt: `Reply with one word. ${marker}`,
      options: {
        cwd: workDir,
        env: isolatedEnv,
        model: 'claude-opus-5-5',
        maxTurns: 1,
        abortController,
        settingSources: [],
        // JSON-string form of settings, also accepted by the shim.
        settings: JSON.stringify({ env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } }),
        stderr: (line: string) => stderr.push(line),
      },
    });
    try {
      for await (const m of q) {
        messages.push(m);
        if (m.type === 'result') break;
      }
    } finally {
      clearTimeout(timer);
      q.close();
      abortController.abort();
    }
    const run = { messages, stderr: stderr.join('') };
    t.diagnostic(describeRun(run));
    const main = mainRequests('claude-opus-5-5', marker);
    assert.ok(main.length >= 1, describeRun(run));
    for (const body of main) assert.equal(body.speed, 'fast', describeRun(run));
  });

  it('a Copilot-routed (proxy) session is passed through: no speed even with fastMode on', async (t) => {
    upstream.clear();
    const marker = `PROXY-${Date.now()}`;
    // VS Code's proxy transport: a minimal env without ANTHROPIC_API_KEY, and the proxy URL plus a
    // nonce token in the flag-tier settings.env (agentHostMain.js ipe() with transport kind "proxy").
    const { ANTHROPIC_API_KEY: _key, ANTHROPIC_BASE_URL: _url, ...proxyEnv } = isolatedEnv;
    const run = await runSession('claude-opus-5-5', marker, {
      env: proxyEnv,
      settingsEnv: { ANTHROPIC_BASE_URL: upstream.url, ANTHROPIC_AUTH_TOKEN: 'nonce.session-proxy', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
    });
    t.diagnostic(describeRun(run));
    const main = mainRequests('claude-opus-5-5', marker);
    assert.ok(main.length >= 1, `no main conversation request reached the mock: ${describeRun(run)}`);
    for (const body of upstream.messageBodies()) assert.equal(body.speed, undefined, describeRun(run));
  });

  it('shim.log recorded each startup with the applied fastMode', async () => {
    const lines = (await fsp.readFile(path.join(manager.shimRoot, 'shim.log'), 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { fn: string; fastMode: boolean; model?: string; skipped?: string; sdk?: string });
    const startups = lines.filter((l) => l.fn === 'startup');
    assert.deepEqual(startups.map((l) => [l.model, l.fastMode, l.skipped ?? null]), [
      ['claude-opus-5-5', true, null],
      ['claude-opus-5-5', false, null],
      ['claude-sonnet-5-5', true, null],
      ['claude-opus-5-5', false, 'copilot-routed'],
    ]);
    assert.ok(lines.every((l) => l.sdk === cached!.version), 'each entry names the loaded SDK version');
    assert.deepEqual(lines.filter((l) => l.fn === 'query').map((l) => [l.model, l.fastMode]), [['claude-opus-5-5', true]]);
    const status = await manager.status();
    assert.equal(status.lastActivity?.fn, 'startup');
    assert.equal(status.lastActivity?.skipped, 'copilot-routed');
  });
});
