// The dynamic shim variant: picks the real SDK copy for the running VS Code installation at load time.
// Each case imports the generated module under a fresh URL (a query string), so selection re-runs.
import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  REQUIRED_SDK_EXPORTS,
  clearDisabled,
  generateShim,
  installKeyFor,
  instanceKeyFor,
  markDisabled,
  parseActivityLine,
  parseExportNames,
  readInstalls,
  readLoaded,
  readShimConfig,
  shimEntryFor,
  shimLogPath,
  writeInstanceFastMode,
  writeShimConfig,
  type InstallRecord,
} from '../../src/shim/shimFiles';

const TARGET = 'win32-x64';
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

/** A bundled-ESM-shaped fake SDK: functions, then one trailing export list (like the real sdk.mjs). */
function fakeSdk(version: string, extra = ''): string {
  const fns = REQUIRED_SDK_EXPORTS.map((n, i) => `function f${i}(p){return {fn:${JSON.stringify(n)},version:${JSON.stringify(version)},p}}`).join('\n');
  const list = REQUIRED_SDK_EXPORTS.map((n, i) => `f${i} as ${n}`).join(',');
  return `${fns}\nconst V=${JSON.stringify(version)};${extra ? `function xx(){return V}` : ''}\nexport{${list},V as SDK_VERSION${extra ? `,xx as ${extra}` : ''}};\n`;
}

async function writeSdk(root: string, version: string, opts: { sha?: string; binary?: boolean; extra?: string } = {}): Promise<string> {
  const pkg = path.join(root, 'node_modules', '@anthropic-ai', 'claude-agent-sdk');
  await fsp.mkdir(pkg, { recursive: true });
  await fsp.writeFile(path.join(pkg, 'sdk.mjs'), fakeSdk(version, opts.extra));
  if (opts.binary !== false) {
    const bin = path.join(root, 'node_modules', '@anthropic-ai', `claude-agent-sdk-${TARGET}`);
    await fsp.mkdir(bin, { recursive: true });
    await fsp.writeFile(path.join(bin, 'claude.exe'), 'x');
  }
  if (opts.sha) await fsp.writeFile(path.join(root, '.complete'), `v1:${opts.sha}\n`);
  return root;
}

interface DynamicShim {
  query(p: unknown): { fn: string; version: string; p: { options?: { settings?: unknown } } };
  tool(p: unknown): { version: string };
  SDK_VERSION: string;
  __fastOpus: { selected: { sdkVersion: string; source: string; expectedSdkVersion?: string }; installKey(p: string): string; instance?: string };
}

let counter = 0;
async function load(shimRoot: string): Promise<DynamicShim> {
  return (await import(`${pathToFileURL(shimEntryFor(shimRoot)).href}?case=${++counter}`)) as DynamicShim;
}

/** Loads the shim as the agent host of a VS Code instance does: VS Code passes it the user data dir and its main pid. */
async function loadAs(shimRoot: string, userData: string | undefined, mainPid?: number): Promise<DynamicShim> {
  const argv = process.argv;
  const pid = process.env.VSCODE_PID;
  process.argv = userData === undefined ? argv : [...argv, '--logsPath', 'x', '--user-data-dir', userData, '--telemetry-level', 'off'];
  if (mainPid === undefined) delete process.env.VSCODE_PID;
  else process.env.VSCODE_PID = String(mainPid);
  try {
    return await load(shimRoot);
  } finally {
    process.argv = argv;
    if (pid === undefined) delete process.env.VSCODE_PID;
    else process.env.VSCODE_PID = pid;
  }
}

describe('dynamic shim (per-installation SDK selection)', () => {
  let tmp = '';
  const me = installKeyFor(process.execPath);
  before(async () => {
    tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'fast-opus-dyn-'));
  });
  after(async () => {
    if (tmp) await fsp.rm(tmp, { recursive: true, force: true });
  });

  it('parses the trailing export list and mirrors installKeyFor', () => {
    assert.deepEqual(parseExportNames('function a(){}\nexport{a as query,b as startup,c};\n//# sourceMappingURL=x'), ['query', 'startup', 'c']);
    assert.equal(parseExportNames('export function query(){}'), undefined);
    assert.equal(installKeyFor('C:\\Program Files\\Microsoft VS Code\\Code.exe', 'win32'), 'c:/program files/microsoft vs code');
    assert.equal(installKeyFor('/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin).app/Contents/MacOS/Code Helper (Plugin)', 'darwin'), '/Applications/Visual Studio Code.app');
    assert.equal(installKeyFor('/usr/share/code/code', 'linux'), '/usr/share/code');
  });

  it('loads the copy registered for this installation, not the generating installation default', async () => {
    const shimRoot = path.join(tmp, 'case1', 'shim');
    const v1 = await writeSdk(path.join(tmp, 'case1', 'store', '1.0.0', TARGET), '1.0.0');
    const v2 = await writeSdk(path.join(tmp, 'case1', 'store', '2.0.0', TARGET), '2.0.0', { extra: 'newInV2' });
    const installs: Record<string, InstallRecord> = { [me]: { sdkVersion: '2.0.0', sdkPath: v2, seenAt: new Date().toISOString() } };
    // Another installation (key 'c:/other') generates the shim with its own 1.0.0 as the default.
    const r = await generateShim({ shimRoot, sdkRoot: v1, sdkVersion: '1.0.0', extensionVersion: '9', fastMode: true, target: TARGET, installKey: 'c:/other', installs });
    assert.equal(r.mode, 'dynamic');
    assert.deepEqual(Object.keys(await readInstalls(shimRoot)).sort(), ['c:/other', me].sort());
    const shim = await load(shimRoot);
    assert.equal(shim.__fastOpus.installKey(process.execPath), me, 'generated installKey matches installKeyFor');
    assert.deepEqual(shim.__fastOpus.selected, { root: v2, sdkVersion: '2.0.0', source: 'install', expectedSdkVersion: undefined });
    assert.equal(shim.SDK_VERSION, '2.0.0');
    assert.equal(typeof (shim as unknown as Record<string, unknown>).newInV2, 'function', 'exports of every registered copy are re-exported');
    const out = shim.query({ prompt: 'x', options: { settings: {} } });
    assert.equal(out.version, '2.0.0');
    assert.deepEqual(out.p.options?.settings, { fastMode: true });
  });

  it('falls back to VS Code\'s own verified cache when the store copy is gone', async () => {
    const base = path.join(tmp, 'case2');
    const store = path.join(base, 'store', '1.0.0', TARGET);
    await writeSdk(store, '1.0.0');
    const cacheRoot = path.join(base, 'userdata', 'agent-host', 'sdk-cache', 'claude');
    await writeSdk(path.join(cacheRoot, '1.0.0', TARGET), '1.0.0-cache', { sha: SHA_A });
    const shimRoot = path.join(base, 'shim');
    await generateShim({ shimRoot, sdkRoot: store, sdkVersion: '1.0.0', extensionVersion: '9', fastMode: true, target: TARGET, installKey: me, install: { sha256: SHA_A, vscodeCacheRoot: cacheRoot } });
    await fsp.rm(store, { recursive: true, force: true });
    const shim = await load(shimRoot);
    assert.equal(shim.__fastOpus.selected.source, 'vscode-cache');
    assert.equal(shim.SDK_VERSION, '1.0.0-cache');
  });

  it('a cache copy with the wrong marker or without the binary is not used', async () => {
    const base = path.join(tmp, 'case3');
    const store = path.join(base, 'store', '1.0.0', TARGET);
    await writeSdk(store, '1.0.0');
    const cacheRoot = path.join(base, 'cache');
    await writeSdk(path.join(cacheRoot, '1.0.0', TARGET), 'bad', { sha: SHA_B });
    const other = await writeSdk(path.join(base, 'store', '0.9.0', TARGET), '0.9.0', { binary: false });
    const shimRoot = path.join(base, 'shim');
    await generateShim({
      shimRoot, sdkRoot: store, sdkVersion: '1.0.0', extensionVersion: '9', fastMode: true, target: TARGET, installKey: me,
      install: { sha256: SHA_A, vscodeCacheRoot: cacheRoot },
      installs: { 'c:/other': { sdkVersion: '0.9.0', sdkPath: other, seenAt: new Date().toISOString() } },
    });
    await fsp.rm(store, { recursive: true, force: true });
    const shim = await load(shimRoot).catch((e: unknown) => e);
    // Nothing verified is left: it tries the registered path anyway, and that import fails as before.
    assert.ok(shim instanceof Error, 'import of the missing copy fails');
  });

  it('when VS Code expects a newer SDK than registered, a verified store copy of that version is preferred', async () => {
    const base = path.join(tmp, 'case4');
    const storeRoot = path.join(base, 'store');
    const v1 = await writeSdk(path.join(storeRoot, '1.0.0', TARGET), '1.0.0', { sha: SHA_A });
    await writeSdk(path.join(storeRoot, '2.0.0', TARGET), '2.0.0', { sha: SHA_B });
    const appRoot = path.join(base, 'app');
    await fsp.mkdir(appRoot, { recursive: true });
    const product = (version: string, sha: string) => JSON.stringify({ agentSdks: { claude: { version, urlTemplate: 'x', integrityByTarget: { [TARGET]: sha } } } });
    await fsp.writeFile(path.join(appRoot, 'product.json'), product('1.0.0', SHA_A));
    const shimRoot = path.join(base, 'shim');
    await generateShim({ shimRoot, sdkRoot: v1, sdkVersion: '1.0.0', extensionVersion: '9', fastMode: true, target: TARGET, storeRoot, installKey: me, install: { sha256: SHA_A, appRoot } });
    let shim = await load(shimRoot);
    assert.equal(shim.__fastOpus.selected.source, 'install');
    // VS Code updated (product.json now wants 2.0.0) before Fast Claude regenerated the shim.
    await fsp.writeFile(path.join(appRoot, 'product.json'), product('2.0.0', SHA_B));
    shim = await load(shimRoot);
    assert.deepEqual([shim.__fastOpus.selected.source, shim.SDK_VERSION], ['store', '2.0.0']);
    // Without a verified copy of 2.0.0 it keeps 1.0.0 and records the mismatch in shim.log.
    await fsp.writeFile(path.join(storeRoot, '2.0.0', TARGET, '.complete'), 'v1:junk\n');
    shim = await load(shimRoot);
    assert.deepEqual([shim.__fastOpus.selected.source, shim.SDK_VERSION, shim.__fastOpus.selected.expectedSdkVersion], ['install', '1.0.0', '2.0.0']);
    await fsp.rm(shimLogPath(shimRoot), { force: true });
    shim.query({ options: {} });
    const entry = parseActivityLine((await fsp.readFile(shimLogPath(shimRoot), 'utf8')).trim());
    assert.deepEqual([entry?.sdk, entry?.expectedSdk], ['1.0.0', '2.0.0']);
  });

  it('a version chosen on purpose is loaded while it is newer than VS Code\'s, verified by its own marker', async () => {
    const base = path.join(tmp, 'case6');
    const storeRoot = path.join(base, 'store');
    const shipped = await writeSdk(path.join(storeRoot, '1.0.0', TARGET), '1.0.0', { sha: SHA_A });
    const chosen = await writeSdk(path.join(storeRoot, '1.5.0', `${TARGET}.npm`), '1.5.0', { sha: SHA_B, extra: 'newInChosen' });
    const appRoot = path.join(base, 'app');
    await fsp.mkdir(appRoot, { recursive: true });
    const product = (version: string, sha: string) => JSON.stringify({ agentSdks: { claude: { version, urlTemplate: 'x', integrityByTarget: { [TARGET]: sha } } } });
    await fsp.writeFile(path.join(appRoot, 'product.json'), product('1.0.0', SHA_A));
    const shimRoot = path.join(base, 'shim');
    await generateShim({
      shimRoot, sdkRoot: chosen, sdkVersion: '1.5.0', extensionVersion: '9', fastMode: true, target: TARGET, storeRoot, installKey: me,
      fallbackSdkRoot: shipped,
      install: { marker: SHA_B, wanted: 'latest', sha256: SHA_A, appRoot },
    });
    let shim = await load(shimRoot);
    assert.deepEqual(shim.__fastOpus.selected, { root: chosen, sdkVersion: '1.5.0', source: 'chosen', expectedSdkVersion: undefined });
    assert.equal(typeof (shim as unknown as Record<string, unknown>).newInChosen, 'function');
    await fsp.rm(shimLogPath(shimRoot), { force: true });
    shim.query({ options: {} });
    const entry = parseActivityLine((await fsp.readFile(shimLogPath(shimRoot), 'utf8')).trim());
    assert.deepEqual([entry?.sdk, entry?.expectedSdk], ['1.5.0', undefined], 'not logged as a mismatch');

    // A chosen copy that fails its marker: VS Code's own version instead.
    await fsp.writeFile(path.join(chosen, '.complete'), 'v1:junk\n');
    shim = await load(shimRoot);
    assert.deepEqual([shim.__fastOpus.selected.source, shim.SDK_VERSION], ['store', '1.0.0']);
    assert.equal((shim as unknown as Record<string, unknown>).newInChosen, undefined, 'an export only the chosen copy has is undefined, not an error');
    await fsp.writeFile(path.join(chosen, '.complete'), `v1:${SHA_B}\n`);

    // VS Code moved past the chosen version before Fast Claude regenerated the shim: VS Code's wins.
    await writeSdk(path.join(storeRoot, '2.0.0', TARGET), '2.0.0', { sha: SHA_A });
    await fsp.writeFile(path.join(appRoot, 'product.json'), product('2.0.0', SHA_A));
    shim = await load(shimRoot);
    assert.deepEqual([shim.__fastOpus.selected.source, shim.SDK_VERSION], ['store', '2.0.0']);
    // Without a copy of VS Code's newer version the chosen one is still better than nothing.
    await fsp.rm(path.join(storeRoot, '2.0.0'), { recursive: true, force: true });
    shim = await load(shimRoot);
    assert.deepEqual([shim.__fastOpus.selected.source, shim.SDK_VERSION, shim.__fastOpus.selected.expectedSdkVersion], ['install', '1.5.0', '2.0.0']);
  });

  it('tells Fast Claude what it loaded, and applies Disable and the fast mode of its own VS Code instance at once', async () => {
    const base = path.join(tmp, 'case7');
    const v1 = await writeSdk(path.join(base, 'store', '1.0.0', TARGET), '1.0.0');
    const shimRoot = path.join(base, 'shim');
    const userData = path.join(base, 'User Data') + path.sep;
    const key = instanceKeyFor(process.execPath, userData);
    await generateShim({ shimRoot, home: base, sdkRoot: v1, sdkVersion: '1.0.0', extensionVersion: '9', fastMode: true, target: TARGET, installKey: key });
    const shim = await loadAs(shimRoot, userData, 4242);
    assert.equal(shim.__fastOpus.instance, key, 'the shim and the extension derive the same key');

    const loaded = (await readLoaded(shimRoot)).find((r) => r.pid === process.pid);
    assert.deepEqual(
      [loaded?.mainPid, loaded?.ppid, loaded?.host, loaded?.install, loaded?.instance, loaded?.sdkVersion, loaded?.root],
      [4242, process.ppid, os.hostname(), me, key, '1.0.0', v1],
    );

    const fast = (s: DynamicShim): unknown => s.query({ options: { settings: {} } }).p.options?.settings;
    assert.deepEqual(fast(shim), { fastMode: true });
    const entry = parseActivityLine((await fsp.readFile(shimLogPath(shimRoot), 'utf8')).trim().split('\n').pop() ?? '');
    assert.deepEqual([entry?.pid, entry?.fastMode], [process.pid, true], 'the shared log says which agent host it was');

    // This instance's own value wins over the shared one, in both directions, without a reload.
    await writeInstanceFastMode(shimRoot, key, false);
    assert.deepEqual(fast(shim), {});
    await writeShimConfig(shimRoot, { ...(await readShimConfig(shimRoot))!, fastMode: false });
    await writeInstanceFastMode(shimRoot, key, true);
    assert.deepEqual(fast(shim), { fastMode: true });
    // Another instance without a value of its own follows the shared one.
    const other = await loadAs(shimRoot, path.join(base, 'other'));
    assert.deepEqual(fast(other), {});
    // Disable, in whichever window of whichever instance, wins over both.
    await markDisabled(base);
    assert.deepEqual(fast(shim), {});
    await clearDisabled(base);
    assert.deepEqual(fast(shim), { fastMode: true });
  });

  it('a VS Code instance without a record gets VS Code\'s version, not the one another instance chose', async () => {
    const base = path.join(tmp, 'case8');
    const storeRoot = path.join(base, 'store');
    const shipped = await writeSdk(path.join(storeRoot, '1.0.0', TARGET), '1.0.0', { sha: SHA_A });
    const chosen = await writeSdk(path.join(storeRoot, '1.5.0', `${TARGET}.npm`), '1.5.0', { sha: SHA_B });
    const shimRoot = path.join(base, 'shim');
    const mine = path.join(base, 'ud-a');
    await generateShim({
      shimRoot, home: base, sdkRoot: chosen, sdkVersion: '1.5.0', extensionVersion: '9', fastMode: true, target: TARGET, storeRoot,
      installKey: instanceKeyFor(process.execPath, mine), fallbackSdkRoot: shipped,
      install: { marker: SHA_B, wanted: 'latest', sha256: SHA_A, shippedVersion: '1.0.0' },
    });
    let shim = await loadAs(shimRoot, mine);
    assert.deepEqual([shim.__fastOpus.selected.source, shim.SDK_VERSION], ['chosen', '1.5.0']);
    // The same installation started with another user data dir: its own settings did not ask for 1.5.0.
    shim = await loadAs(shimRoot, path.join(base, 'ud-b'));
    assert.deepEqual([shim.__fastOpus.selected.source, shim.SDK_VERSION], ['default', '1.0.0']);
    // A process that was not told its user data dir: the one record of this installation is its own.
    shim = await loadAs(shimRoot, undefined);
    assert.deepEqual([shim.__fastOpus.selected.source, shim.SDK_VERSION], ['chosen', '1.5.0']);

    // A record an older Fast Claude wrote under the installation alone still counts for all its instances.
    const legacy: Record<string, InstallRecord> = { [me]: { sdkVersion: '1.0.0', sdkPath: shipped, sha256: SHA_A, seenAt: new Date().toISOString() } };
    await generateShim({
      shimRoot, home: base, sdkRoot: chosen, sdkVersion: '1.5.0', extensionVersion: '9', fastMode: true, target: TARGET, storeRoot,
      installKey: 'c:/other|c:/data', fallbackSdkRoot: shipped, install: { marker: SHA_B, sha256: SHA_A, shippedVersion: '1.0.0' }, installs: legacy,
    });
    shim = await loadAs(shimRoot, mine);
    assert.deepEqual([shim.__fastOpus.selected.source, shim.SDK_VERSION], ['install', '1.0.0']);
    // dropKeys: this instance's record moves from the old key to the new one.
    const moved = await generateShim({
      shimRoot, home: base, sdkRoot: shipped, sdkVersion: '1.0.0', extensionVersion: '9', fastMode: true, target: TARGET, storeRoot,
      installKey: instanceKeyFor(process.execPath, mine), dropKeys: [me], install: { sha256: SHA_A }, installs: legacy,
    });
    assert.deepEqual(Object.keys(moved.installs), [instanceKeyFor(process.execPath, mine)]);
  });

  it('drops install records not seen for 60 days', async () => {
    const base = path.join(tmp, 'case5');
    const v1 = await writeSdk(path.join(base, 'store', '1.0.0', TARGET), '1.0.0');
    const shimRoot = path.join(base, 'shim');
    const old = new Date(Date.now() - 61 * 86_400_000).toISOString();
    await generateShim({ shimRoot, sdkRoot: v1, sdkVersion: '1.0.0', extensionVersion: '9', fastMode: true, target: TARGET, installKey: me, installs: { 'c:/gone': { sdkVersion: '0.1.0', sdkPath: v1, seenAt: old } } });
    assert.deepEqual(Object.keys(await readInstalls(shimRoot)), [me]);
  });
});
