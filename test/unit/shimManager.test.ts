// ClaudeAgentShimManager with injected env var, process env, fake VS Code cache and fetch.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { promises as fsp, readFileSync, statSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, afterEach, beforeEach, describe, it } from 'node:test';
import * as tar from 'tar';
import { createMemoryLogger } from '../../src/log';
import { ClaudeAgentShimManager, SDK_ROOT_ENV_VAR, type UserEnvVar } from '../../src/shim';
import { createLinuxUserEnvVar, createMacUserEnvVar, macLaunchAgentFile, parseMacLaunchAgent } from '../../src/shim/envVar';
import { compareVersions, normalizeSdkSpec, resolveNpmSdk } from '../../src/shim/npmRegistry';
import { gcStore, isCompletedSdkDir, isHealthySdkDir, npmStoreDirFor, sdkBinaryFor, sdkEntryFor, storeDirFor, storeRootFor } from '../../src/shim/sdkStore';
import {
  SHIM_TEMPLATE,
  installKeyFor,
  instanceKeyFor,
  isDisabled,
  loadedDirFor,
  readInstalls,
  readInstanceFastMode,
  readShimConfig,
  readShimTemplate,
  shimConfigPath,
  shimEntryFor,
  shimLogPath,
  writeInstalls,
  writeShimConfig,
} from '../../src/shim/shimFiles';

const TARGET = 'win32-x64';
const FAKE_SDK = 'export function query(p){return p} export function startup(p){return p}';

interface Fixture {
  tmp: string;
  home: string;
  appRoot: string;
  userData: string;
  envVar: UserEnvVar & { values: Map<string, string>; sets: number };
  processEnv: NodeJS.ProcessEnv;
  fetchCalls: string[];
  fetchImpl: typeof fetch;
  manager(overrides?: Partial<ConstructorParameters<typeof ClaudeAgentShimManager>[0]>): ClaudeAgentShimManager;
}

const tmps: string[] = [];
after(async () => {
  for (const t of tmps) await fsp.rm(t, { recursive: true, force: true });
});

function memoryEnvVar(): Fixture['envVar'] {
  const values = new Map<string, string>();
  const ev = {
    values,
    sets: 0,
    get: async (n: string) => values.get(n),
    set: async (n: string, v: string) => {
      ev.sets++;
      values.set(n, v);
    },
    unset: async (n: string) => void values.delete(n),
  };
  return ev;
}

async function writeProduct(appRoot: string, version: string, sha: string): Promise<void> {
  await fsp.mkdir(appRoot, { recursive: true });
  await fsp.writeFile(
    path.join(appRoot, 'product.json'),
    JSON.stringify({ agentSdks: { claude: { version, urlTemplate: 'https://cdn.example/agent-sdk/claude/' + version + '/{sdkTarget}.tgz', integrityByTarget: { [TARGET]: sha } } } }),
  );
}

/** A completed VS Code cache dir for `version` with marker sha `sha`. */
async function writeVsCodeCache(userData: string, version: string, sha: string): Promise<string> {
  const dir = path.join(userData, 'agent-host', 'sdk-cache', 'claude', version, TARGET);
  const pkg = path.join(dir, 'node_modules', '@anthropic-ai', 'claude-agent-sdk');
  await fsp.mkdir(pkg, { recursive: true });
  await fsp.writeFile(path.join(pkg, 'sdk.mjs'), FAKE_SDK);
  const bin = path.join(dir, 'node_modules', '@anthropic-ai', `claude-agent-sdk-${TARGET}`);
  await fsp.mkdir(bin, { recursive: true });
  await fsp.writeFile(path.join(bin, 'claude.exe'), 'not really a binary');
  await fsp.writeFile(path.join(dir, '.complete'), `v1:${sha}\n`);
  return dir;
}

/** A real .tgz with node_modules/ at its root (VS Code's layout); returns bytes + sha. */
async function buildTgz(tmp: string, marker: string, withBinary = true): Promise<{ bytes: Buffer; sha: string }> {
  const src = await fsp.mkdtemp(path.join(tmp, 'tgzsrc-'));
  const pkg = path.join(src, 'node_modules', '@anthropic-ai', 'claude-agent-sdk');
  await fsp.mkdir(pkg, { recursive: true });
  await fsp.writeFile(path.join(pkg, 'sdk.mjs'), `${FAKE_SDK} // ${marker}`);
  if (withBinary) {
    const bin = path.join(src, 'node_modules', '@anthropic-ai', `claude-agent-sdk-${TARGET}`);
    await fsp.mkdir(bin, { recursive: true });
    await fsp.writeFile(path.join(bin, 'claude.exe'), 'not really a binary');
  }
  const file = path.join(tmp, `${marker}.tgz`);
  await tar.c({ gzip: true, file, cwd: src }, ['node_modules']);
  const bytes = readFileSync(file);
  return { bytes, sha: createHash('sha256').update(bytes).digest('hex') };
}

const NPM_SDK = '@anthropic-ai/claude-agent-sdk';

/** A .tgz shaped like an npm package (everything under package/) with its registry integrity value. */
async function buildNpmTgz(tmp: string, name: string, version: string, files: Record<string, string>): Promise<{ bytes: Buffer; integrity: string }> {
  const src = await fsp.mkdtemp(path.join(tmp, 'npmsrc-'));
  const pkg = path.join(src, 'package');
  await fsp.mkdir(pkg);
  await fsp.writeFile(path.join(pkg, 'package.json'), JSON.stringify({ name, version }));
  for (const [file, content] of Object.entries(files)) await fsp.writeFile(path.join(pkg, file), content);
  const file = path.join(src, 'package.tgz');
  await tar.c({ gzip: true, file, cwd: src }, ['package']);
  const bytes = readFileSync(file);
  return { bytes, integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}` };
}

interface FakeNpm {
  fetchImpl: typeof fetch;
  calls: string[];
  down: boolean;
  /** Publishes both packages and makes the version "latest". `tamper` serves a platform tarball that differs from its integrity value. */
  publish(version: string, o?: { tamper?: boolean }): Promise<void>;
}

function fakeNpm(tmp: string): FakeNpm {
  const manifests = new Map<string, unknown>();
  const tarballs = new Map<string, Buffer>();
  let latest = '';
  const npm: FakeNpm = {
    calls: [],
    down: false,
    async publish(version, o = {}) {
      const packages: [string, Record<string, string>][] = [
        [NPM_SDK, { 'sdk.mjs': `${FAKE_SDK} // npm ${version}` }],
        [`${NPM_SDK}-${TARGET}`, { 'claude.exe': 'not really a binary' }],
      ];
      for (const [name, files] of packages) {
        const built = await buildNpmTgz(tmp, name, version, files);
        const tarball = `https://registry.npmjs.org/${name}/-/${name.split('/')[1]}-${version}.tgz`;
        manifests.set(`${name}@${version}`, {
          name,
          version,
          dist: { tarball, integrity: built.integrity },
          ...(name === NPM_SDK ? { optionalDependencies: { [`${NPM_SDK}-${TARGET}`]: version, [`${NPM_SDK}-linux-x64`]: version } } : {}),
        });
        tarballs.set(tarball, o.tamper && name !== NPM_SDK ? Buffer.concat([built.bytes, Buffer.from('x')]) : built.bytes);
      }
      latest = version;
    },
    fetchImpl: async (input) => {
      const url = String(input);
      npm.calls.push(url);
      if (npm.down) throw new Error('getaddrinfo ENOTFOUND registry.npmjs.org');
      const bytes = tarballs.get(url);
      if (bytes) return new Response(bytes, { status: 200 });
      const m = /^https:\/\/registry\.npmjs\.org\/(@anthropic-ai\/[^/]+)\/([^/]+)$/.exec(url);
      const manifest = m ? manifests.get(`${m[1]}@${m[2] === 'latest' ? latest : m[2]}`) : undefined;
      return manifest ? new Response(JSON.stringify(manifest), { status: 200 }) : new Response('not found', { status: 404 });
    },
  };
  return npm;
}

async function makeFixture(): Promise<Fixture> {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'fast-opus-mgr-'));
  tmps.push(tmp);
  const fetchCalls: string[] = [];
  const f: Fixture = {
    tmp,
    home: path.join(tmp, 'home'),
    appRoot: path.join(tmp, 'app'),
    userData: path.join(tmp, 'userdata'),
    envVar: memoryEnvVar(),
    processEnv: {},
    fetchCalls,
    fetchImpl: async (input) => {
      fetchCalls.push(String(input));
      return new Response('nope', { status: 404 });
    },
    manager: (overrides = {}) =>
      new ClaudeAgentShimManager({
        log: createMemoryLogger(),
        appRoot: f.appRoot,
        userDataPath: f.userData,
        home: f.home,
        envVar: f.envVar,
        processEnv: f.processEnv,
        fetchImpl: f.fetchImpl,
        extensionVersion: '0.1.0',
        sdkTarget: TARGET,
        ...overrides,
      }),
  };
  return f;
}

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

/** What a process that imported the shim leaves in <shimRoot>/loaded. */
async function writeLoaded(shimRoot: string, record: { pid: number; sdkVersion: string; mainPid?: number; ppid?: number }): Promise<string> {
  const dir = loadedDirFor(shimRoot);
  await fsp.mkdir(dir, { recursive: true });
  const file = path.join(dir, `${record.pid}.json`);
  await fsp.writeFile(file, `${JSON.stringify({ host: os.hostname(), install: '', at: new Date().toISOString(), ...record })}\n`);
  return file;
}

describe('ClaudeAgentShimManager state machine', () => {
  let f: Fixture;
  beforeEach(async () => {
    f = await makeFixture();
    await writeProduct(f.appRoot, '1.0.0', SHA_A);
    await writeVsCodeCache(f.userData, '1.0.0', SHA_A);
  });

  it('not-installed -> enable -> pending-restart -> active -> disable -> disabled-pending-restart', async () => {
    const m = f.manager();
    let s = await m.status();
    assert.equal(s.state, 'not-installed');
    assert.equal(s.platformSupported, true);
    assert.equal(s.fastMode, false);
    assert.equal(s.expectedSdkVersion, '1.0.0');
    assert.equal(s.sdkTarget, TARGET);
    assert.equal(s.shimRoot, path.join(f.home, 'claude-sdk-shim'));

    s = await m.enable();
    assert.equal(s.state, 'pending-restart');
    assert.equal(s.fastMode, true);
    assert.equal(s.shimSdkVersion, '1.0.0');
    assert.deepEqual(s.problems, []);
    assert.equal(f.envVar.values.get(SDK_ROOT_ENV_VAR), m.shimRoot);

    // Simulate the restarted VS Code process.
    f.processEnv[SDK_ROOT_ENV_VAR] = m.shimRoot.toUpperCase(); // Windows paths compare case-insensitively
    const active = f.manager();
    if (process.platform !== 'win32') f.processEnv[SDK_ROOT_ENV_VAR] = m.shimRoot;
    s = await active.status();
    assert.equal(s.state, 'active');

    s = await active.disable();
    assert.equal(s.state, 'disabled-pending-restart');
    assert.equal(s.fastMode, false);
    assert.equal(f.envVar.values.has(SDK_ROOT_ENV_VAR), false);
    assert.ok(await fsp.stat(shimEntryFor(m.shimRoot)), 'shim files are kept');

    delete f.processEnv[SDK_ROOT_ENV_VAR];
    assert.equal((await f.manager().status()).state, 'not-installed');
  });

  it('enable twice does not set the env var again and re-enables fastMode', async () => {
    const m = f.manager();
    await m.enable();
    await m.setFastMode(false);
    const s = await m.enable();
    assert.equal(f.envVar.sets, 1);
    assert.equal(s.fastMode, true);
  });

  it('refuses to touch a foreign override (user scope or process)', async () => {
    f.envVar.values.set(SDK_ROOT_ENV_VAR, path.join(f.tmp, 'dev-sdk'));
    const m = f.manager();
    const s = await m.status();
    assert.equal(s.state, 'foreign-override');
    assert.ok(s.problems.some((p) => p.includes('dev-sdk')));
    await assert.rejects(m.enable(), /developer override/);
    assert.equal(f.envVar.values.get(SDK_ROOT_ENV_VAR), path.join(f.tmp, 'dev-sdk'));
    await m.disable();
    assert.equal(f.envVar.values.get(SDK_ROOT_ENV_VAR), path.join(f.tmp, 'dev-sdk'), 'disable leaves it alone');

    f.envVar.values.clear();
    f.processEnv[SDK_ROOT_ENV_VAR] = path.join(f.tmp, 'other');
    assert.equal((await f.manager().status()).state, 'foreign-override');
    await assert.rejects(f.manager().enable(), /developer override/);
  });

  it('reports error when installed but shim files are missing, and repair fixes it', async () => {
    const m = f.manager();
    await m.enable();
    await fsp.rm(shimEntryFor(m.shimRoot));
    let s = await m.status();
    assert.equal(s.state, 'error');
    assert.ok(s.problems.some((p) => /Repair/.test(p)));
    s = await m.repair();
    assert.equal(s.state, 'pending-restart');
    assert.equal(s.fastMode, true);
  });

  it('reports error when the env var cannot be read', async () => {
    const m = f.manager({ envVar: { get: async () => { throw new Error('boom'); }, set: async () => undefined, unset: async () => undefined } });
    const s = await m.status();
    assert.equal(s.state, 'error');
    assert.ok(s.problems.some((p) => p.includes('boom')));
  });

  it('setFastMode toggles the live config and is a no-op without a shim', async () => {
    const m = f.manager();
    await m.setFastMode(true);
    assert.equal(await readShimConfig(m.shimRoot), undefined);
    await m.enable();
    await m.setFastMode(false);
    assert.equal((await readShimConfig(m.shimRoot))?.fastMode, false);
    assert.equal((await m.status()).fastMode, false);
    await m.setFastMode(true);
    assert.equal((await readShimConfig(m.shimRoot))?.fastMode, true);
  });

  it('parses lastActivity from shim.log and agentHostConfirmed from agenthost.log', async () => {
    const m = f.manager({ logsDir: path.join(f.tmp, 'logs', '20261215T000000', 'window1', 'exthost', 'local.fast-opus') });
    await m.enable();
    let s = await m.status();
    assert.equal(s.lastActivity, undefined);
    assert.equal(s.agentHostConfirmed, undefined, 'no agenthost.log yet');

    const sessionLogs = path.join(f.tmp, 'logs', '20261215T000000');
    await fsp.mkdir(sessionLogs, { recursive: true });
    await fsp.writeFile(path.join(sessionLogs, 'agenthost.log'), '[info] something else\n');
    s = await m.status();
    assert.equal(s.agentHostConfirmed, false);

    await fsp.appendFile(shimLogPath(m.shimRoot), 'garbage\n' + JSON.stringify({ at: new Date(Date.now() + 1000).toISOString(), fn: 'startup', fastMode: true, model: 'claude-opus-5-5' }) + '\n');
    s = await m.status();
    assert.deepEqual({ fn: s.lastActivity?.fn, model: s.lastActivity?.model, fastMode: s.lastActivity?.fastMode }, { fn: 'startup', model: 'claude-opus-5-5', fastMode: true });
    assert.equal(s.agentHostConfirmed, true);

    await fsp.writeFile(shimLogPath(m.shimRoot), '');
    await fsp.writeFile(path.join(sessionLogs, 'agenthost.log'), `[info] [AgentSdkDownloader] claude: using dev override at ${m.shimRoot}\n`);
    assert.equal((await m.status()).agentHostConfirmed, true);
  });

  it('an environment that cannot be written fails Enable instead of reporting success', async () => {
    const broken: UserEnvVar = {
      get: async () => undefined,
      set: async () => { throw new Error('launchctl failed: not permitted'); },
      unset: async () => undefined,
    };
    const m = f.manager({ envVar: broken });
    await assert.rejects(m.enable(), /launchctl failed/);
    assert.equal((await m.status()).state, 'not-installed');
  });

  it('unsupported platform target', async () => {
    const m = f.manager({ sdkTarget: null });
    const s = await m.status();
    assert.equal(s.platformSupported, false);
    assert.ok(s.problems.some((p) => /no build for this platform/.test(p)));
    await assert.rejects(m.enable(), /no build for this platform/);
  });
});

describe('SDK store population', () => {
  let f: Fixture;
  beforeEach(async () => {
    f = await makeFixture();
  });

  it('hard-links from VS Code cache when the marker matches product.json', async () => {
    await writeProduct(f.appRoot, '1.0.0', SHA_A);
    const cache = await writeVsCodeCache(f.userData, '1.0.0', SHA_A);
    const before = readFileSync(path.join(cache, '.complete'), 'utf8');
    await f.manager().enable();
    const store = storeDirFor(f.home, '1.0.0', TARGET);
    assert.equal(await isCompletedSdkDir(store, SHA_A), true);
    assert.equal(readFileSync(path.join(store, '.complete'), 'utf8'), `v1:${SHA_A}\n`);
    const linked = path.join(store, 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'sdk.mjs');
    assert.equal(statSync(linked).nlink, 2, 'hard link');
    assert.deepEqual(f.fetchCalls, []);
    assert.equal(readFileSync(path.join(cache, '.complete'), 'utf8'), before, 'VS Code cache untouched');
    const config = await readShimConfig(f.manager().shimRoot);
    assert.equal(config?.sdkPath, store);
    const shimSource = readFileSync(shimEntryFor(f.manager().shimRoot), 'utf8');
    assert.ok(shimSource.includes('sdk-store'), 'shim imports from our store, not VS Code cache');
    assert.ok(!shimSource.includes('sdk-cache'));
  });

  it('does not trust a VS Code cache whose marker mismatches; downloads instead', async () => {
    const { bytes, sha } = await buildTgz(f.tmp, 'downloaded');
    await writeProduct(f.appRoot, '1.0.0', sha);
    await writeVsCodeCache(f.userData, '1.0.0', SHA_B); // stale/different marker
    f.fetchImpl = async (input) => {
      f.fetchCalls.push(String(input));
      return new Response(bytes, { status: 200, headers: { 'content-length': String(bytes.length) } });
    };
    const progress: string[] = [];
    const s = await f.manager().enable((m) => progress.push(m));
    assert.equal(s.state, 'pending-restart');
    assert.deepEqual(f.fetchCalls, [`https://cdn.example/agent-sdk/claude/1.0.0/${TARGET}.tgz`]);
    const store = storeDirFor(f.home, '1.0.0', TARGET);
    assert.equal(await isCompletedSdkDir(store, sha), true);
    const sdk = readFileSync(path.join(store, 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'sdk.mjs'), 'utf8');
    assert.ok(sdk.includes('downloaded'));
    await assert.rejects(fsp.stat(path.join(store, 'sdk.tgz')), 'archive removed after extraction');
    assert.ok(progress.some((p) => /Downloading/.test(p)));
  });

  it('rejects a download whose sha256 does not match and leaves no store dir', async () => {
    const { bytes } = await buildTgz(f.tmp, 'tampered');
    await writeProduct(f.appRoot, '1.0.0', SHA_A);
    f.fetchImpl = async () => new Response(bytes, { status: 200 });
    await assert.rejects(f.manager().enable(), /SHA-256 does not match/);
    const root = storeRootFor(f.home);
    const left = await fsp.readdir(path.join(root, '1.0.0')).catch(() => [] as string[]);
    assert.deepEqual(left, []);
    assert.equal(f.envVar.values.has(SDK_ROOT_ENV_VAR), false, 'env var not set on failure');
  });

  it('reports HTTP errors and honors abort', async () => {
    await writeProduct(f.appRoot, '1.0.0', SHA_A);
    await assert.rejects(f.manager().enable(), /HTTP 404/);
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(f.manager().enable(undefined, ac.signal));
  });

  it('rejects invalid integrity data', async () => {
    await writeProduct(f.appRoot, '1.0.0', 'ABC');
    await assert.rejects(f.manager().enable(), /integrity/);
  });

  it('ensureUpToDate fetches a new expected version, keeps the previous one, GCs older ones', async () => {
    await writeProduct(f.appRoot, '1.0.0', SHA_A);
    await writeVsCodeCache(f.userData, '1.0.0', SHA_A);
    const m = f.manager();
    await m.enable();
    // An old leftover version in the store.
    const old = storeDirFor(f.home, '0.9.0', TARGET);
    await fsp.mkdir(old, { recursive: true });
    const past = new Date(Date.now() - 86_400_000);
    await fsp.utimes(path.dirname(old), past, past);

    // VS Code updated: product.json now expects 2.0.0.
    await writeProduct(f.appRoot, '2.0.0', SHA_B);
    await writeVsCodeCache(f.userData, '2.0.0', SHA_B);
    const s = await m.ensureUpToDate();
    assert.equal(s.shimSdkVersion, '2.0.0');
    assert.equal(s.expectedSdkVersion, '2.0.0');
    assert.deepEqual(s.problems, []);
    const versions = (await fsp.readdir(storeRootFor(f.home))).sort();
    assert.deepEqual(versions, ['1.0.0', '2.0.0']);
    assert.ok(readFileSync(shimEntryFor(m.shimRoot), 'utf8').includes(path.join('2.0.0', TARGET).split(path.sep).join('/')));
  });

  it('ensureUpToDate does nothing when not installed', async () => {
    await writeProduct(f.appRoot, '1.0.0', SHA_A);
    await writeVsCodeCache(f.userData, '1.0.0', SHA_A);
    const s = await f.manager().ensureUpToDate();
    assert.equal(s.state, 'not-installed');
    await assert.rejects(fsp.stat(storeRootFor(f.home)));
  });

  it('status flags a version mismatch while installed', async () => {
    await writeProduct(f.appRoot, '1.0.0', SHA_A);
    await writeVsCodeCache(f.userData, '1.0.0', SHA_A);
    const m = f.manager();
    await m.enable();
    await writeProduct(f.appRoot, '2.0.0', SHA_B);
    const s = await m.status();
    assert.equal(s.state, 'pending-restart');
    assert.ok(s.problems.some((p) => p.includes('expects Claude Agent SDK 2.0.0')));
  });

  it('repair re-populates a store whose marker was damaged', async () => {
    await writeProduct(f.appRoot, '1.0.0', SHA_A);
    await writeVsCodeCache(f.userData, '1.0.0', SHA_A);
    const m = f.manager();
    await m.enable();
    const store = storeDirFor(f.home, '1.0.0', TARGET);
    await fsp.writeFile(path.join(store, '.complete'), 'v1:junk\n');
    assert.ok((await m.status()).problems.some((p) => /verification/.test(p)));
    const s = await m.repair();
    assert.deepEqual(s.problems, []);
    assert.equal(await isCompletedSdkDir(store, SHA_A), true);
  });
});

describe('a newer SDK from npm (fastOpus.claudeAgent.sdkVersion)', () => {
  const HOUR = 60 * 60_000;
  let f: Fixture;
  let npm: FakeNpm;
  let clock = 0;
  const manager = (): ClaudeAgentShimManager => f.manager({ fetchImpl: npm.fetchImpl, now: () => clock });
  const record = async (m: ClaudeAgentShimManager) => (await readInstalls(m.shimRoot))[instanceKeyFor(process.execPath, f.userData)];
  const storeVersions = async (): Promise<string[]> => (await fsp.readdir(storeRootFor(f.home))).sort();

  beforeEach(async () => {
    f = await makeFixture();
    npm = fakeNpm(f.tmp);
    clock = Date.now();
    await writeProduct(f.appRoot, '1.0.0', SHA_A);
    await writeVsCodeCache(f.userData, '1.0.0', SHA_A);
  });

  it('"latest" newer than VS Code\'s version is fetched, verified and loaded; VS Code\'s version stays as the fallback', async () => {
    await npm.publish('1.2.0');
    const m = manager();
    const progress: string[] = [];
    const s = await m.enable((msg) => progress.push(msg), undefined, { sdkVersion: 'latest' });
    assert.deepEqual(
      [s.state, s.shimSdkVersion, s.expectedSdkVersion, s.sdkChosen, s.wantedSdkVersion, s.lastSdkSource],
      ['pending-restart', '1.2.0', '1.0.0', true, 'latest', 'npm'],
    );
    assert.deepEqual(s.problems, [], 'a version chosen on purpose is not reported as a mismatch');
    assert.ok(progress.some((p) => /from npm/.test(p)));

    const dir = npmStoreDirFor(f.home, '1.2.0', TARGET);
    const r = await record(m);
    assert.deepEqual([r.sdkVersion, r.sdkPath, r.wanted, r.sha256, r.note], ['1.2.0', dir, 'latest', SHA_A, undefined]);
    assert.match(r.marker ?? '', /^[a-f0-9]{64}$/);
    assert.equal(await isHealthySdkDir(dir, r.marker as string, TARGET), true);
    assert.match(readFileSync(sdkEntryFor(dir), 'utf8'), /npm 1\.2\.0/);
    assert.deepEqual((await fsp.readdir(dir)).sort(), ['.complete', 'node_modules'], 'the downloaded archives are gone');
    assert.equal(await isHealthySdkDir(storeDirFor(f.home, '1.0.0', TARGET), SHA_A, TARGET), true);
    assert.deepEqual(await storeVersions(), ['1.0.0', '1.2.0']);
    assert.equal((await readShimConfig(m.shimRoot))?.sdkPath, dir);

    // The next start does not ask npm again...
    const calls = npm.calls.length;
    let again = await m.ensureUpToDate(undefined, undefined, { sdkVersion: 'latest' });
    assert.deepEqual([npm.calls.length, again.lastSdkSource, again.shimSdkVersion], [calls, undefined, '1.2.0']);
    // ...nor does one that does not know the setting; some hours later "latest" is looked up and followed.
    f.processEnv[SDK_ROOT_ENV_VAR] = m.shimRoot;
    await npm.publish('1.3.0');
    clock += 5 * HOUR;
    again = await m.ensureUpToDate();
    assert.deepEqual([npm.calls.length, again.shimSdkVersion], [calls, '1.2.0'], 'not yet');
    clock += 2 * HOUR;
    again = await m.ensureUpToDate();
    assert.deepEqual([again.shimSdkVersion, again.lastSdkSource, again.problems], ['1.3.0', 'npm', []]);
    assert.deepEqual(await storeVersions(), ['1.0.0', '1.2.0', '1.3.0'], 'the version in use before stays for a running agent host');
  });

  it('a VS Code that keeps running is told when upkeep is due, without asking npm or starting a process', async () => {
    await npm.publish('1.2.0');
    const m = manager();
    assert.equal(await m.upkeepDue({ sdkVersion: 'latest' }), false, 'not set up: activation and Enable take care of it');
    await m.enable(undefined, undefined, { sdkVersion: 'latest' });
    f.processEnv[SDK_ROOT_ENV_VAR] = m.shimRoot;
    const calls = npm.calls.length;
    const checkedAt = new Date(clock).toISOString();
    assert.equal((await m.status()).sdkCheckedAt, checkedAt);

    assert.equal(await m.upkeepDue({ sdkVersion: 'latest' }), false);
    clock += 5 * HOUR;
    assert.equal(await m.upkeepDue({ sdkVersion: 'latest' }), false);
    assert.equal(await m.upkeepDue(), false, 'without the setting, what the shim was generated for counts');
    assert.equal(await m.upkeepDue({ sdkVersion: '' }), true, 'another setting');
    clock += 2 * HOUR;
    assert.equal(await m.upkeepDue({ sdkVersion: 'latest' }), true, 'a lookup is due');
    assert.equal(npm.calls.length, calls, 'asking is free');

    await npm.publish('1.3.0');
    let s = await m.ensureUpToDate(undefined, undefined, { sdkVersion: 'latest' });
    assert.deepEqual([s.shimSdkVersion, s.sdkCheckedAt], ['1.3.0', new Date(clock).toISOString()]);
    assert.equal(await m.upkeepDue({ sdkVersion: 'latest' }), false);

    // The newest release is in place already: the lookup is recorded, so it is not repeated at once.
    clock += 7 * HOUR;
    const before = npm.calls.length;
    s = await m.ensureUpToDate(undefined, undefined, { sdkVersion: 'latest' });
    assert.deepEqual([s.shimSdkVersion, s.lastSdkSource, npm.calls.length > before], ['1.3.0', 'store', true]);
    assert.equal(await m.upkeepDue({ sdkVersion: 'latest' }), false);

    // A lookup npm does not answer, with a newer copy in place: that copy stays, and npm is not asked at every check.
    clock += 7 * HOUR;
    npm.down = true;
    s = await m.ensureUpToDate(undefined, undefined, { sdkVersion: 'latest' });
    assert.deepEqual([s.shimSdkVersion, s.problems], ['1.3.0', []], 'the copy in use is kept');
    assert.equal(await m.upkeepDue({ sdkVersion: 'latest' }), false);

    // A copy that is no longer in place.
    await fsp.rm(sdkBinaryFor(npmStoreDirFor(f.home, '1.3.0', TARGET), TARGET));
    assert.equal(await m.upkeepDue({ sdkVersion: 'latest' }), true);
  });

  it('a lookup that failed with nothing newer in place is due again after an hour', async () => {
    await npm.publish('1.2.0');
    npm.down = true;
    const m = manager();
    await m.enable(undefined, undefined, { sdkVersion: 'latest' });
    f.processEnv[SDK_ROOT_ENV_VAR] = m.shimRoot;
    assert.equal(await m.upkeepDue({ sdkVersion: 'latest' }), false);
    clock += 2 * HOUR;
    assert.equal(await m.upkeepDue({ sdkVersion: 'latest' }), true);
    // An exact version that is in place, or the version VS Code ships, never needs a lookup.
    npm.down = false;
    await m.ensureUpToDate(undefined, undefined, { sdkVersion: '1.2.0' });
    clock += 48 * HOUR;
    assert.equal(await m.upkeepDue({ sdkVersion: '1.2.0' }), false);
    await m.ensureUpToDate(undefined, undefined, { sdkVersion: '' });
    clock += 48 * HOUR;
    assert.deepEqual([await m.upkeepDue({ sdkVersion: '' }), (await m.status()).sdkCheckedAt], [false, undefined]);
  });

  it('a version that is not newer than VS Code\'s is not fetched, and clearing the setting returns to VS Code\'s version', async () => {
    await npm.publish('1.2.0');
    const m = manager();
    let s = await m.enable(undefined, undefined, { sdkVersion: '0.9.0' });
    assert.deepEqual([s.shimSdkVersion, s.sdkChosen, s.wantedSdkVersion, s.problems, npm.calls], ['1.0.0', undefined, '0.9.0', [], []]);
    s = await m.ensureUpToDate(undefined, undefined, { sdkVersion: '1.2.0' });
    assert.deepEqual([s.shimSdkVersion, s.sdkChosen, s.wantedSdkVersion], ['1.2.0', true, '1.2.0']);
    const calls = npm.calls.length;
    clock += 48 * HOUR;
    await m.ensureUpToDate(undefined, undefined, { sdkVersion: '1.2.0' });
    assert.equal(npm.calls.length, calls, 'an exact version that is in place needs no lookup');

    s = await m.ensureUpToDate(undefined, undefined, { sdkVersion: '' });
    assert.deepEqual([s.shimSdkVersion, s.sdkChosen, s.wantedSdkVersion, s.problems], ['1.0.0', undefined, undefined, []]);
    const r = await record(m);
    assert.deepEqual([r.sdkPath, r.marker, r.wanted], [storeDirFor(f.home, '1.0.0', TARGET), undefined, undefined]);
  });

  it('two windows that get the same setting change download the chosen version once', async () => {
    const a = manager();
    const b = manager();
    await a.enable();
    f.processEnv[SDK_ROOT_ENV_VAR] = a.shimRoot;
    await npm.publish('1.2.0');
    const [sa, sb] = await Promise.all([
      a.ensureUpToDate(undefined, undefined, { sdkVersion: 'latest' }),
      b.ensureUpToDate(undefined, undefined, { sdkVersion: 'latest' }),
    ]);
    assert.deepEqual([sa.shimSdkVersion, sb.shimSdkVersion], ['1.2.0', '1.2.0']);
    assert.equal(npm.calls.filter((url) => url.endsWith('.tgz')).length, 2, 'the SDK and its binary package, once each');
    assert.deepEqual([sa.lastSdkSource, sb.lastSdkSource].filter(Boolean), ['npm'], 'the window that came second found the work done');
    assert.deepEqual([...sa.problems, ...sb.problems], []);
    assert.equal(await fsp.stat(path.join(f.home, 'store.lock')).catch(() => undefined), undefined, 'lock released');
  });

  it('two VS Code instances of one installation (separate user data dirs) keep their own SDK version and fast mode', async () => {
    await npm.publish('1.1.0');
    await npm.publish('1.2.0');
    const userDataB = path.join(f.tmp, 'userdata-b');
    const a = manager();
    const b = f.manager({ fetchImpl: npm.fetchImpl, now: () => clock, userDataPath: userDataB });
    await a.enable(undefined, undefined, { sdkVersion: 'latest', fastMode: true });
    f.processEnv[SDK_ROOT_ENV_VAR] = a.shimRoot;
    await b.ensureUpToDate(undefined, undefined, { sdkVersion: '1.1.0', fastMode: false });

    const root = a.shimRoot;
    const keyA = instanceKeyFor(process.execPath, f.userData);
    const keyB = instanceKeyFor(process.execPath, userDataB);
    let installs = await readInstalls(root);
    assert.deepEqual(Object.keys(installs).sort(), [keyA, keyB].sort());
    assert.deepEqual([installs[keyA].sdkVersion, installs[keyB].sdkVersion], ['1.2.0', '1.1.0']);
    let [sa, sb] = [await a.status(), await b.status()];
    assert.deepEqual([sa.shimSdkVersion, sa.fastMode, sb.shimSdkVersion, sb.fastMode], ['1.2.0', true, '1.1.0', false]);
    assert.deepEqual([...sa.problems, ...sb.problems], []);

    // A window of the first instance applies its setting again (a start, a changed setting).
    await a.setFastMode(true);
    [sa, sb] = [await a.status(), await b.status()];
    assert.deepEqual([sa.fastMode, sb.fastMode], [true, false], 'the other instance keeps its own value');
    assert.deepEqual([await readInstanceFastMode(root, keyA), await readInstanceFastMode(root, keyB)], [true, false]);

    // Regenerating for one instance keeps the other one's record and SDK copy.
    await a.repair();
    installs = await readInstalls(root);
    assert.deepEqual([installs[keyA].sdkVersion, installs[keyB].sdkVersion], ['1.2.0', '1.1.0']);
    assert.deepEqual(await storeVersions(), ['1.0.0', '1.1.0', '1.2.0']);
  });

  it('when npm cannot be reached VS Code\'s version is used and the reason is reported, then retried', async () => {
    await npm.publish('1.2.0');
    npm.down = true;
    const m = manager();
    let s = await m.enable(undefined, undefined, { sdkVersion: 'latest' });
    assert.deepEqual([s.state, s.shimSdkVersion, s.sdkChosen], ['pending-restart', '1.0.0', undefined]);
    assert.equal(s.problems.length, 1);
    assert.match(s.problems[0], /Claude Agent SDK latest .*could not be fetched from npm: .*ENOTFOUND.*VS Code's own 1\.0\.0/);
    f.processEnv[SDK_ROOT_ENV_VAR] = m.shimRoot;

    npm.down = false;
    const calls = npm.calls.length;
    s = await m.ensureUpToDate(undefined, undefined, { sdkVersion: 'latest' });
    assert.deepEqual([npm.calls.length, s.shimSdkVersion], [calls, '1.0.0'], 'not retried on every start');
    clock += 2 * HOUR;
    s = await m.ensureUpToDate(undefined, undefined, { sdkVersion: 'latest' });
    assert.deepEqual([s.shimSdkVersion, s.sdkChosen, s.problems], ['1.2.0', true, []]);

    // A later release that fails verification: the copy in use is kept.
    await npm.publish('1.4.0', { tamper: true });
    clock += 25 * HOUR;
    s = await m.ensureUpToDate(undefined, undefined, { sdkVersion: 'latest' });
    assert.deepEqual([s.shimSdkVersion, s.sdkChosen, s.problems], ['1.2.0', true, []]);
    assert.deepEqual(await storeVersions(), ['1.0.0', '1.2.0'], 'nothing of the rejected download is left');
  });

  it('a package that does not match its integrity value is never used', async () => {
    await npm.publish('1.4.0', { tamper: true });
    const s = await manager().enable(undefined, undefined, { sdkVersion: 'latest' });
    assert.equal(s.shimSdkVersion, '1.0.0');
    assert.match(s.problems.join('\n'), /does not match the sha512 integrity value/);
    assert.deepEqual(await storeVersions(), ['1.0.0']);
  });

  it('the registry lookup accepts only release versions, this platform, and downloads from the registry itself', async () => {
    await npm.publish('1.5.0');
    const release = await resolveNpmSdk('latest', TARGET, npm.fetchImpl);
    assert.deepEqual([release.version, release.sdk.name, release.binary.name], ['1.5.0', NPM_SDK, `${NPM_SDK}-${TARGET}`]);
    assert.match(release.binary.integrity, /^sha512-/);
    await assert.rejects(resolveNpmSdk('latest', 'win32-arm64', npm.fetchImpl), /no build for this platform \(win32-arm64\)/);
    await assert.rejects(resolveNpmSdk('9.9.9', TARGET, npm.fetchImpl), /did not answer .*HTTP 404/);
    await assert.rejects(resolveNpmSdk('^1.0.0', TARGET, npm.fetchImpl), /not "latest" or a version/);
    const answer = (manifest: unknown): typeof fetch => async () => new Response(JSON.stringify(manifest), { status: 200 });
    const dist = { tarball: `https://registry.npmjs.org/${NPM_SDK}/-/x.tgz`, integrity: 'sha512-AAAA' };
    await assert.rejects(resolveNpmSdk('latest', TARGET, answer({ name: NPM_SDK, version: '1.5.0', dist: { ...dist, tarball: 'https://evil.example/x.tgz' } })), /no usable download address/);
    await assert.rejects(resolveNpmSdk('latest', TARGET, answer({ name: NPM_SDK, version: '1.5.0', dist: { ...dist, integrity: 'sha1-AAAA' } })), /sha512 integrity value/);
    await assert.rejects(resolveNpmSdk('latest', TARGET, answer({ name: NPM_SDK, version: '1.5.0-beta.1', dist })), /names no release version/);
    await assert.rejects(resolveNpmSdk('latest', TARGET, answer({ name: 'something-else', version: '1.5.0', dist })), /names no release version/);
    assert.deepEqual([compareVersions('0.3.352', '0.3.304'), compareVersions('0.10.0', '0.9.9'), compareVersions('1.0', '1.0.0'), compareVersions('0.3.9', '0.3.10')], [1, 1, 0, -1]);
    assert.deepEqual(['latest', ' 0.3.352 ', 'vscode', '', '1.2', 'v1.2.3', 5].map(normalizeSdkSpec), ['latest', '0.3.352', '', '', '', '', '']);
  });

  it('when VS Code catches up with the chosen version, its own copy is used again', async () => {
    await npm.publish('1.2.0');
    const m = manager();
    await m.enable(undefined, undefined, { sdkVersion: 'latest' });
    f.processEnv[SDK_ROOT_ENV_VAR] = m.shimRoot;
    await writeProduct(f.appRoot, '1.2.0', SHA_B);
    await writeVsCodeCache(f.userData, '1.2.0', SHA_B);
    assert.deepEqual((await m.status()).problems, [], 'the same version from npm is not a problem meanwhile');
    const s = await m.ensureUpToDate(undefined, undefined, { sdkVersion: 'latest' });
    assert.deepEqual([s.shimSdkVersion, s.expectedSdkVersion, s.sdkChosen, s.problems], ['1.2.0', '1.2.0', undefined, []]);
    const r = await record(m);
    assert.deepEqual([r.sdkPath, r.marker, r.wanted], [storeDirFor(f.home, '1.2.0', TARGET), undefined, 'latest']);
  });

  it('a damaged chosen copy is reported and fetched again by repair', async () => {
    await npm.publish('1.2.0');
    const m = manager();
    await m.enable(undefined, undefined, { sdkVersion: '1.2.0' });
    const dir = npmStoreDirFor(f.home, '1.2.0', TARGET);
    await fsp.rm(sdkBinaryFor(dir, TARGET));
    assert.match((await m.status()).problems.join('\n'), /failed verification/);
    const s = await m.repair(undefined, undefined, { sdkVersion: '1.2.0' });
    assert.deepEqual([s.shimSdkVersion, s.lastSdkSource, s.problems], ['1.2.0', 'npm', []]);
    assert.equal(await isHealthySdkDir(dir, (await record(m)).marker as string, TARGET), true);
    assert.deepEqual(await fsp.readdir(path.dirname(dir)), [`${TARGET}.npm`], 'no temp or aside dirs left');
  });
});

describe('gcStore', () => {
  let tmp = '';
  beforeEach(async () => {
    tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'fast-opus-gc-'));
  });
  afterEach(async () => {
    await fsp.rm(tmp, { recursive: true, force: true });
  });

  it('keeps required versions plus the newest others up to the cap, removes temp leftovers', async () => {
    const root = storeRootFor(tmp);
    const mk = async (v: string, ageMs: number): Promise<void> => {
      await fsp.mkdir(path.join(root, v, TARGET), { recursive: true });
      const t = new Date(Date.now() - ageMs);
      await fsp.utimes(path.join(root, v), t, t);
    };
    await mk('1', 4000_000);
    await mk('2', 3000_000);
    await mk('3', 1000_000);
    await mk('4', 0);
    const oldTmp = path.join(root, '4', `${TARGET}.tmp.1.old`);
    await fsp.mkdir(oldTmp, { recursive: true });
    const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);
    await fsp.utimes(oldTmp, twoDaysAgo, twoDaysAgo);
    // Another process may still be populating a fresh temp dir: it must survive.
    await fsp.mkdir(path.join(root, '4', `${TARGET}.tmp.2.fresh`), { recursive: true });
    await fsp.mkdir(path.join(root, '4', `${TARGET}.deleting.xyz`), { recursive: true });
    const removed = await gcStore(tmp, new Set(['4']), createMemoryLogger());
    assert.deepEqual(removed.sort(), ['1', '2']);
    assert.deepEqual((await fsp.readdir(root)).sort(), ['3', '4']);
    assert.deepEqual((await fsp.readdir(path.join(root, '4'))).sort(), [TARGET, `${TARGET}.tmp.2.fresh`]);
  });

  it('tolerates a missing store', async () => {
    assert.deepEqual(await gcStore(path.join(tmp, 'nope'), new Set(), createMemoryLogger()), []);
  });
});

describe('store races, install registry and fast mode during long operations', () => {
  let f: Fixture;
  beforeEach(async () => {
    f = await makeFixture();
  });

  /** A fetch that serves the archive after `gate` resolves, counting calls. */
  function slowFetch(bytes: Buffer, gate: Promise<void>): { fetchImpl: typeof fetch; calls: () => number } {
    let calls = 0;
    return {
      calls: () => calls,
      fetchImpl: async (_input, init) => {
        calls++;
        // Like real fetch: an abort rejects while waiting.
        await new Promise<void>((resolve, reject) => {
          const signal = init?.signal;
          if (signal?.aborted) return reject(signal.reason);
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          void gate.then(resolve);
        });
        return new Response(bytes, { status: 200 });
      },
    };
  }

  it('two windows populating the same store concurrently download once and end with a healthy copy', async () => {
    const { bytes, sha } = await buildTgz(f.tmp, 'race');
    await writeProduct(f.appRoot, '1.0.0', sha);
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const net = slowFetch(bytes, gate);
    const a = f.manager({ fetchImpl: net.fetchImpl });
    const b = f.manager({ fetchImpl: net.fetchImpl });
    const pa = a.enable();
    const pb = b.ensureUpToDate().then(() => b.repair());
    setTimeout(open, 50);
    const [sa, sb] = await Promise.all([pa, pb]);
    assert.equal(net.calls(), 1, 'the second window found the finished copy under the lock');
    assert.deepEqual(sa.problems, []);
    assert.deepEqual(sb.problems, []);
    const store = storeDirFor(f.home, '1.0.0', TARGET);
    assert.equal(await isHealthySdkDir(store, sha, TARGET), true);
    const left = await fsp.readdir(path.dirname(store));
    assert.deepEqual(left, [TARGET], 'no temp or aside dirs left');
    assert.equal(await fsp.stat(path.join(f.home, 'store.lock')).catch(() => undefined), undefined, 'lock released');
  });

  it('a stale lock from a dead process is broken; a live one is waited for (abortably)', async () => {
    await writeProduct(f.appRoot, '1.0.0', SHA_A);
    await writeVsCodeCache(f.userData, '1.0.0', SHA_A);
    const lock = path.join(f.home, 'store.lock');
    await fsp.mkdir(lock, { recursive: true });
    await fsp.writeFile(path.join(lock, 'owner.json'), JSON.stringify({ pid: 2 ** 30, hostname: os.hostname(), at: Date.now(), token: 'dead' }));
    assert.equal((await f.manager().enable()).state, 'pending-restart');

    await fsp.mkdir(lock, { recursive: true });
    await fsp.writeFile(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, hostname: os.hostname(), at: Date.now(), token: 'alive' }));
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    await assert.rejects(f.manager().repair(undefined, ac.signal));
    assert.ok(await fsp.stat(lock), 'a live lock is left alone');
    await fsp.rm(lock, { recursive: true, force: true });
  });

  it('a store copy missing its claude binary is unhealthy, reported, and replaced by repair', async () => {
    await writeProduct(f.appRoot, '1.0.0', SHA_A);
    await writeVsCodeCache(f.userData, '1.0.0', SHA_A);
    const m = f.manager();
    await m.enable();
    const store = storeDirFor(f.home, '1.0.0', TARGET);
    await fsp.rm(sdkBinaryFor(store, TARGET));
    assert.equal(await isHealthySdkDir(store, SHA_A, TARGET), false);
    assert.ok((await m.status()).problems.some((p) => /claude binary/.test(p)));
    const s = await m.repair();
    assert.deepEqual(s.problems, []);
    assert.equal(s.lastSdkSource, 'vscode-cache');
    assert.equal(await isHealthySdkDir(store, SHA_A, TARGET), true);
    assert.deepEqual(await fsp.readdir(path.dirname(store)), [TARGET]);
  });

  it('a download without the native binary is rejected before it is marked complete', async () => {
    const { bytes, sha } = await buildTgz(f.tmp, 'nobinary', false);
    await writeProduct(f.appRoot, '1.0.0', sha);
    f.fetchImpl = async () => new Response(bytes, { status: 200 });
    await assert.rejects(f.manager().enable(), /incomplete/);
    assert.deepEqual(await fsp.readdir(path.join(storeRootFor(f.home), '1.0.0')).catch(() => []), []);
  });

  it('two VS Code installations share the shim: both are registered and GC keeps both versions', async () => {
    const appB = path.join(f.tmp, 'appB');
    await writeProduct(f.appRoot, '1.0.0', SHA_A);
    await writeProduct(appB, '2.0.0', SHA_B);
    await writeVsCodeCache(f.userData, '1.0.0', SHA_A);
    await writeVsCodeCache(f.userData, '2.0.0', SHA_B);
    const stable = f.manager({ execPath: 'C:/Program Files/Microsoft VS Code/Code.exe' });
    const insiders = f.manager({ execPath: 'C:/Program Files/Microsoft VS Code Insiders/Code - Insiders.exe', appRoot: appB });
    await stable.enable();
    f.processEnv[SDK_ROOT_ENV_VAR] = stable.shimRoot;
    await insiders.ensureUpToDate();
    let installs = await readInstalls(stable.shimRoot);
    const keyA = instanceKeyFor('C:/Program Files/Microsoft VS Code/Code.exe', f.userData);
    const keyB = instanceKeyFor('C:/Program Files/Microsoft VS Code Insiders/Code - Insiders.exe', f.userData);
    assert.deepEqual(Object.keys(installs).sort(), [keyA, keyB].sort());
    assert.equal(installs[keyA].sdkVersion, '1.0.0');
    assert.equal(installs[keyB].sdkVersion, '2.0.0');
    assert.equal((await stable.status()).shimSdkVersion, '1.0.0', "each installation reports its own SDK");
    assert.equal((await insiders.status()).shimSdkVersion, '2.0.0');

    // Stable updates to 3.0.0: Insiders' 2.0.0 (its agent host may be running) must survive the GC.
    await writeProduct(f.appRoot, '3.0.0', SHA_A.replace(/a/g, 'c'));
    await writeVsCodeCache(f.userData, '3.0.0', SHA_A.replace(/a/g, 'c'));
    await stable.ensureUpToDate();
    assert.deepEqual((await fsp.readdir(storeRootFor(f.home))).sort(), ['1.0.0', '2.0.0', '3.0.0']);
    installs = await readInstalls(stable.shimRoot);
    assert.equal(installs[keyA].sdkVersion, '3.0.0');
    assert.equal(installs[keyB].sdkVersion, '2.0.0');
  });

  it('ensureUpToDate regenerates a shim written by another Fast Claude version (e.g. after an upgrade)', async () => {
    await writeProduct(f.appRoot, '1.0.0', SHA_A);
    await writeVsCodeCache(f.userData, '1.0.0', SHA_A);
    await f.manager().enable();
    f.processEnv[SDK_ROOT_ENV_VAR] = f.manager().shimRoot;
    const before = readFileSync(shimEntryFor(f.manager().shimRoot), 'utf8');
    assert.match(before, /fast-opus@0\.1\.0/);
    await f.manager({ extensionVersion: '0.2.0' }).ensureUpToDate();
    assert.match(readFileSync(shimEntryFor(f.manager().shimRoot), 'utf8'), /fast-opus@0\.2\.0/);
    assert.equal((await readShimConfig(f.manager().shimRoot))?.generatedBy, 'fast-opus@0.2.0');
  });

  it('setFastMode during a long download is applied at once and survives the regenerated config', async () => {
    const { bytes, sha } = await buildTgz(f.tmp, 'slow');
    await writeProduct(f.appRoot, '1.0.0', SHA_A);
    await writeVsCodeCache(f.userData, '1.0.0', SHA_A);
    const m = f.manager();
    await m.enable();
    f.processEnv[SDK_ROOT_ENV_VAR] = m.shimRoot;
    // VS Code moved to 2.0.0, which must be downloaded.
    await writeProduct(f.appRoot, '2.0.0', sha);
    let open!: () => void;
    const net = slowFetch(bytes, new Promise<void>((r) => (open = r)));
    const updating = f.manager({ fetchImpl: net.fetchImpl });
    const update = updating.ensureUpToDate(undefined, undefined, { fastMode: true });
    await new Promise((r) => setTimeout(r, 50));
    const t0 = Date.now();
    await updating.setFastMode(false);
    assert.ok(Date.now() - t0 < 1000, 'not queued behind the download');
    assert.equal((await readShimConfig(m.shimRoot))?.fastMode, false);
    open();
    const s = await update;
    assert.equal(s.shimSdkVersion, '2.0.0');
    assert.equal((await readShimConfig(m.shimRoot))?.fastMode, false, 'the regenerated config keeps the toggle');
  });

  it('disable during a download turns fast mode off at once and aborts the setup', async () => {
    const { bytes, sha } = await buildTgz(f.tmp, 'abort');
    await writeProduct(f.appRoot, '1.0.0', sha);
    const net = slowFetch(bytes, new Promise<void>(() => undefined));
    const m = f.manager({ fetchImpl: net.fetchImpl });
    const enabling = m.enable();
    await new Promise((r) => setTimeout(r, 50));
    const s = await m.disable();
    await assert.rejects(enabling);
    assert.equal(s.state, 'not-installed');
    assert.equal(f.envVar.values.has(SDK_ROOT_ENV_VAR), false);
  });

  it('enable keeps the SDK version the shim used before, even when other leftovers are newer', async () => {
    await writeProduct(f.appRoot, '1.0.0', SHA_A);
    await writeVsCodeCache(f.userData, '1.0.0', SHA_A);
    const m = f.manager();
    await m.enable();
    await fsp.mkdir(storeDirFor(f.home, '9.9.9', TARGET), { recursive: true }); // newer mtime than 1.0.0
    await writeProduct(f.appRoot, '2.0.0', SHA_B);
    await writeVsCodeCache(f.userData, '2.0.0', SHA_B);
    await m.enable();
    const versions = (await fsp.readdir(storeRootFor(f.home))).sort();
    assert.ok(versions.includes('1.0.0'), versions.join(','));
    assert.ok(versions.includes('2.0.0'));
  });

  it('a lost config is regenerated with the setting (or off), never silently with fast mode on', async () => {
    await writeProduct(f.appRoot, '1.0.0', SHA_A);
    await writeVsCodeCache(f.userData, '1.0.0', SHA_A);
    await f.manager().enable();
    f.processEnv[SDK_ROOT_ENV_VAR] = f.manager().shimRoot;
    const root = f.manager().shimRoot;
    await fsp.rm(shimConfigPath(root));
    assert.equal((await f.manager().status()).state, 'error');
    let s = await f.manager().repair(undefined, undefined, { fastMode: false });
    assert.equal(s.state, 'active');
    assert.equal(s.fastMode, false);
    await fsp.rm(shimConfigPath(root));
    s = await f.manager().ensureUpToDate();
    assert.equal(s.state, 'active', 'startup upkeep heals the error state');
    assert.equal(s.fastMode, false, 'no setting passed and no readable config: off');
    await f.manager().setFastMode(true);
    s = await f.manager().repair();
    assert.equal(s.fastMode, true, 'what this VS Code instance asked for is kept');
    assert.equal((await readShimConfig(root))?.fastMode, true);
    // A shim from before fast mode was recorded per instance has only the shared value.
    await fsp.rm(path.join(root, 'instances'), { recursive: true, force: true });
    s = await f.manager().repair();
    assert.equal(s.fastMode, true, 'a readable config keeps its value');
    await writeShimConfig(root, { ...(await readShimConfig(root))!, fastMode: false });
    s = await f.manager().repair();
    assert.equal(s.fastMode, false);
  });

  it('Disable in one window stops another window that is in the middle of an update, until Enable', async () => {
    const { bytes, sha } = await buildTgz(f.tmp, 'other-window');
    await writeProduct(f.appRoot, '1.0.0', SHA_A);
    await writeVsCodeCache(f.userData, '1.0.0', SHA_A);
    const a = f.manager();
    await a.enable();
    f.processEnv[SDK_ROOT_ENV_VAR] = a.shimRoot;
    await writeProduct(f.appRoot, '2.0.0', sha);
    let open!: () => void;
    const net = slowFetch(bytes, new Promise<void>((r) => (open = r)));
    const b = f.manager({ fetchImpl: net.fetchImpl });
    const update = b.ensureUpToDate(undefined, undefined, { fastMode: true });
    await new Promise((r) => setTimeout(r, 50));

    const t0 = Date.now();
    const off = await a.disable();
    assert.ok(Date.now() - t0 < 2000, 'not queued behind the other window\'s download');
    assert.equal(off.fastMode, false);
    assert.equal(await isDisabled(f.home), true);
    assert.equal((await readShimConfig(a.shimRoot))?.fastMode, false);

    open();
    const s = await update; // another window's manager: Disable cannot abort it
    assert.equal(s.shimSdkVersion, '2.0.0');
    assert.equal(s.fastMode, false);
    assert.equal((await readShimConfig(a.shimRoot))?.fastMode, false, 'the regenerated config stays off');
    // What the other window does after its update, and on every setting change.
    await b.setFastMode(true);
    assert.equal((await readShimConfig(a.shimRoot))?.fastMode, false);
    assert.equal((await b.status()).fastMode, false);

    await b.enable();
    assert.equal(await isDisabled(f.home), false);
    assert.equal((await readShimConfig(a.shimRoot))?.fastMode, true);
    assert.equal((await a.status()).fastMode, true, 'every window sees it');
  });

  it('toggles from several windows at once leave a readable config and no lock behind', async () => {
    await writeProduct(f.appRoot, '1.0.0', SHA_A);
    await writeVsCodeCache(f.userData, '1.0.0', SHA_A);
    const windows = [f.manager(), f.manager(), f.manager()];
    await windows[0].enable();
    f.processEnv[SDK_ROOT_ENV_VAR] = windows[0].shimRoot;
    const before = await windows[0].changeStamp();
    await Promise.all([
      ...windows.flatMap((w, i) => [w.setFastMode(i % 2 === 0), w.setFastMode(i % 2 === 1)]),
      windows[1].repair(),
    ]);
    await Promise.all(windows.map((w) => w.setFastMode(false)));
    const config = await readShimConfig(windows[0].shimRoot);
    assert.deepEqual([config?.fastMode, config?.sdkVersion], [false, '1.0.0']);
    assert.deepEqual((await Promise.all(windows.map((w) => w.status()))).map((s) => [s.state, s.fastMode, s.problems.length]), [
      ['active', false, 0],
      ['active', false, 0],
      ['active', false, 0],
    ]);
    assert.notEqual(await windows[2].changeStamp(), before, 'a window can tell that another one changed something');
    assert.deepEqual((await fsp.readdir(f.home)).filter((n) => n.includes('.lock')), []);
  });

  it('keeps the SDK copy a running agent host has loaded, and forgets agent hosts that are gone', async () => {
    await writeProduct(f.appRoot, '1.0.0', SHA_A);
    await writeVsCodeCache(f.userData, '1.0.0', SHA_A);
    const m = f.manager({ isAlive: (pid) => pid === 111 || pid === 333 });
    await m.enable();
    f.processEnv[SDK_ROOT_ENV_VAR] = m.shimRoot;
    for (const version of ['0.7.0', '0.8.0', '0.9.0']) await fsp.mkdir(storeDirFor(f.home, version, TARGET), { recursive: true });
    const live = await writeLoaded(m.shimRoot, { pid: 111, sdkVersion: '0.8.0' });
    const gone = await writeLoaded(m.shimRoot, { pid: 222, sdkVersion: '0.9.0' });
    // Its pid names a process again, but the VS Code it belonged to is gone.
    const reused = await writeLoaded(m.shimRoot, { pid: 333, mainPid: 444, sdkVersion: '0.7.0' });
    await writeProduct(f.appRoot, '2.0.0', SHA_B);
    await writeVsCodeCache(f.userData, '2.0.0', SHA_B);
    await m.ensureUpToDate();
    assert.deepEqual((await fsp.readdir(storeRootFor(f.home))).sort(), ['0.8.0', '1.0.0', '2.0.0']);
    assert.ok(await fsp.stat(live));
    assert.equal(await fsp.stat(gone).catch(() => undefined), undefined);
    assert.equal(await fsp.stat(reused).catch(() => undefined), undefined);
  });

  it('reports what the agent host of this VS Code instance has loaded, not another instance\'s', async () => {
    await writeProduct(f.appRoot, '1.0.0', SHA_A);
    await writeVsCodeCache(f.userData, '1.0.0', SHA_A);
    const here = f.manager({ mainPid: 5000, isAlive: () => true });
    await here.enable();
    f.processEnv[SDK_ROOT_ENV_VAR] = here.shimRoot;
    assert.equal((await here.status()).loadedSdkVersion, undefined);
    await writeLoaded(here.shimRoot, { pid: 10, mainPid: 5000, sdkVersion: '0.9.0' });
    await writeLoaded(here.shimRoot, { pid: 11, ppid: 6000, sdkVersion: '0.7.0' });
    const entry = (pid: number, model: string, at: number): string => `${JSON.stringify({ at: new Date(at).toISOString(), fn: 'query', fastMode: true, model, pid })}\n`;
    await fsp.appendFile(shimLogPath(here.shimRoot), entry(10, 'mine', 1000) + entry(11, 'theirs', 2000));

    let s = await here.status();
    assert.deepEqual([s.shimSdkVersion, s.loadedSdkVersion, s.loadedPid, s.lastActivity?.model], ['1.0.0', '0.9.0', 10, 'mine']);
    assert.deepEqual(await here.loadedAgentHost(), { pid: 10, sdkVersion: '0.9.0' });
    // The agent host was restarted: the new process is the one that counts, also while the old record is still there.
    const restarted = path.join(loadedDirFor(here.shimRoot), '12.json');
    await fsp.writeFile(restarted, `${JSON.stringify({ host: os.hostname(), install: '', at: new Date(Date.now() + 60_000).toISOString(), pid: 12, mainPid: 5000, sdkVersion: '1.0.0' })}\n`);
    assert.deepEqual(await here.loadedAgentHost(), { pid: 12, sdkVersion: '1.0.0' });
    assert.deepEqual(await here.agentHostAfterRestart(10, 0), { pid: 12, sdkVersion: '1.0.0' });
    await fsp.rm(restarted);
    assert.equal(await here.agentHostAfterRestart(10, 20, 5), undefined, 'the agent host from before the request does not count');
    // The new process imports the shim a moment after the request.
    const late = setTimeout(() => void writeLoaded(here.shimRoot, { pid: 13, mainPid: 5000, sdkVersion: '1.0.0' }), 30);
    try {
      assert.equal((await here.agentHostAfterRestart(10, 5_000, 10))?.pid, 13);
    } finally {
      clearTimeout(late);
      await fsp.rm(path.join(loadedDirFor(here.shimRoot), '13.json'), { force: true });
    }
    s = await f.manager({ mainPid: 6000, isAlive: () => true }).status();
    assert.deepEqual([s.loadedSdkVersion, s.lastActivity?.model], ['0.7.0', 'theirs']);
    s = await f.manager({ mainPid: 7000, isAlive: () => true }).status();
    assert.deepEqual([s.loadedSdkVersion, s.lastActivity], [undefined, undefined], 'a VS Code whose agent host has not started shows nobody else\'s activity');
    s = await f.manager({ mainPid: 5000, isAlive: () => false }).status();
    assert.equal(s.loadedSdkVersion, undefined, 'a record left behind by a process that is gone');
  });

  it('a shim written by an earlier build is regenerated, and its record moves to this instance', async () => {
    await writeProduct(f.appRoot, '1.0.0', SHA_A);
    await writeVsCodeCache(f.userData, '1.0.0', SHA_A);
    const m = f.manager();
    await m.enable();
    const root = m.shimRoot;
    f.processEnv[SDK_ROOT_ENV_VAR] = root;
    assert.equal(await readShimTemplate(root), SHIM_TEMPLATE);
    const key = instanceKeyFor(process.execPath, f.userData);
    const legacy = installKeyFor(process.execPath);
    const record = (await readInstalls(root))[key];

    // As the build before left it: no revision line, the record under the installation alone.
    const entry = shimEntryFor(root);
    await fsp.writeFile(entry, readFileSync(entry, 'utf8').replace(/^\/\/ fast-opus-shim-template: .*\r?\n/m, ''));
    await writeInstalls(root, { [legacy]: record });
    assert.equal(await readShimTemplate(root), 1);
    let s = await m.status();
    assert.deepEqual([s.state, s.shimSdkVersion, s.problems], ['active', '1.0.0', []], 'the old record still counts');
    s = await m.ensureUpToDate();
    assert.deepEqual([s.state, s.shimSdkVersion, s.problems], ['active', '1.0.0', []]);
    assert.equal(await readShimTemplate(root), SHIM_TEMPLATE);
    assert.deepEqual(Object.keys(await readInstalls(root)), [key]);

    // A record another user data dir left under that key is not ours to remove, and what a newer
    // Fast Claude recorded in it survives a rewrite by this one.
    const theirs = { ...record, vscodeCacheRoot: path.join(f.tmp, 'other', 'agent-host', 'sdk-cache', 'claude'), future: 'kept' };
    await writeInstalls(root, { [legacy]: theirs, [key]: record });
    await m.repair();
    const installs = await readInstalls(root);
    assert.deepEqual(Object.keys(installs).sort(), [legacy, key].sort());
    assert.equal((installs[legacy] as unknown as Record<string, unknown>).future, 'kept');
  });

  it('macOS and Linux go through the same states as Windows, with their own store for the variable', async () => {
    await writeProduct(f.appRoot, '1.0.0', SHA_A);
    await writeVsCodeCache(f.userData, '1.0.0', SHA_A);
    const session = new Map<string, string>();
    const mac = createMacUserEnvVar({
      homeDir: path.join(f.tmp, 'mac-home'),
      dataDir: path.join(f.tmp, 'mac-data'),
      env: {},
      uid: 501,
      execFile: async (_file, [verb, name, value]) => {
        if (verb === 'setenv') session.set(name, value);
        if (verb === 'unsetenv') session.delete(name);
        return { stdout: verb === 'getenv' && session.has(name) ? `${session.get(name)}\n` : '', stderr: '' };
      },
    });
    const linux = createLinuxUserEnvVar({ homeDir: path.join(f.tmp, 'linux-home'), dataDir: path.join(f.tmp, 'linux-data'), env: {} });
    // A Windows path has backslashes, which the environment.d file cannot hold; the shim root never has them on Linux.
    const stores = [['darwin', mac], ...(path.sep === '/' ? [['linux', linux] as const] : [])] as const;
    for (const [platform, envVar] of stores) {
      delete f.processEnv[SDK_ROOT_ENV_VAR];
      const m = f.manager({ envVar });
      let s = await m.enable();
      assert.deepEqual([s.state, s.platformSupported, s.problems], ['pending-restart', true, []], platform);
      assert.equal(await envVar.get(SDK_ROOT_ENV_VAR), m.shimRoot, platform);
      // The restarted VS Code.
      f.processEnv[SDK_ROOT_ENV_VAR] = m.shimRoot;
      assert.equal((await m.status()).state, 'active', platform);
      s = await m.disable();
      assert.deepEqual([s.state, s.fastMode, s.problems], ['disabled-pending-restart', false, []], platform);
      assert.equal(await envVar.get(SDK_ROOT_ENV_VAR), undefined, platform);
    }
    delete f.processEnv[SDK_ROOT_ENV_VAR];
    const again = f.manager({ envVar: mac });
    await again.enable();
    const plist = macLaunchAgentFile(path.join(f.tmp, 'mac-home'));
    assert.equal(parseMacLaunchAgent(await fsp.readFile(plist, 'utf8')).get(SDK_ROOT_ENV_VAR), again.shimRoot, 'set again at the next login');
  });
});
