// The generated sdk.mjs, imported under Node against a fake "real" SDK.
import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { generateShim, hasDefaultExport, parseActivityLine, shimConfigPath, shimEntryFor, shimLogPath, SHIM_LOG_MAX_BYTES, readShimConfig } from '../../src/shim/shimFiles';

const FAKE_SDK = `
export const calls = [];
export function query(params) { calls.push({ fn: 'query', params }); return { kind: 'query', params }; }
export function startup(params) { calls.push({ fn: 'startup', params }); return Promise.resolve({ kind: 'warm', params }); }
export function tool(name) { return { tool: name }; }
export async function listSessions() { return ['session-1']; }
export default { isDefault: true };
`;

interface Call {
  fn: string;
  params: { prompt?: unknown; options?: Record<string, unknown> & { settings?: unknown } } | undefined;
}
interface ShimModule {
  calls: Call[];
  query(params: unknown): { kind: string; params: unknown };
  startup(params?: unknown): Promise<{ kind: string; params: unknown }>;
  tool(name: string): unknown;
  listSessions(): Promise<string[]>;
  prewarm: unknown;
  default: unknown;
}

describe('generated shim module', () => {
  let tmp = '';
  let shimRoot = '';
  let shim: ShimModule;

  const setConfig = async (contents: string | undefined): Promise<void> => {
    if (contents === undefined) await fsp.rm(shimConfigPath(shimRoot), { force: true });
    else await fsp.writeFile(shimConfigPath(shimRoot), contents);
  };
  const lastCall = (): Call => shim.calls[shim.calls.length - 1];

  before(async () => {
    tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'fast-opus-shim-'));
    const sdkRoot = path.join(tmp, 'store', 'v1', 'target');
    const pkg = path.join(sdkRoot, 'node_modules', '@anthropic-ai', 'claude-agent-sdk');
    await fsp.mkdir(pkg, { recursive: true });
    await fsp.writeFile(path.join(pkg, 'sdk.mjs'), FAKE_SDK);
    await fsp.writeFile(path.join(pkg, 'package.json'), JSON.stringify({ type: 'module' }));
    shimRoot = path.join(tmp, 'shim root with spaces');
    await generateShim({ shimRoot, sdkRoot, sdkVersion: '9.9.9', extensionVersion: '1.2.3', fastMode: true });
    shim = (await import(pathToFileURL(shimEntryFor(shimRoot)).href)) as ShimModule;
  });

  after(async () => {
    if (tmp) await fsp.rm(tmp, { recursive: true, force: true });
  });

  it('writes package.json and config as specified', async () => {
    const pkg = JSON.parse(await fsp.readFile(path.join(path.dirname(shimEntryFor(shimRoot)), 'package.json'), 'utf8'));
    assert.deepEqual(pkg, { name: '@anthropic-ai/claude-agent-sdk', version: '9.9.9+fast-opus', type: 'module', main: 'sdk.mjs', exports: { '.': './sdk.mjs' } });
    const config = await readShimConfig(shimRoot);
    assert.equal(config?.fastMode, true);
    assert.equal(config?.sdkVersion, '9.9.9');
    assert.equal(config?.generatedBy, 'fast-opus@1.2.3');
  });

  it('injects fastMode into object settings without mutating the caller', async () => {
    const settings = { env: { A: '1' }, deniedMcpServers: ['x'] };
    const options = { model: 'claude-opus-5-5', settings, settingSources: ['user'] };
    const params = { prompt: 'hi', options };
    shim.query(params);
    const got = lastCall().params!;
    assert.equal(got.prompt, 'hi');
    assert.deepEqual(got.options!.settings, { env: { A: '1' }, deniedMcpServers: ['x'], fastMode: true });
    assert.deepEqual(got.options!.settingSources, ['user']);
    assert.deepEqual(settings, { env: { A: '1' }, deniedMcpServers: ['x'] }, 'caller settings untouched');
    assert.equal('fastMode' in options.settings, false);
  });

  it('injects fastMode into startup() and keeps non-cloneable values by reference', async () => {
    const abortController = new AbortController();
    const hook = async (): Promise<void> => undefined;
    const r = await shim.startup({ options: { abortController, hooks: { Stop: [{ hooks: [hook] }] }, settings: { env: {} } }, initializeTimeoutMs: 5 });
    assert.equal(r.kind, 'warm');
    const got = lastCall().params as unknown as { options: Record<string, unknown>; initializeTimeoutMs: number };
    assert.equal(got.options.abortController, abortController);
    assert.equal((got.options.hooks as { Stop: { hooks: unknown[] }[] }).Stop[0].hooks[0], hook);
    assert.equal(got.initializeTimeoutMs, 5);
    assert.deepEqual(got.options.settings, { env: {}, fastMode: true });
  });

  it('handles missing options and missing settings', async () => {
    await shim.startup();
    assert.deepEqual(lastCall().params, { options: { settings: { fastMode: true } } });
    shim.query({ prompt: 'p' });
    assert.deepEqual(lastCall().params, { prompt: 'p', options: { settings: { fastMode: true } } });
  });

  it('passes Copilot-routed (proxy) sessions through unchanged and logs why', async () => {
    await fsp.rm(shimLogPath(shimRoot), { force: true });
    // Shape of VS Code's ipe() for transport kind "proxy": the proxy URL and a nonce token in settings.env.
    const proxied = { prompt: 'p', options: { model: 'claude-opus-5-5', settings: { env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:5555', ANTHROPIC_AUTH_TOKEN: 'nonce.session', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } } } };
    shim.query(proxied);
    assert.equal(lastCall().params, proxied, 'identical params object');
    const tokenOnly = { options: { settings: JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: 'nonce.s2' } }) } };
    await shim.startup(tokenOnly);
    assert.equal(lastCall().params, tokenOnly);
    const lines = (await fsp.readFile(shimLogPath(shimRoot), 'utf8')).trim().split('\n').map((l) => parseActivityLine(l));
    assert.deepEqual(lines.map((l) => [l?.fn, l?.fastMode, l?.skipped]), [['query', false, 'copilot-routed'], ['startup', false, 'copilot-routed']]);
    // A native session with other env settings still gets fast mode.
    shim.query({ prompt: 'p', options: { settings: { env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } } } });
    assert.deepEqual(lastCall().params!.options!.settings, { env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }, fastMode: true });
  });

  it('injects into JSON-string settings', () => {
    shim.query({ prompt: 'p', options: { settings: '{"env":{"B":"2"}}' } });
    assert.deepEqual(lastCall().params!.options!.settings, { env: { B: '2' }, fastMode: true });
  });

  it('injects into file-path settings (absolute and cwd-relative)', async () => {
    const file = path.join(tmp, 'settings.json');
    await fsp.writeFile(file, JSON.stringify({ model: 'x', env: { C: '3' } }));
    shim.query({ prompt: 'p', options: { settings: file } });
    assert.deepEqual(lastCall().params!.options!.settings, { model: 'x', env: { C: '3' }, fastMode: true });
    shim.query({ prompt: 'p', options: { cwd: tmp, settings: 'settings.json' } });
    assert.deepEqual(lastCall().params!.options!.settings, { model: 'x', env: { C: '3' }, fastMode: true });
  });

  it('passes through unchanged (same params object) when settings cannot be parsed', () => {
    const params = { prompt: 'p', options: { settings: '{not json' } };
    shim.query(params);
    assert.equal(lastCall().params, params);
    const params2 = { prompt: 'p', options: { settings: path.join(tmp, 'missing.json') } };
    shim.query(params2);
    assert.equal(lastCall().params, params2);
  });

  it('re-exports everything else, including default', async () => {
    assert.deepEqual(shim.tool('t'), { tool: 't' });
    assert.deepEqual(await shim.listSessions(), ['session-1']);
    assert.deepEqual(shim.default, { isDefault: true });
    assert.ok(Array.isArray(shim.calls));
    assert.equal(shim.prewarm, undefined, 'prewarm stays absent when the real SDK lacks it');
  });

  it('falls back to the static variant when the real SDK has no parseable export list', async () => {
    const source = await fsp.readFile(shimEntryFor(shimRoot), 'utf8');
    assert.match(source, /export \* from "file:/);
    assert.equal((shim as unknown as { __fastOpus: { selected: { source: string; sdkVersion: string } } }).__fastOpus.selected.source, 'static');
  });

  it('toggling the config takes effect without re-import', async () => {
    const params = { prompt: 'p', options: { settings: { env: {} } } };
    await setConfig(JSON.stringify({ schema: 1, fastMode: false, sdkVersion: '9.9.9', sdkPath: '', generatedBy: 'x' }));
    shim.query(params);
    assert.equal(lastCall().params, params, 'fastMode off: identical params object');
    await setConfig(JSON.stringify({ schema: 1, fastMode: true, sdkVersion: '9.9.9', sdkPath: '', generatedBy: 'x' }));
    shim.query(params);
    assert.deepEqual(lastCall().params!.options!.settings, { env: {}, fastMode: true });
  });

  it('missing or broken config means passthrough', async () => {
    const params = { prompt: 'p', options: { settings: { env: {} } } };
    for (const contents of [undefined, '{broken', '[]', JSON.stringify({ schema: 2, fastMode: true }), 'null']) {
      await setConfig(contents);
      shim.query(params);
      assert.equal(lastCall().params, params, `config ${String(contents)}`);
    }
    await setConfig(JSON.stringify({ schema: 1, fastMode: true, sdkVersion: '9.9.9', sdkPath: '', generatedBy: 'x' }));
  });

  it('writes one JSON line per call to shim.log and caps its size', async () => {
    await fsp.rm(shimLogPath(shimRoot), { force: true });
    shim.query({ prompt: 'p', options: { model: 'claude-opus-5-5\nInjected', settings: {} } });
    const lines = (await fsp.readFile(shimLogPath(shimRoot), 'utf8')).trim().split('\n');
    assert.equal(lines.length, 1);
    const entry = parseActivityLine(lines[0]);
    assert.equal(entry?.fn, 'query');
    assert.equal(entry?.fastMode, true);
    assert.equal(entry?.model, 'claude-opus-5-5Injected', 'control characters stripped');
    assert.ok(!Number.isNaN(Date.parse(entry!.at)));

    await fsp.writeFile(shimLogPath(shimRoot), 'x'.repeat(SHIM_LOG_MAX_BYTES + 10));
    shim.query({ prompt: 'p', options: {} });
    const rotated = await fsp.stat(shimLogPath(shimRoot) + '.1');
    assert.ok(rotated.size > SHIM_LOG_MAX_BYTES);
    const fresh = await fsp.readFile(shimLogPath(shimRoot), 'utf8');
    assert.equal(fresh.trim().split('\n').length, 1);
  });

  it('logging failures never break calls', async () => {
    await fsp.rm(shimLogPath(shimRoot), { force: true });
    await fsp.mkdir(shimLogPath(shimRoot)); // a directory where the log file should be
    try {
      const params = { prompt: 'p', options: { settings: {} } };
      shim.query(params);
      assert.deepEqual(lastCall().params!.options!.settings, { fastMode: true });
    } finally {
      await fsp.rm(shimLogPath(shimRoot), { recursive: true, force: true });
    }
  });

  it('detects default exports textually', () => {
    assert.equal(hasDefaultExport('export default 1'), true);
    assert.equal(hasDefaultExport('export{a as default,b}'), true);
    assert.equal(hasDefaultExport('export{N4e as query,F4e as startup}'), false);
  });
});

describe('generated shim with prewarm in the real SDK', () => {
  it('wraps prewarm options too', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'fast-opus-shim-pw-'));
    try {
      const sdkRoot = path.join(tmp, 'sdk');
      const pkg = path.join(sdkRoot, 'node_modules', '@anthropic-ai', 'claude-agent-sdk');
      await fsp.mkdir(pkg, { recursive: true });
      await fsp.writeFile(path.join(pkg, 'sdk.mjs'), 'export function query(p){return p} export function startup(p){return p} export function prewarm(p){return p}');
      const shimRoot = path.join(tmp, 'shim');
      await generateShim({ shimRoot, sdkRoot, sdkVersion: '1', extensionVersion: '1', fastMode: true });
      const mod = (await import(pathToFileURL(shimEntryFor(shimRoot)).href)) as { prewarm(p: unknown): unknown; default?: unknown };
      assert.deepEqual(mod.prewarm({ options: { model: 'm' } }), { options: { model: 'm', settings: { fastMode: true } } });
      assert.equal(mod.default, undefined);
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });
});
