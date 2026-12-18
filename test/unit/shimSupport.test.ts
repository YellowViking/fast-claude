// envVar implementations (no real writes), uninstall logic, SDK target and product helpers.
import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { API_KEY_ENV_VAR, ApiKeyEnv } from '../../src/shim/apiKeyEnv';
import { createManualUserEnvVar, createWindowsUserEnvVar, ManualEnvVarSetupError, SDK_ROOT_ENV_VAR, type ExecFileFn, type UserEnvVar } from '../../src/shim/envVar';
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

describe('manual (macOS/Linux) env var', () => {
  it('set/unset throw instructions; Linux get reads our environment.d file', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'fast-opus-env-'));
    try {
      const mac = createManualUserEnvVar('darwin', tmp, {});
      assert.equal(mac.automatic, false);
      await assert.rejects(mac.set('X_VAR', '/p'), (e: unknown) => e instanceof ManualEnvVarSetupError && /launchctl setenv X_VAR "\/p"/.test(e.instructions));
      await assert.rejects(mac.unset('X_VAR'), /launchctl unsetenv X_VAR/);
      const calls: string[][] = [];
      const macRead = createManualUserEnvVar('darwin', tmp, {}, async (file, args) => {
        calls.push([file, ...args]);
        return { stdout: '/Users/me/.local/share/fast-opus/claude-sdk-shim\n', stderr: '' };
      });
      assert.equal(await macRead.get('X_VAR'), '/Users/me/.local/share/fast-opus/claude-sdk-shim');
      assert.deepEqual(calls, [['launchctl', 'getenv', 'X_VAR']], 'read-only launchctl call');
      const macFails = createManualUserEnvVar('darwin', tmp, {}, async () => {
        throw new Error('no launchctl');
      });
      assert.equal(await macFails.get('X_VAR'), undefined);
      const linux = createManualUserEnvVar('linux', tmp, {});
      await assert.rejects(linux.set('X_VAR', '/p'), /environment\.d/);
      assert.equal(await linux.get('X_VAR'), undefined);
      const file = path.join(tmp, '.config', 'environment.d', 'fast-opus.conf');
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await fsp.writeFile(file, '# c\nOTHER=1\nX_VAR="/home/me/.local/share/fast-opus/claude-sdk-shim"\n');
      assert.equal(await linux.get('X_VAR'), '/home/me/.local/share/fast-opus/claude-sdk-shim');
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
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
  const memEnv = (initial?: string, automatic = true): UserEnvVar & { values: Map<string, string> } => {
    const values = new Map<string, string>(initial ? [[API_KEY_ENV_VAR, initial]] : []);
    return { values, automatic, get: async (n) => values.get(n), set: async (n, v) => void values.set(n, v), unset: async (n) => void values.delete(n) };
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
      assert.deepEqual(await keyEnv.status(), { user: 'absent', inProcess: false, automatic: true });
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

  it('reports a process credential and writes nothing where the environment is manual', () =>
    withHome(async (home) => {
      const env = memEnv(undefined, false);
      const keyEnv = new ApiKeyEnv(home, env, { ANTHROPIC_AUTH_TOKEN: 'token' });
      assert.deepEqual(await keyEnv.status(), { user: 'absent', inProcess: true, automatic: false });
      assert.equal(await keyEnv.share(KEY), 'manual');
      assert.equal(env.values.size, 0);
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
