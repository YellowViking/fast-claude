// envVar implementations (no real writes), uninstall logic, SDK target and product helpers.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { API_KEY_ENV_VAR, ApiKeyEnv } from '../../src/shim/apiKeyEnv';
import {
  MAC_LAUNCH_AGENT_LABEL,
  MAC_LOGIN_SCRIPT,
  MAC_LOGIN_SCRIPT_NAME,
  SDK_ROOT_ENV_VAR,
  createLinuxUserEnvVar,
  createMacUserEnvVar,
  createWindowsUserEnvVar,
  linuxEnvironmentDFile,
  macLaunchAgentFile,
  parseMacLaunchAgent,
  restartHint,
  restartStep,
  type ExecFileFn,
  type UserEnvVar,
} from '../../src/shim/envVar';
import { samePath } from '../../src/shim/fsUtil';
import { defaultFastOpusHome } from '../../src/shim/paths';
import { archiveSha256ForTarget, completeMarkerContent, expandSdkUrl, readClaudeSdkProductInfo } from '../../src/shim/product';
import { computeSdkTarget } from '../../src/shim/sdkTarget';
import { claimOnce, releaseClaim } from '../../src/shim/claim';
import { instanceFilePath, isDisabled, readInstanceFastMode, readShimConfig, shimRootFor, writeInstanceFastMode, writeShimConfig } from '../../src/shim/shimFiles';
import { runUninstall } from '../../src/shim/uninstallCore';

describe('Windows user env var (injected execFile)', () => {
  const recorder = (stdout = ''): { exec: ExecFileFn; calls: { file: string; args: readonly string[]; env: NodeJS.ProcessEnv }[] } => {
    const calls: { file: string; args: readonly string[]; env: NodeJS.ProcessEnv }[] = [];
    return { calls, exec: async (file, args, options) => { calls.push({ file, args, env: options.env }); return { stdout, stderr: '' }; } };
  };

  it('passes name and value through env vars, never in the script', async () => {
    const r = recorder();
    const ev = createWindowsUserEnvVar(r.exec, { SystemRoot: 'C:\\Windows' });
    const tricky = "C:\\x'; Remove-Item -Recurse C:\\ ; '$(evil)";
    await ev.set('MY_VAR', tricky);
    const call = r.calls[0];
    assert.equal(call.file, 'powershell.exe');
    assert.deepEqual(call.args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command']);
    const script = call.args[3];
    assert.ok(script.includes("SetEnvironmentVariable($env:FAST_OPUS_ENV_NAME, $env:FAST_OPUS_ENV_VALUE, 'User')"));
    assert.ok(!script.includes(tricky) && !script.includes('MY_VAR'));
    assert.equal(call.env.FAST_OPUS_ENV_NAME, 'MY_VAR');
    assert.equal(call.env.FAST_OPUS_ENV_VALUE, tricky);
    assert.equal(call.env.SystemRoot, 'C:\\Windows');
  });

  it('unset passes $null; get maps empty output to undefined', async () => {
    const r = recorder();
    const ev = createWindowsUserEnvVar(r.exec, {});
    await ev.unset('MY_VAR');
    assert.ok(r.calls[0].args[3].includes("SetEnvironmentVariable($env:FAST_OPUS_ENV_NAME, $null, 'User')"));
    assert.equal(await ev.get('MY_VAR'), undefined);
    assert.ok(r.calls[1].args[3].includes("GetEnvironmentVariable($env:FAST_OPUS_ENV_NAME, 'User')"));
    const r2 = recorder('C:\\Users\\me\\AppData\\Local\\fast-opus\\claude-sdk-shim');
    assert.equal(await createWindowsUserEnvVar(r2.exec, {}).get('MY_VAR'), 'C:\\Users\\me\\AppData\\Local\\fast-opus\\claude-sdk-shim');
  });

  it('rejects invalid names and empty values', async () => {
    const ev = createWindowsUserEnvVar(recorder().exec, {});
    await assert.rejects(ev.set('BAD NAME', 'x'), /Invalid environment variable name/);
    await assert.rejects(ev.set('OK', ''), /empty/);
  });

  it('real PowerShell read of a variable that does not exist (read-only)', { skip: process.platform !== 'win32' }, async () => {
    const ev = createWindowsUserEnvVar();
    assert.equal(await ev.get(`FAST_OPUS_TEST_NONEXISTENT_${process.pid}`), undefined);
  });
});

/** launchctl as far as Fast Claude uses it: setenv/unsetenv/getenv on a map, bootout recorded. */
function fakeLaunchctl(): { exec: ExecFileFn; session: Map<string, string>; calls: string[][] } {
  const session = new Map<string, string>();
  const calls: string[][] = [];
  const exec: ExecFileFn = async (file, args) => {
    calls.push([file, ...args]);
    const [verb, name, value] = args;
    if (verb === 'setenv') session.set(name, value);
    else if (verb === 'unsetenv') session.delete(name);
    else if (verb === 'getenv') return { stdout: session.has(name) ? `${session.get(name)}\n` : '', stderr: '' };
    return { stdout: '', stderr: '' };
  };
  return { exec, session, calls };
}

describe('macOS user env var (injected launchctl, temp home)', () => {
  const withMac = async (fn: (t: { tmp: string; dataDir: string; plist: string; script: string; l: ReturnType<typeof fakeLaunchctl>; ev: UserEnvVar }) => Promise<void>): Promise<void> => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'fast-opus-mac-'));
    try {
      const l = fakeLaunchctl();
      const dataDir = path.join(tmp, 'data');
      const ev = createMacUserEnvVar({ execFile: l.exec, homeDir: tmp, env: {}, dataDir, uid: 501 });
      await fn({ tmp, dataDir, plist: macLaunchAgentFile(tmp), script: path.join(dataDir, MAC_LOGIN_SCRIPT_NAME), l, ev });
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  };
  const exists = (p: string): Promise<boolean> => fsp.access(p).then(() => true, () => false);

  it('set applies now through launchctl and at every login through a LaunchAgent; unset undoes both', () =>
    withMac(async ({ tmp, plist, script, l, ev }) => {
      assert.equal(plist, path.join(tmp, 'Library', 'LaunchAgents', `${MAC_LAUNCH_AGENT_LABEL}.plist`));
      assert.equal(await ev.get('X_VAR'), undefined);
      await ev.set('X_VAR', '/Users/me/.local/share/fast-opus/claude-sdk-shim');
      assert.deepEqual(l.calls.at(-1), ['launchctl', 'setenv', 'X_VAR', '/Users/me/.local/share/fast-opus/claude-sdk-shim'], 'the value is an argument of its own');
      assert.equal(await ev.get('X_VAR'), '/Users/me/.local/share/fast-opus/claude-sdk-shim');

      await ev.set('ANTHROPIC_API_KEY', 'sk-ant-test');
      const text = await fsp.readFile(plist, 'utf8');
      assert.ok(!text.includes('\r'), 'LF only');
      assert.match(text, /<key>Label<\/key>\s*<string>local\.fast-opus\.env<\/string>/);
      assert.match(text, /<key>RunAtLoad<\/key>\s*<true\/>/);
      assert.deepEqual([...parseMacLaunchAgent(text)], [['X_VAR', '/Users/me/.local/share/fast-opus/claude-sdk-shim'], ['ANTHROPIC_API_KEY', 'sk-ant-test']]);
      assert.ok(text.includes(`<string>${script}</string>`), 'the job runs the login script');
      assert.equal(await fsp.readFile(script, 'utf8'), MAC_LOGIN_SCRIPT);
      if (process.platform !== 'win32') {
        assert.equal((await fsp.stat(plist)).mode & 0o777, 0o600, 'the file may hold the API key');
        assert.equal((await fsp.stat(script)).mode & 0o111, 0o111, 'launchd has to be able to run it');
      }

      await ev.unset('X_VAR');
      assert.deepEqual([...parseMacLaunchAgent(await fsp.readFile(plist, 'utf8'))], [['ANTHROPIC_API_KEY', 'sk-ant-test']]);
      assert.deepEqual([...l.session], [['ANTHROPIC_API_KEY', 'sk-ant-test']]);
      assert.ok(!l.calls.some((c) => c[1] === 'bootout'), 'the job stays while a variable is left');

      await ev.unset('ANTHROPIC_API_KEY');
      assert.deepEqual([await exists(plist), await exists(script)], [false, false], 'nothing left behind with the last variable');
      assert.deepEqual(l.calls.filter((c) => c[1] === 'bootout'), [['launchctl', 'bootout', 'gui/501/local.fast-opus.env']]);
      assert.equal(l.session.size, 0);
    }));

  it('the login script sets exactly the pairs it is given, whatever characters they hold', { skip: process.platform === 'win32' }, async () => {
    // The script calls /bin/launchctl by its full path; run a copy that calls a recorder instead.
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'fast-opus-login-'));
    try {
      const out = path.join(tmp, 'calls');
      const recorder = path.join(tmp, 'launchctl');
      await fsp.writeFile(recorder, `#!/bin/sh\nprintf '%s\\n' "$@" >> '${out}'\n`, { mode: 0o755 });
      assert.ok(MAC_LOGIN_SCRIPT.includes('/bin/launchctl setenv "$1" "$2"'));
      const script = path.join(tmp, 'login');
      await fsp.writeFile(script, MAC_LOGIN_SCRIPT.replace('/bin/launchctl', `'${recorder}'`), { mode: 0o755 });
      const tricky = `a b"c'd $(touch ${path.join(tmp, 'pwned')}) \`x\` & <y>`;
      await new Promise<void>((resolve, reject) => execFile(script, ['ONE', tricky, 'TWO', '/p', 'ODD'], (err) => (err ? reject(err) : resolve())));
      assert.deepEqual((await fsp.readFile(out, 'utf8')).split('\n'), ['setenv', 'ONE', tricky, 'setenv', 'TWO', '/p', '']);
      assert.equal(await exists(path.join(tmp, 'pwned')), false, 'a value is never run');
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('survives XML in a value, keeps the old state when launchctl fails, and refuses what it cannot store', () =>
    withMac(async ({ tmp, dataDir, plist, script, ev }) => {
      const tricky = '/Users/a&b/<c>"d\'/shim';
      await ev.set('X_VAR', tricky);
      assert.equal(parseMacLaunchAgent(await fsp.readFile(plist, 'utf8')).get('X_VAR'), tricky);
      assert.doesNotMatch(await fsp.readFile(plist, 'utf8'), /a&b|<c>/, 'escaped in the file');

      await assert.rejects(ev.set('BAD NAME', 'x'), /Invalid environment variable name/);
      await assert.rejects(ev.set('OK', ''), /empty/);
      await assert.rejects(ev.set('OK', 'two\nlines'), /control characters/);

      const failing = createMacUserEnvVar({ execFile: async (_f, args) => { if (args[0] === 'setenv') throw new Error('launchctl failed'); return { stdout: '', stderr: '' }; }, homeDir: tmp, env: {}, dataDir, uid: 501 });
      await assert.rejects(failing.set('Y_VAR', '/p'), /launchctl failed/);
      assert.deepEqual([...parseMacLaunchAgent(await fsp.readFile(plist, 'utf8'))], [['X_VAR', tricky]], 'a variable that was not set is not set at login either');
      await ev.unset('X_VAR');
      await assert.rejects(failing.set('Y_VAR', '/p'), /launchctl failed/);
      assert.deepEqual([await exists(plist), await exists(script)], [false, false]);
      const noLaunchctl = createMacUserEnvVar({ execFile: async () => { throw new Error('no launchctl'); }, homeDir: tmp, env: {}, dataDir });
      assert.equal(await noLaunchctl.get('X_VAR'), undefined);
    }));

  it('two VS Code windows setting different variables at once both end up in the LaunchAgent', () =>
    withMac(async ({ tmp, dataDir, plist, l }) => {
      const windows = ['A_VAR', 'B_VAR', 'C_VAR', 'D_VAR'].map((name) => ({ name, ev: createMacUserEnvVar({ execFile: l.exec, homeDir: tmp, env: {}, dataDir, uid: 501 }) }));
      await Promise.all(windows.map(({ name, ev }) => ev.set(name, `/${name}`)));
      assert.deepEqual([...parseMacLaunchAgent(await fsp.readFile(plist, 'utf8')).keys()].sort(), ['A_VAR', 'B_VAR', 'C_VAR', 'D_VAR']);
      await Promise.all(windows.map(({ name, ev }) => ev.unset(name)));
      assert.equal(await exists(plist), false);
      assert.deepEqual(await fsp.readdir(dataDir), [], 'no lock left');
    }));
});

describe('Linux user env var (environment.d file, temp home)', () => {
  it('writes one line per variable, keeps lines it did not write, and removes the file with its last line', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'fast-opus-env-'));
    try {
      const dataDir = path.join(tmp, 'data');
      const linux = createLinuxUserEnvVar({ homeDir: tmp, env: {}, dataDir });
      const file = path.join(tmp, '.config', 'environment.d', 'fast-opus.conf');
      assert.equal(linuxEnvironmentDFile(tmp, {}), file);
      assert.equal(linuxEnvironmentDFile(tmp, { XDG_CONFIG_HOME: path.join(tmp, 'xdg') }), path.join(tmp, 'xdg', 'environment.d', 'fast-opus.conf'));
      assert.equal(await linux.get('X_VAR'), undefined);

      await linux.set('X_VAR', '/home/me/.local/share/fast-opus/claude-sdk-shim');
      assert.equal(await fsp.readFile(file, 'utf8'), 'X_VAR="/home/me/.local/share/fast-opus/claude-sdk-shim"\n');
      assert.equal(await linux.get('X_VAR'), '/home/me/.local/share/fast-opus/claude-sdk-shim');
      if (process.platform !== 'win32') assert.equal((await fsp.stat(file)).mode & 0o777, 0o600, 'the file may hold the API key');

      await fsp.writeFile(file, '# mine\nOTHER=1\nX_VAR="/old"\n');
      await linux.set('X_VAR', '/new');
      await linux.set('ANTHROPIC_API_KEY', 'sk-ant-test_-123');
      assert.equal(await fsp.readFile(file, 'utf8'), '# mine\nOTHER=1\nX_VAR="/new"\nANTHROPIC_API_KEY="sk-ant-test_-123"\n');
      assert.equal(await linux.get('OTHER'), '1');

      await linux.unset('X_VAR');
      await linux.unset('ANTHROPIC_API_KEY');
      await linux.unset('NEVER_SET');
      assert.equal(await fsp.readFile(file, 'utf8'), '# mine\nOTHER=1\n', "the user's lines stay");
      await fsp.writeFile(file, '');
      await linux.set('X_VAR', '/p');
      await linux.unset('X_VAR');
      await assert.rejects(fsp.access(file), 'an empty file is removed');

      // environment.d would expand or unquote these.
      for (const bad of ['a"b', 'a\\b', '$HOME/x', 'a`b`']) await assert.rejects(linux.set('X_VAR', bad), /Cannot store/, bad);
      await assert.rejects(linux.set('X_VAR', ''), /empty/);
      await assert.rejects(fsp.access(file));
      assert.deepEqual(await fsp.readdir(dataDir), [], 'no lock left');
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });
});

describe('restart wording per OS', () => {
  it('names where VS Code is started from, and the new login Linux needs', () => {
    assert.match(restartHint('win32'), /^Quit VS Code completely and start it again from the Start menu or taskbar/);
    assert.match(restartHint('darwin'), /^Quit VS Code completely \(Cmd\+Q\) and start it again from the Dock or Finder/);
    assert.match(restartHint('linux'), /^Log out and back in, then start VS Code again\.$/);
    assert.equal(restartStep('darwin'), restartStep('win32'));
    assert.match(restartStep('linux'), /^log out and back in/);
  });
});
describe('uninstall hook logic', () => {
  const memEnv = (initial?: string): UserEnvVar & { values: Map<string, string> } => {
    const values = new Map<string, string>(initial ? [[SDK_ROOT_ENV_VAR, initial]] : []);
    return { values, get: async (n) => values.get(n), set: async (n, v) => void values.set(n, v), unset: async (n) => void values.delete(n) };
  };

  it('unsets our env var, turns fastMode off, keeps files', async () => {
    const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'fast-opus-un-'));
    try {
      const root = shimRootFor(home);
      await writeShimConfig(root, { schema: 1, fastMode: true, sdkVersion: '1', sdkPath: 'x', generatedBy: 'y' });
      await writeInstanceFastMode(root, 'c:/code|c:/data', true);
      const env = memEnv(root);
      const lines = await runUninstall({ home, envVar: env, print: () => undefined });
      assert.equal(env.values.has(SDK_ROOT_ENV_VAR), false);
      assert.equal((await readShimConfig(root))?.fastMode, false);
      assert.ok(lines.some((l) => l.includes('removed')));
      // Another VS Code installation that still has Fast Claude shares these files: it must not turn
      // fast mode back on by itself, and a running agent host must not keep its own "on".
      assert.equal(await isDisabled(home), true);
      assert.equal(await readInstanceFastMode(root, 'c:/code|c:/data'), undefined);
      assert.equal(await fsp.stat(instanceFilePath(root, 'c:/code|c:/data')).catch(() => undefined), undefined);
    } finally {
      await fsp.rm(home, { recursive: true, force: true });
    }
  });

  it('leaves a foreign value alone and never throws', async () => {
    const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'fast-opus-un-'));
    try {
      const env = memEnv('D:\\dev\\sdk');
      const lines = await runUninstall({ home, envVar: env, print: () => undefined });
      assert.equal(env.values.get(SDK_ROOT_ENV_VAR), 'D:\\dev\\sdk');
      assert.ok(lines.some((l) => l.includes('left unchanged')));
      const broken: UserEnvVar = { get: async () => { throw new Error('denied'); }, set: async () => undefined, unset: async () => undefined };
      const lines2 = await runUninstall({ home, envVar: broken, print: () => { throw new Error('stdout closed'); } });
      assert.ok(lines2.some((l) => l.includes('denied')));
    } finally {
      await fsp.rm(home, { recursive: true, force: true });
    }
  });
});

describe('claims shared by all VS Code windows', () => {
  it('one of many windows gets a claim; it can be released, and taken again after its time', async () => {
    const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'fast-opus-claim-'));
    try {
      const name = 'proxy-port-busy-http://127.0.0.1:8788';
      const first = await Promise.all(Array.from({ length: 8 }, () => claimOnce(home, name, { ttlMs: 60_000 })));
      assert.equal(first.filter(Boolean).length, 1);
      assert.equal(await claimOnce(home, 'another'), true, 'claims are per name');
      assert.equal(await claimOnce(home, 'another'), false, 'without a time it is for good');

      await releaseClaim(home, name);
      assert.equal(await claimOnce(home, name, { ttlMs: 60_000 }), true);
      assert.equal(await claimOnce(home, name, { ttlMs: 60_000 }), false);
      const [file] = (await fsp.readdir(path.join(home, 'claims'))).filter((n) => n.startsWith('proxy-'));
      const old = new Date(Date.now() - 120_000);
      await fsp.utimes(path.join(home, 'claims', file), old, old);
      const again = await Promise.all(Array.from({ length: 8 }, () => claimOnce(home, name, { ttlMs: 60_000 })));
      assert.equal(again.filter(Boolean).length, 1, 'an expired claim goes to one window again');
      assert.deepEqual((await fsp.readdir(path.join(home, 'claims'))).sort(), ['another.json', file].sort(), 'nothing left over');
    } finally {
      await fsp.rm(home, { recursive: true, force: true });
    }
  });
});

describe('API key in the user environment', () => {
  const KEY = 'sk-ant-test-first';
  const memEnv = (initial?: string): UserEnvVar & { values: Map<string, string> } => {
    const values = new Map<string, string>(initial ? [[API_KEY_ENV_VAR, initial]] : []);
    return { values, get: async (n) => values.get(n), set: async (n, v) => void values.set(n, v), unset: async (n) => void values.delete(n) };
  };
  const withHome = async (fn: (home: string) => Promise<void>): Promise<void> => {
    const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'fast-opus-key-'));
    try {
      await fn(home);
    } finally {
      await fsp.rm(home, { recursive: true, force: true });
    }
  };

  it('share sets the variable without writing the key to disk, and unshare removes it', () =>
    withHome(async (home) => {
      const env = memEnv();
      const keyEnv = new ApiKeyEnv(home, env, {});
      assert.deepEqual(await keyEnv.status(), { user: 'absent', inProcess: false });
      assert.equal(await keyEnv.share(KEY), 'set');
      assert.equal(env.values.get(API_KEY_ENV_VAR), KEY);
      for (const file of await fsp.readdir(home)) assert.ok(!(await fsp.readFile(path.join(home, file), 'utf8')).includes(KEY), `${file} must not hold the key`);
      assert.equal((await keyEnv.status()).user, 'owned');
      assert.equal(await keyEnv.share(KEY), 'unchanged');
      assert.equal(await keyEnv.unshare(), 'removed');
      assert.equal(env.values.has(API_KEY_ENV_VAR), false);
      assert.equal(await keyEnv.unshare(), 'absent');
    }));

  it('two windows running Set Up at once share the key once and leave a marker that matches it', () =>
    withHome(async (home) => {
      const env = memEnv();
      // Like the real setter (a PowerShell process), slow enough for two windows to overlap.
      const slow: UserEnvVar = { ...env, get: env.get, unset: env.unset, set: async (n, v) => { await new Promise((r) => setTimeout(r, 30)); await env.set(n, v); } };
      const [a, b] = [new ApiKeyEnv(home, slow, {}), new ApiKeyEnv(home, slow, {})];
      assert.deepEqual((await Promise.all([a.share(KEY), b.share(KEY)])).sort(), ['set', 'unchanged']);
      assert.equal((await a.status()).user, 'owned');
      assert.deepEqual((await Promise.all([a.unshare(), b.unshare()])).sort(), ['absent', 'removed']);
      assert.deepEqual(await fsp.readdir(home), [], 'no marker and no lock left');
    }));

  it("never replaces or removes a value it did not set, including one changed after sharing", () =>
    withHome(async (home) => {
      const env = memEnv('sk-ant-users-own');
      const keyEnv = new ApiKeyEnv(home, env, {});
      assert.equal((await keyEnv.status()).user, 'foreign');
      assert.equal(await keyEnv.share(KEY), 'foreign');
      assert.equal(await keyEnv.updateIfOwned(KEY), false);
      assert.equal(await keyEnv.unshare(), 'kept');
      assert.equal(env.values.get(API_KEY_ENV_VAR), 'sk-ant-users-own');

      env.values.clear();
      assert.equal(await keyEnv.share(KEY), 'set');
      env.values.set(API_KEY_ENV_VAR, 'sk-ant-edited-by-user');
      assert.equal((await keyEnv.status()).user, 'foreign');
      assert.equal(await keyEnv.unshare(), 'kept');
      assert.equal(env.values.get(API_KEY_ENV_VAR), 'sk-ant-edited-by-user');
    }));

  it('a new stored key replaces only a variable Fast Claude set', () =>
    withHome(async (home) => {
      const env = memEnv();
      const keyEnv = new ApiKeyEnv(home, env, {});
      assert.equal(await keyEnv.updateIfOwned(KEY), false, 'nothing shared yet');
      assert.equal(env.values.has(API_KEY_ENV_VAR), false);
      await keyEnv.share(KEY);
      assert.equal(await keyEnv.updateIfOwned('sk-ant-test-second'), true);
      assert.equal(env.values.get(API_KEY_ENV_VAR), 'sk-ant-test-second');
      assert.equal(await keyEnv.unshare(), 'removed', 'the replacement is still owned');
    }));

  it('reports a credential this VS Code process already has', () =>
    withHome(async (home) => {
      const keyEnv = new ApiKeyEnv(home, memEnv(), { ANTHROPIC_AUTH_TOKEN: 'token' });
      assert.deepEqual(await keyEnv.status(), { user: 'absent', inProcess: true });
    }));

  it('shares, follows and removes the key the same way through the macOS and the Linux store', () =>
    withHome(async (home) => {
      const l = fakeLaunchctl();
      const stores: [string, UserEnvVar][] = [
        ['darwin', createMacUserEnvVar({ execFile: l.exec, homeDir: path.join(home, 'mac'), env: {}, dataDir: path.join(home, 'mac-data'), uid: 501 })],
        ['linux', createLinuxUserEnvVar({ homeDir: path.join(home, 'linux'), env: {}, dataDir: path.join(home, 'linux-data') })],
      ];
      for (const [platform, env] of stores) {
        const keyEnv = new ApiKeyEnv(path.join(home, `fast-opus-${platform}`), env, {});
        assert.equal(await keyEnv.share(KEY), 'set', platform);
        assert.equal(await env.get(API_KEY_ENV_VAR), KEY, platform);
        assert.equal((await keyEnv.status()).user, 'owned', platform);
        assert.equal(await keyEnv.updateIfOwned('sk-ant-test-second'), true, platform);
        assert.equal(await env.get(API_KEY_ENV_VAR), 'sk-ant-test-second', platform);
        assert.equal(await keyEnv.unshare(), 'removed', platform);
        assert.equal(await env.get(API_KEY_ENV_VAR), undefined, platform);
      }
      assert.deepEqual(await fsp.readdir(path.join(home, 'mac')).catch(() => []), ['Library'], 'only the (now empty) LaunchAgents folder is left');
      assert.deepEqual(await fsp.readdir(path.join(home, 'mac', 'Library', 'LaunchAgents')), []);
    }));

  it('the uninstall hook removes a shared key and leaves a foreign one', () =>
    withHome(async (home) => {
      const env = memEnv();
      await new ApiKeyEnv(home, env, {}).share(KEY);
      const lines = await runUninstall({ home, envVar: env, print: () => undefined });
      assert.equal(env.values.has(API_KEY_ENV_VAR), false);
      assert.ok(lines.some((l) => l.includes(API_KEY_ENV_VAR) && l.includes('removed')));
      assert.ok(lines.every((l) => !l.includes(KEY)));

      const foreign = memEnv('sk-ant-users-own');
      await runUninstall({ home, envVar: foreign, print: () => undefined });
      assert.equal(foreign.values.get(API_KEY_ENV_VAR), 'sk-ant-users-own');
    }));
});

describe('SDK target (mirrors agentHostMain.js Yue)', () => {
  it('computes VS Code targets', () => {
    assert.equal(computeSdkTarget({ platform: 'win32', arch: 'x64', libc: undefined }), 'win32-x64');
    assert.equal(computeSdkTarget({ platform: 'win32', arch: 'arm64', libc: undefined }), 'win32-arm64');
    assert.equal(computeSdkTarget({ platform: 'darwin', arch: 'arm64', libc: undefined }), 'darwin-arm64');
    assert.equal(computeSdkTarget({ platform: 'linux', arch: 'x64', libc: 'glibc' }), 'linux-x64');
    assert.equal(computeSdkTarget({ platform: 'linux', arch: 'arm64', libc: 'musl' }), 'linux-arm64-musl');
    assert.equal(computeSdkTarget({ platform: 'linux', arch: 'x64', libc: 'musl' }, false), 'linux-x64');
    assert.equal(computeSdkTarget({ platform: 'win32', arch: 'ia32', libc: undefined }), undefined);
    assert.equal(computeSdkTarget({ platform: 'freebsd', arch: 'x64', libc: undefined }), undefined);
  });
});

describe('product helpers and paths', () => {
  it('reads agentSdks.claude, validates integrity, expands the URL', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'fast-opus-prod-'));
    try {
      await assert.rejects(readClaudeSdkProductInfo(tmp), /Cannot read/);
      await fsp.writeFile(path.join(tmp, 'product.json'), JSON.stringify({ nameShort: 'Code' }));
      await assert.rejects(readClaudeSdkProductInfo(tmp), /no product.agentSdks.claude/);
      const sha = 'c'.repeat(64);
      await fsp.writeFile(path.join(tmp, 'product.json'), JSON.stringify({ agentSdks: { claude: { version: '0.3.304', urlTemplate: 'https://h/{sdkTarget}.tgz', integrityByTarget: { 'win32-x64': sha, 'linux-x64': 'C'.repeat(64) } } } }));
      const info = await readClaudeSdkProductInfo(tmp);
      assert.equal(info.version, '0.3.304');
      assert.equal(archiveSha256ForTarget(info, 'win32-x64'), sha);
      assert.throws(() => archiveSha256ForTarget(info, 'linux-x64'), /integrity/); // VS Code requires lowercase
      assert.throws(() => archiveSha256ForTarget(info, 'darwin-arm64'), /integrity/);
      assert.equal(expandSdkUrl(info.urlTemplate, 'win32-x64'), 'https://h/win32-x64.tgz');
      assert.throws(() => expandSdkUrl('https://h/{version}/{sdkTarget}', 'x'), /unknown placeholder \{version\}/);
      assert.equal(completeMarkerContent(sha), `v1:${sha}\n`);
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('default home per OS and path comparison', () => {
    assert.equal(defaultFastOpusHome({ LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' }, 'win32', 'C:\\Users\\me'), 'C:\\Users\\me\\AppData\\Local\\fast-opus');
    assert.equal(defaultFastOpusHome({}, 'win32', 'C:\\Users\\me'), 'C:\\Users\\me\\AppData\\Local\\fast-opus');
    assert.equal(defaultFastOpusHome({}, 'linux', '/home/me'), '/home/me/.local/share/fast-opus');
    assert.equal(defaultFastOpusHome({ XDG_DATA_HOME: '/data' }, 'darwin', '/Users/me'), '/data/fast-opus');
    assert.equal(samePath('C:\\A\\B\\', 'c:/a/b', 'win32'), true);
    assert.equal(samePath('/a/B', '/a/b', 'linux'), false);
  });
});
