// Fast Claude's entries in Claude Code's settings file, and the proxy that goes with them. Every
// file is in a temp directory: no test reads or writes the real ~/.claude.
import assert from 'node:assert/strict';
import { exec } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { ClaudeCodeFastModels } from '../../src/claudeCode/fastModels';
import { FastProxy, isFastClaudeProxy } from '../../src/claudeCode/proxy';
import { FAST_ROWS } from '../../src/claudeCode/rows';
import { ClaudeCodeSettings, ClaudeCodeSettingsError, apiKeyHelperFor, defaultClaudeSettingsFile } from '../../src/claudeCode/settings';
import { createMemoryLogger } from '../../src/log';
import { describeClaudeCodeFastModels, describeClaudeCodeSignIn, describeProxyRequest } from '../../src/statusText';
import { runUninstall } from '../../src/shim/uninstallCore';

const PROXY = 'http://127.0.0.1:8788';
const API_KEY_HELPER = apiKeyHelperFor('win32');
const ROW_IDS = FAST_ROWS.map((r) => r.model);

let tmp = '';
let home = '';
let file = '';
const cleanup: Array<() => Promise<void>> = [];

beforeEach(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'fast-opus-cc-'));
  home = path.join(tmp, 'home');
  file = path.join(tmp, 'claude', 'settings.json');
});
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
  await fsp.rm(tmp, { recursive: true, force: true });
});

const manager = (over: Partial<ConstructorParameters<typeof ClaudeCodeSettings>[0]> = {}): ClaudeCodeSettings =>
  new ClaudeCodeSettings({ home, file, platform: 'win32', processEnv: {}, ...over });
const read = async (p = file): Promise<Record<string, any>> => JSON.parse(await fsp.readFile(p, 'utf8')) as Record<string, any>;
const write = async (value: unknown, p = file): Promise<void> => {
  await fsp.mkdir(path.dirname(p), { recursive: true });
  await fsp.writeFile(p, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
};
const exists = (p: string): Promise<boolean> => fsp.access(p).then(() => true, () => false);
const rejectsWith = (reason: string) => (err: unknown) => err instanceof ClaudeCodeSettingsError && err.reason === reason;

describe("Claude Code's settings file", () => {
  it('creates the file with the rows, the proxy address and the sign-in entry, and removes it again', async () => {
    const m = manager();
    assert.deepEqual(await m.status(), { state: 'off', file, rows: 0, signIn: 'none' });
    assert.equal(await m.remove(), false);

    const status = await m.apply({ proxyUrl: PROXY, signIn: true });
    assert.deepEqual(status, { state: 'on', file, proxyUrl: PROXY, rows: 4, signIn: 'helper' });
    assert.deepEqual(await read(), {
      env: { ANTHROPIC_BASE_URL: PROXY },
      apiKeyHelper: API_KEY_HELPER,
      modelPicker: { options: FAST_ROWS.map((r) => ({ ...r })) },
    });
    assert.deepEqual(await m.applied(), { file, proxyUrl: PROXY });

    assert.equal(await m.remove(), true);
    assert.equal(await exists(file), false, 'a file Fast Claude created is deleted when nothing else is in it');
    assert.equal(await m.applied(), undefined);
  });

  it('never writes a key, and the sign-in entry prints nothing when the variable is unset', async () => {
    await manager().apply({ proxyUrl: PROXY, signIn: true });
    const text = (await fsp.readFile(file, 'utf8')) + (await fsp.readFile(path.join(home, 'claude-code.json'), 'utf8'));
    assert.doesNotMatch(text, /sk-ant-/);
    // A bare `echo %VAR%` would print the literal text "%ANTHROPIC_API_KEY%" as the key.
    assert.match(API_KEY_HELPER, /^cmd \/c if defined ANTHROPIC_API_KEY echo %ANTHROPIC_API_KEY%$/);
    for (const platform of ['darwin', 'linux'] as const) {
      assert.equal(apiKeyHelperFor(platform), `if [ -n "$ANTHROPIC_API_KEY" ]; then printf '%s\\n' "$ANTHROPIC_API_KEY"; fi`);
    }
  });

  it('the sign-in entry of this OS, run through the system shell as Claude Code runs it, prints exactly the key', async () => {
    // exec() uses cmd on Windows and /bin/sh elsewhere, like Claude Code does for apiKeyHelper.
    const base = Object.fromEntries(['PATH', 'Path', 'SystemRoot', 'ComSpec'].flatMap((k) => (process.env[k] ? [[k, process.env[k]]] : [])));
    const run = (env: Record<string, string>): Promise<string> =>
      new Promise((resolve, reject) => {
        exec(apiKeyHelperFor(), { env: { ...base, ...env }, windowsHide: true, timeout: 30_000 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
      });
    assert.equal((await run({ ANTHROPIC_API_KEY: 'sk-ant-test-helper' })).trim(), 'sk-ant-test-helper');
    assert.equal(await run({}), '', 'no output and no failure when the variable is unset');
  });

  it('writes the sign-in entry for the shell of the OS and recognizes it as its own', async () => {
    for (const platform of ['win32', 'darwin', 'linux'] as const) {
      const m = manager({ platform, home: path.join(tmp, `home-${platform}`), file: path.join(tmp, platform, 'settings.json') });
      const status = await m.apply({ proxyUrl: PROXY, signIn: true });
      assert.deepEqual([status.state, status.rows, status.signIn], ['on', 4, 'helper'], platform);
      assert.equal((await read(status.file)).apiKeyHelper, apiKeyHelperFor(platform), platform);
      assert.equal(await m.remove(), true);
      assert.equal(await exists(status.file), false, platform);
    }
  });

  it('keeps everything the user has in the file and restores it exactly', async () => {
    const original = {
      model: 'claude-opus-5-5',
      env: { FOO: 'bar' },
      permissions: { allow: ['Bash(npm test)'] },
      modelPicker: { replaceBuiltInOptions: false, options: [{ model: 'my-model', label: 'Mine' }] },
    };
    await write(`\uFEFF${JSON.stringify(original)}`);
    const m = manager();
    await m.apply({ proxyUrl: PROXY, signIn: true });
    const applied = await read();
    assert.deepEqual(applied.env, { FOO: 'bar', ANTHROPIC_BASE_URL: PROXY });
    assert.deepEqual(applied.permissions, original.permissions);
    assert.equal(applied.model, 'claude-opus-5-5');
    assert.deepEqual(applied.modelPicker.options.map((o: { model: string }) => o.model), ['my-model', ...ROW_IDS]);
    assert.equal(applied.modelPicker.replaceBuiltInOptions, false);

    assert.equal(await m.remove(), true);
    assert.deepEqual(await read(), original);
  });

  it('applying again changes nothing, follows a new port, and adds or drops the sign-in entry', async () => {
    const m = manager();
    await m.apply({ proxyUrl: PROXY, signIn: false });
    assert.equal((await read()).apiKeyHelper, undefined);
    const before = await fsp.readFile(file, 'utf8');
    await m.apply({ proxyUrl: PROXY, signIn: false });
    assert.equal(await fsp.readFile(file, 'utf8'), before);
    assert.equal((await read()).modelPicker.options.length, 4, 'no duplicate rows');

    const moved = await m.apply({ proxyUrl: 'http://127.0.0.1:8790', signIn: true });
    assert.deepEqual([moved.state, moved.proxyUrl, moved.signIn, moved.rows], ['on', 'http://127.0.0.1:8790', 'helper', 4]);
    assert.equal((await m.apply({ proxyUrl: 'http://127.0.0.1:8790', signIn: false })).signIn, 'none');
    assert.equal(await m.remove(), true);
    assert.equal(await exists(file), false);
  });

  it('leaves a file alone that already sends Claude Code to another address', async () => {
    const original = { env: { ANTHROPIC_BASE_URL: 'https://user:secret-token@gateway.example/v1?key=abc' } };
    await write(original);
    const before = await fsp.readFile(file, 'utf8');
    const m = manager();
    const status = await m.status();
    assert.equal(status.state, 'blocked');
    assert.match(status.problem ?? '', /already sets ANTHROPIC_BASE_URL \(https:\/\/gateway\.example\)/);
    assert.doesNotMatch(status.problem ?? '', /secret-token|abc/, 'credentials in the address are not shown');
    await assert.rejects(m.apply({ proxyUrl: PROXY, signIn: true }), rejectsWith('blocked'));
    assert.equal(await fsp.readFile(file, 'utf8'), before);
    assert.equal(await m.applied(), undefined);
  });

  it('respects ANTHROPIC_BASE_URL from the environment the same way', async () => {
    const m = manager({ processEnv: { ANTHROPIC_BASE_URL: 'https://corp-gateway.example' } });
    assert.equal((await m.status()).state, 'blocked');
    await assert.rejects(m.apply({ proxyUrl: PROXY, signIn: true }), rejectsWith('blocked'));
    assert.equal(await exists(file), false);
  });

  it('writes nothing to a file that is not a JSON object', async () => {
    for (const text of ['{ "env": { ', '[]', '{"env": "text"}', '{"modelPicker": {"options": {}}}']) {
      await write(text);
      const m = manager();
      await assert.rejects(m.apply({ proxyUrl: PROXY, signIn: true }), rejectsWith('unreadable'), text);
      assert.equal(await fsp.readFile(file, 'utf8'), text);
      assert.equal(await m.applied(), undefined, 'nothing is recorded as added');
    }
    await write('{ nope');
    assert.equal((await manager().status()).state, 'unreadable');
  });

  it("keeps the user's own apiKeyHelper and a row of theirs with the same id", async () => {
    const mine = { model: ROW_IDS[0], label: 'My own fast row' };
    await write({ apiKeyHelper: 'my-helper.cmd', modelPicker: { options: [mine] } });
    const m = manager();
    const status = await m.apply({ proxyUrl: PROXY, signIn: true });
    assert.deepEqual([status.signIn, status.rows], ['other', 4]);
    const applied = await read();
    assert.equal(applied.apiKeyHelper, 'my-helper.cmd');
    assert.deepEqual(applied.modelPicker.options[0], mine);
    await m.remove();
    assert.deepEqual(await read(), { apiKeyHelper: 'my-helper.cmd', modelPicker: { options: [mine] } });
  });

  it('removes only what is still as Fast Claude wrote it', async () => {
    const m = manager();
    await m.apply({ proxyUrl: PROXY, signIn: true });
    const edited = await read();
    edited.env.ANTHROPIC_BASE_URL = 'https://my-gateway.example';
    edited.apiKeyHelper = 'my-helper.cmd';
    edited.model = ROW_IDS[2];
    edited.theme = 'dark';
    await write(edited);
    assert.equal((await m.status()).state, 'blocked');

    await m.remove();
    assert.deepEqual(await read(), { env: { ANTHROPIC_BASE_URL: 'https://my-gateway.example' }, apiKeyHelper: 'my-helper.cmd', theme: 'dark' });
  });

  it('keeps the record when the file cannot be read, so a later removal still works', async () => {
    const m = manager();
    await m.apply({ proxyUrl: PROXY, signIn: true });
    const good = await fsp.readFile(file, 'utf8');
    await write('{ broken');
    await assert.rejects(m.remove(), rejectsWith('unreadable'));
    assert.deepEqual(await m.applied(), { file, proxyUrl: PROXY });
    await write(good);
    assert.equal(await m.remove(), true);
  });

  it('moves its entries when the settings file location changes', async () => {
    await manager().apply({ proxyUrl: PROXY, signIn: true });
    const other = path.join(tmp, 'other', 'settings.json');
    const moved = manager({ file: other });
    assert.equal((await moved.apply({ proxyUrl: PROXY, signIn: false })).file, other);
    assert.equal(await exists(file), false);
    assert.equal((await read(other)).env.ANTHROPIC_BASE_URL, PROXY);


    assert.equal(defaultClaudeSettingsFile({}, path.join('C:', 'Users', 'me')), path.join('C:', 'Users', 'me', '.claude', 'settings.json'));
    assert.equal(defaultClaudeSettingsFile({ CLAUDE_CONFIG_DIR: path.join(tmp, 'cfg') }, 'unused'), path.join(tmp, 'cfg', 'settings.json'));
  });

  it('several VS Code windows changing the file at once leave whole JSON and a marker that matches it', async () => {
    await write({ effortLevel: 'high', env: { KEEP: '1' } });
    const windows = [manager(), manager(), manager(), manager()];
    await Promise.all(windows.map((w, i) => w.apply({ proxyUrl: PROXY, signIn: i % 2 === 0 })));
    const status = await windows[0].status();
    assert.deepEqual([status.state, status.rows, status.proxyUrl], ['on', 4, PROXY]);
    const settings = await read();
    assert.deepEqual([settings.effortLevel, settings.env], ['high', { KEEP: '1', ANTHROPIC_BASE_URL: PROXY }]);
    assert.equal(settings.modelPicker.options.length, 4, 'no row twice');

    // One window removes while others apply again: whichever comes last, the file and the marker agree.
    await Promise.all([windows[0].remove(), windows[1].apply({ proxyUrl: PROXY, signIn: true }), windows[2].remove(), windows[3].apply({ proxyUrl: PROXY, signIn: true })]);
    const after = await windows[0].status();
    assert.equal(after.state === 'on' ? (await read()).modelPicker.options.length : after.rows, after.state === 'on' ? 4 : 0);
    assert.equal(await windows[0].remove(), after.state === 'on');
    assert.deepEqual(await read(), { effortLevel: 'high', env: { KEEP: '1' } }, 'exactly what the user had');
    assert.deepEqual(await fsp.readdir(home), [], 'no marker and no lock left');
  });

  it('the uninstall hook takes the entries out', async () => {
    const env = { get: async () => undefined, set: async () => undefined, unset: async () => undefined };
    const quiet = await runUninstall({ home, envVar: env, print: () => undefined });
    assert.ok(!quiet.some((l) => /Claude Code|fast models/.test(l)), 'says nothing when there is nothing to remove');

    await write({ theme: 'dark' });
    await manager().apply({ proxyUrl: PROXY, signIn: true });
    const lines = await runUninstall({ home, envVar: env, print: () => undefined });
    assert.ok(lines.some((l) => l.includes('removed the fast models') && l.includes(file)), lines.join('\n'));
    assert.deepEqual(await read(), { theme: 'dark' });
  });
});

describe('Claude Code fast models (settings file plus proxy)', () => {
  /** Two free ports: one the proxy can take, and one held by another program. */
  async function setup(): Promise<{ models: ClaudeCodeFastModels; proxy: FastProxy; busyPort: number; freePort: number; settings: ClaudeCodeSettings }> {
    const other = http.createServer((_req, res) => res.end('not fast claude'));
    await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => new Promise<void>((resolve) => { other.closeAllConnections(); other.close(() => resolve()); }));
    const probe = http.createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const freePort = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const log = createMemoryLogger();
    const proxy = new FastProxy({ getUpstream: () => 'http://127.0.0.1:9', log, version: 'test' });
    cleanup.push(() => proxy.stop());
    const settings = manager();
    const busyPort = (other.address() as AddressInfo).port;
    return { models: new ClaudeCodeFastModels({ settings, proxy, log, ports: [busyPort, freePort] }), proxy, busyPort, freePort, settings };
  }

  it('skips a port another program uses and points the settings file at the port it got', async () => {
    const { models, proxy, freePort } = await setup();
    const url = `http://127.0.0.1:${freePort}`;
    const status = await models.enable(true);
    assert.deepEqual(status.proxy, { kind: 'listening', url });
    assert.deepEqual([status.settings.state, status.settings.proxyUrl, status.settings.signIn], ['on', url, 'helper']);
    assert.equal((await read()).env.ANTHROPIC_BASE_URL, url);
    assert.equal(await isFastClaudeProxy(url), true);
    assert.match(describeClaudeCodeFastModels(status), new RegExp(`^On: 4 fast models in the picker, proxy at ${url}$`));

    // Removing the entries leaves the proxy up: Claude Code sessions that are already open still send to it.
    assert.equal(await models.disable(), true);
    assert.equal(proxy.state.kind, 'listening');
    assert.equal(await exists(file), false);
    assert.equal(await models.disable(), false);
  });

  it('starts the proxy again from the settings file, and only when the entries are there', async () => {
    const first = await setup();
    await first.models.reconcile();
    assert.equal(first.proxy.state.kind, 'stopped', 'no entries, no listening port');

    await first.models.enable(false);
    const url = `http://127.0.0.1:${first.freePort}`;
    await first.proxy.stop(); // the window that served the port closed

    // Another window: same settings file and record, its own proxy.
    const log = createMemoryLogger();
    const proxy = new FastProxy({ getUpstream: () => 'http://127.0.0.1:9', log, version: 'test' });
    cleanup.push(() => proxy.stop());
    const second = new ClaudeCodeFastModels({ settings: manager(), proxy, log, ports: [first.freePort] });
    assert.match(describeClaudeCodeFastModels(await second.status()), /the proxy at .* is starting/);
    await second.reconcile();
    assert.deepEqual(proxy.state, { kind: 'listening', url });

    // The first window sees the port served by the other one and leaves it alone.
    await first.models.reconcile();
    assert.deepEqual(first.proxy.state, { kind: 'elsewhere', url });
    assert.match(describeClaudeCodeFastModels(await first.models.status()), /served by another VS Code window/);
  });

  it('moves to a free port when another program took the recorded one', async () => {
    const { models, settings, busyPort, freePort } = await setup();
    await settings.apply({ proxyUrl: `http://127.0.0.1:${busyPort}`, signIn: false });
    await models.reconcile();
    const broken = await models.status();
    assert.equal(broken.proxy.kind, 'port-busy');
    assert.match(describeClaudeCodeFastModels(broken), /^Not working: another program uses .* again to move to a free port\.$/);

    const repaired = await models.enable(false);
    assert.deepEqual(repaired.proxy, { kind: 'listening', url: `http://127.0.0.1:${freePort}` });
    assert.equal((await read()).env.ANTHROPIC_BASE_URL, `http://127.0.0.1:${freePort}`);
  });

  it('writes nothing and leaves no proxy running when the settings file cannot be changed', async () => {
    const { models, proxy } = await setup();
    await write({ env: { ANTHROPIC_BASE_URL: 'https://gateway.example' } });
    await assert.rejects(models.enable(true), rejectsWith('blocked'));
    assert.equal(proxy.state.kind, 'stopped');
    assert.match(describeClaudeCodeFastModels(await models.status()), /^Not added: .*already sets ANTHROPIC_BASE_URL/);
  });

  it('adds and removes the sign-in entry of an existing setup only', async () => {
    const { models } = await setup();
    await models.setSignIn(true);
    assert.equal(await exists(file), false, 'does not set anything up by itself');
    await models.enable(false);
    await models.setSignIn(true);
    assert.equal((await read()).apiKeyHelper, API_KEY_HELPER);
    await models.setSignIn(false);
    assert.equal((await read()).apiKeyHelper, undefined);
  });

  it('words the sign-in and last-request rows', () => {
    assert.match(describeClaudeCodeSignIn('helper', { user: 'owned', inProcess: true }), /^Signs in with ANTHROPIC_API_KEY from the environment\.$/);
    for (const platform of ['win32', 'darwin'] as const) {
      assert.match(describeClaudeCodeSignIn('helper', { user: 'owned', inProcess: false }, platform), /Quit VS Code completely and start it again to load the key/);
    }
    assert.match(describeClaudeCodeSignIn('helper', { user: 'owned', inProcess: false }, 'linux'), /Log out and back in and start VS Code again to load the key/);
    assert.match(describeClaudeCodeSignIn('helper', { user: 'absent', inProcess: false }), /not in your user environment/);
    assert.match(describeClaudeCodeSignIn('other', { user: 'absent', inProcess: false }), /left alone/);
    assert.equal(describeProxyRequest(undefined), undefined);
    assert.match(describeProxyRequest({ at: 0, model: 'claude-fable-5-2', speed: 'standard (fallback)', status: 200 }) ?? '', /claude-fable-5-2, speed standard \(fallback\), HTTP 200$/);
  });
});
