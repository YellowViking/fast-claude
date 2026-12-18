// The generated shim package and its sidecar files:
//   <shimRoot>/node_modules/@anthropic-ai/claude-agent-sdk/{sdk.mjs,package.json}
//   <shimRoot>/fast-opus-shim.json   live config, read by sdk.mjs on every query()/startup()
//   <shimRoot>/installs.json         registry of VS Code installations using the shim (written under the store lock)
//   <shimRoot>/shim.log              JSON-lines activity log written by sdk.mjs
//   <shimRoot>/loaded/<pid>.json     written by sdk.mjs: the SDK copy that process (an agent host) has loaded
//   <shimRoot>/instances/<id>.json   fast mode of one VS Code instance (its own setting), read by sdk.mjs like the config
//   <home>/claude-agent-disabled.json  "Disable" was run and Enable has not been since (any window)
import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { pathExists, readFileIfExists, writeFileAtomic } from './fsUtil';
import { SDK_PACKAGE_SEGMENTS, sdkBinaryName, sdkEntryFor } from './sdkStore';

export const SHIM_CONFIG_FILE = 'fast-opus-shim.json';
export const INSTALLS_FILE = 'installs.json';
export const SHIM_LOG_FILE = 'shim.log';
export const LOADED_DIR = 'loaded';
export const INSTANCES_DIR = 'instances';
export const DISABLED_FILE = 'claude-agent-disabled.json';
/**
 * Revision of the generated sdk.mjs. A shim written from an older revision is regenerated at the next
 * start even when the same Fast Claude version wrote it. Raise it whenever the generated code changes.
 */
export const SHIM_TEMPLATE = 2;
/** shim.log is rotated to shim.log.1 when it exceeds this size. */
export const SHIM_LOG_MAX_BYTES = 256 * 1024;
/** Install records not refreshed for this long are dropped (and their SDK versions may be GCed). */
export const INSTALL_RECORD_TTL_MS = 60 * 24 * 60 * 60_000;

/** SDK members VS Code 1.150's agent host calls. A dynamic shim must re-export all of them. */
export const REQUIRED_SDK_EXPORTS = [
  'query',
  'startup',
  'tool',
  'createSdkMcpServer',
  'deleteSession',
  'forkSession',
  'getSessionMessages',
  'getSubagentMessages',
  'listSubagents',
  'listSessions',
  'getSessionInfo',
] as const;

/**
 * One VS Code instance kind that uses the shared shim: an installation (Stable, Insiders, a portable
 * copy) together with a user data dir, because the settings that choose the SDK version belong to
 * the user data dir. Keyed by instanceKeyFor(); records written before that are keyed by installKeyFor().
 */
export interface InstallRecord {
  /** SDK version the shim loads for this installation: the one its product.json expects, or a newer one chosen on purpose. */
  sdkVersion: string;
  /** Store copy of that version (contains node_modules/@anthropic-ai/...). */
  sdkPath: string;
  /**
   * `.complete` key of the copy at sdkPath when it is a version chosen on purpose
   * (fastOpus.claudeAgent.sdkVersion, assembled from npm). Absent for VS Code's own version.
   */
  marker?: string;
  /** The fastOpus.claudeAgent.sdkVersion value this record was made for ("latest" or a version). Absent: VS Code's version. */
  wanted?: string;
  /** Why the wanted version is not the one in use. */
  note?: string;
  /** ISO time the wanted version was last looked up on npm. */
  checkedAt?: string;
  /** product.json integrity for the target, to verify VS Code's own version (store copy or VS Code's cache) as a fallback. */
  sha256?: string;
  /** The version this installation's product.json named when the record was written (differs from sdkVersion for a chosen one). */
  shippedVersion?: string;
  /** <userData>/agent-host/sdk-cache/claude of this installation (read-only fallback). */
  vscodeCacheRoot?: string;
  /** vscode.env.appRoot, to read the expected SDK version at load time. */
  appRoot?: string;
  /** ISO time this installation's Fast Claude last checked the shim. */
  seenAt: string;
}

export interface ShimConfig {
  schema: 1;
  fastMode: boolean;
  /** Version of the real SDK the generating installation uses (the default for unknown installations). */
  sdkVersion: string;
  /** Root of that SDK (the directory that contains node_modules/@anthropic-ai/...). */
  sdkPath: string;
  generatedBy: string;
}

export interface ShimActivity {
  at: string;
  fn: string;
  model?: string;
  fastMode: boolean;
  /** The process (an agent host) that made the call. */
  pid?: number;
  /** Why fast mode was not applied although it is on (e.g. 'copilot-routed'). */
  skipped?: string;
  /** SDK version the agent host loaded through the shim. */
  sdk?: string;
  /** The SDK version VS Code expected, when it differed from the loaded one (not for a version chosen on purpose). */
  expectedSdk?: string;
}

export function shimRootFor(home: string): string {
  return path.join(home, 'claude-sdk-shim');
}

export function shimPackageDir(shimRoot: string): string {
  return path.join(shimRoot, ...SDK_PACKAGE_SEGMENTS);
}

export function shimEntryFor(shimRoot: string): string {
  return path.join(shimPackageDir(shimRoot), 'sdk.mjs');
}

export function shimConfigPath(shimRoot: string): string {
  return path.join(shimRoot, SHIM_CONFIG_FILE);
}

export function shimLogPath(shimRoot: string): string {
  return path.join(shimRoot, SHIM_LOG_FILE);
}

export function installsPath(shimRoot: string): string {
  return path.join(shimRoot, INSTALLS_FILE);
}

export function loadedDirFor(shimRoot: string): string {
  return path.join(shimRoot, LOADED_DIR);
}

/** What a process that imported the shim (an agent host) reported about itself. */
export interface LoadedRecord {
  pid: number;
  /** Parent of that process: the main process of its VS Code instance, which is also the parent of that instance's extension hosts. */
  ppid?: number;
  /** VSCODE_PID of that process: the main process of its VS Code instance, as VS Code itself records it. */
  mainPid?: number;
  /** os.hostname() of that process (the directory may be shared between machines). */
  host?: string;
  /** installKeyFor(process.execPath) of that process. */
  install: string;
  /** instanceKeyFor() as that process computed it. */
  instance?: string;
  sdkVersion: string;
  root?: string;
  at: string;
  file: string;
}

/** The main process of the VS Code instance a process belongs to: VS Code puts its pid into VSCODE_PID of every child. */
export function mainPidFromEnv(env: NodeJS.ProcessEnv): number | undefined {
  const pid = Number(env.VSCODE_PID);
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

/**
 * The records in <shimRoot>/loaded. Every VS Code instance has its own agent host, which keeps the
 * SDK copy it imported (and spawns its claude binary) until VS Code quits, whatever any window does
 * to the shim meanwhile.
 */
export async function readLoaded(shimRoot: string): Promise<LoadedRecord[]> {
  const dir = loadedDirFor(shimRoot);
  const names = await fsp.readdir(dir).catch(() => [] as string[]);
  const out: LoadedRecord[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    try {
      const r = JSON.parse(await fsp.readFile(file, 'utf8')) as Partial<LoadedRecord> | null;
      if (!r || typeof r.pid !== 'number' || !Number.isInteger(r.pid) || r.pid <= 0 || typeof r.sdkVersion !== 'string' || typeof r.at !== 'string') continue;
      out.push({
        pid: r.pid,
        install: typeof r.install === 'string' ? r.install : '',
        sdkVersion: r.sdkVersion,
        at: r.at,
        file,
        ...(typeof r.ppid === 'number' ? { ppid: r.ppid } : {}),
        ...(typeof r.mainPid === 'number' ? { mainPid: r.mainPid } : {}),
        ...(typeof r.host === 'string' ? { host: r.host } : {}),
        ...(typeof r.instance === 'string' ? { instance: r.instance } : {}),
        ...(typeof r.root === 'string' ? { root: r.root } : {}),
      });
    } catch {
      // half-written or gone
    }
  }
  return out;
}

export function disabledMarkerPath(home: string): string {
  return path.join(home, DISABLED_FILE);
}

/**
 * Records that fast mode for the Claude agent was disabled, for every window and VS Code instance.
 * Each of them has its own manager, and only this file tells the others: while it exists nothing
 * writes "fastMode": true, and only Enable removes it.
 *
 * Writers of the config follow one order so that no lock is needed: Disable writes this marker
 * first and the config second; whoever writes "fastMode": true looks for the marker again after
 * writing and takes it back. Whichever way the two interleave, fast mode ends up off.
 */
export async function markDisabled(home: string, at: number = Date.now()): Promise<void> {
  await writeFileAtomic(disabledMarkerPath(home), `${JSON.stringify({ at: new Date(at).toISOString() })}\n`);
}

export function isDisabled(home: string): Promise<boolean> {
  return pathExists(disabledMarkerPath(home));
}

export async function clearDisabled(home: string): Promise<void> {
  await fsp.rm(disabledMarkerPath(home), { force: true });
}

/**
 * Identifies the VS Code installation of a process: the directory of its executable (Code.exe), or on
 * macOS the .app bundle (extension host and agent host run different helper apps inside it).
 * The generated sdk.mjs contains the same function; keep them identical.
 */
export function installKeyFor(execPath: string, platform: NodeJS.Platform = process.platform): string {
  if (!execPath) return '';
  const p = execPath.replace(/\\/g, '/');
  if (platform === 'darwin') {
    const m = /^(.*?\.app)(?:\/|$)/.exec(p);
    if (m) return m[1];
  }
  const dir = p.slice(0, p.lastIndexOf('/'));
  return platform === 'win32' ? dir.toLowerCase() : dir;
}

/** A user data dir as it appears in an instance key. The generated sdk.mjs contains the same function. */
export function userDataKeyFor(userDataPath: string, platform: NodeJS.Platform = process.platform): string {
  if (!userDataPath) return '';
  let p = userDataPath.replace(/\\/g, '/');
  while (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  return platform === 'win32' ? p.toLowerCase() : p;
}

/**
 * Identifies what shares one set of Fast Claude settings and one agent host configuration: a VS Code
 * installation together with a user data dir (`code --user-data-dir`, a portable copy). All windows
 * of such an instance have the same key; the agent host computes it from its command line.
 */
export function instanceKeyFor(execPath: string, userDataPath: string, platform: NodeJS.Platform = process.platform): string {
  return `${installKeyFor(execPath, platform)}|${userDataKeyFor(userDataPath, platform)}`;
}

/** <shimRoot>/instances/<id>.json of an instance. The generated sdk.mjs derives the same name. */
export function instanceFilePath(shimRoot: string, instanceKey: string): string {
  return path.join(shimRoot, INSTANCES_DIR, `${createHash('sha256').update(instanceKey).digest('hex').slice(0, 16)}.json`);
}

/**
 * Fast mode as one VS Code instance set it. Each instance writes only its own file, so instances
 * with different settings (separate user data dirs) do not overwrite each other; the shim prefers
 * it over "fastMode" in fast-opus-shim.json, which stays the value for instances without a file.
 */
export async function readInstanceFastMode(shimRoot: string, instanceKey: string): Promise<boolean | undefined> {
  try {
    const raw = await readFileIfExists(instanceFilePath(shimRoot, instanceKey));
    const c = raw === undefined ? undefined : (JSON.parse(raw) as { fastMode?: unknown } | null);
    return typeof c?.fastMode === 'boolean' ? c.fastMode : undefined;
  } catch {
    return undefined;
  }
}

export async function writeInstanceFastMode(shimRoot: string, instanceKey: string, fastMode: boolean): Promise<void> {
  await writeFileAtomic(instanceFilePath(shimRoot, instanceKey), `${JSON.stringify({ schema: 1, instance: instanceKey, fastMode })}\n`);
}

/** Removes every instance's own value, so that all of them follow fast-opus-shim.json again (uninstall). */
export async function clearInstanceFastModes(shimRoot: string): Promise<void> {
  await fsp.rm(path.join(shimRoot, INSTANCES_DIR), { recursive: true, force: true });
}

/** Removes the values of instances that are not in `keep` (instance keys): their install record has expired. */
export async function pruneInstanceFastModes(shimRoot: string, keep: ReadonlySet<string>): Promise<void> {
  const dir = path.join(shimRoot, INSTANCES_DIR);
  for (const name of await fsp.readdir(dir).catch(() => [] as string[])) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    try {
      const c = JSON.parse(await fsp.readFile(file, 'utf8')) as { instance?: unknown } | null;
      if (typeof c?.instance === 'string' && keep.has(c.instance)) continue;
    } catch {
      // unreadable: of no use to anyone
    }
    await fsp.rm(file, { force: true }).catch(() => undefined);
  }
}

function parseInstalls(value: unknown): Record<string, InstallRecord> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Record<string, InstallRecord> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    const r = raw as Partial<InstallRecord> | null;
    if (!r || typeof r !== 'object' || Array.isArray(r) || typeof r.sdkVersion !== 'string' || typeof r.sdkPath !== 'string' || typeof r.seenAt !== 'string') continue;
    // Fields this version does not know are kept: another installation may run a newer Fast Claude,
    // and rewriting the registry must not strip what it recorded.
    const record: Record<string, unknown> = { ...r };
    for (const field of OPTIONAL_RECORD_STRINGS) if (typeof record[field] !== 'string') delete record[field];
    out[key] = record as unknown as InstallRecord;
  }
  return out;
}

const OPTIONAL_RECORD_STRINGS = ['marker', 'wanted', 'note', 'checkedAt', 'sha256', 'shippedVersion', 'vscodeCacheRoot', 'appRoot'] as const;

/** The install registry, keyed by installKeyFor(process.execPath). Empty when missing (older shims) or unreadable. */
export async function readInstalls(shimRoot: string): Promise<Record<string, InstallRecord>> {
  try {
    const raw = await readFileIfExists(installsPath(shimRoot));
    const parsed = raw === undefined ? undefined : (JSON.parse(raw) as { schema?: unknown; installs?: unknown } | null);
    return (parsed?.schema === 1 ? parseInstalls(parsed.installs) : undefined) ?? {};
  } catch {
    return {};
  }
}

export async function writeInstalls(shimRoot: string, installs: Record<string, InstallRecord>): Promise<void> {
  await writeFileAtomic(installsPath(shimRoot), `${JSON.stringify({ schema: 1, installs }, null, 2)}\n`);
}

/** Returns the parsed config, or undefined when it is missing or not a valid schema-1 config. */
export async function readShimConfig(shimRoot: string): Promise<ShimConfig | undefined> {
  let raw: string | undefined;
  try {
    raw = await readFileIfExists(shimConfigPath(shimRoot));
  } catch {
    return undefined;
  }
  if (raw === undefined) return undefined;
  try {
    const c = JSON.parse(raw) as Partial<ShimConfig> | null;
    if (!c || c.schema !== 1 || typeof c.fastMode !== 'boolean') return undefined;
    return {
      schema: 1,
      fastMode: c.fastMode,
      sdkVersion: typeof c.sdkVersion === 'string' ? c.sdkVersion : '',
      sdkPath: typeof c.sdkPath === 'string' ? c.sdkPath : '',
      generatedBy: typeof c.generatedBy === 'string' ? c.generatedBy : '',
    };
  } catch {
    return undefined;
  }
}

export async function writeShimConfig(shimRoot: string, config: ShimConfig): Promise<void> {
  await writeFileAtomic(shimConfigPath(shimRoot), `${JSON.stringify(config, null, 2)}\n`);
}

const TEMPLATE_LINE = '// fast-opus-shim-template: ';

/**
 * SHIM_TEMPLATE of the sdk.mjs on disk, read from the file itself (so it is right whichever Fast
 * Claude build wrote it last). 1 for a shim from before revisions were recorded; undefined when
 * there is no shim.
 */
export async function readShimTemplate(shimRoot: string): Promise<number | undefined> {
  let fh: fsp.FileHandle | undefined;
  try {
    fh = await fsp.open(shimEntryFor(shimRoot), 'r');
    const buf = Buffer.alloc(512);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const line = buf.toString('utf8', 0, bytesRead).split('\n').find((l) => l.startsWith(TEMPLATE_LINE));
    const n = line === undefined ? 1 : Number(line.slice(TEMPLATE_LINE.length).trim());
    return Number.isInteger(n) && n > 0 ? n : 1;
  } catch {
    return undefined;
  } finally {
    await fh?.close();
  }
}

/**
 * Parses the most recent valid entry from the tail of shim.log. The log is shared by every VS Code
 * instance: with `pid` (an agent host), that process's most recent entry; without one, or without
 * an entry of that process, the most recent entry that names no process.
 */
export async function readLastShimActivity(shimRoot: string, pid?: number): Promise<ShimActivity | undefined> {
  let fh: fsp.FileHandle | undefined;
  try {
    fh = await fsp.open(shimLogPath(shimRoot), 'r');
    const size = (await fh.stat()).size;
    const len = Math.min(size, 16 * 1024);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n').reverse();
    let unnamed: ShimActivity | undefined;
    for (const line of lines) {
      const a = parseActivityLine(line);
      if (!a) continue;
      if (pid !== undefined && a.pid === pid) return a;
      // Entries that name another process belong to another VS Code instance's agent host.
      if (a.pid === undefined) unnamed ??= a;
    }
    // Nothing from that process in the tail: entries of shims loaded before pids were logged carry none.
    return unnamed;
  } catch {
    return undefined;
  } finally {
    await fh?.close();
  }
}

export function parseActivityLine(line: string): ShimActivity | undefined {
  const t = line.trim();
  if (!t.startsWith('{')) return undefined;
  try {
    const o = JSON.parse(t) as Record<string, unknown>;
    if (typeof o.at !== 'string' || typeof o.fn !== 'string' || typeof o.fastMode !== 'boolean') return undefined;
    return {
      at: o.at,
      fn: o.fn,
      fastMode: o.fastMode,
      ...(typeof o.pid === 'number' ? { pid: o.pid } : {}),
      ...(typeof o.model === 'string' ? { model: o.model } : {}),
      ...(typeof o.skipped === 'string' ? { skipped: o.skipped } : {}),
      ...(typeof o.sdk === 'string' ? { sdk: o.sdk } : {}),
      ...(typeof o.expectedSdk === 'string' ? { expectedSdk: o.expectedSdk } : {}),
    };
  } catch {
    return undefined;
  }
}

/** True when the real module has a default export (checked textually; the SDK is a bundled ESM file). */
export function hasDefaultExport(moduleSource: string): boolean {
  return /\bexport\s+default\b/.test(moduleSource) || /\bas\s+default\s*[,}]/.test(moduleSource);
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

/**
 * Export names of a bundled ESM file that ends in one `export{a as b,...};` statement (the real SDK's
 * shape). Undefined when the tail does not look like that, so the caller can fall back to `export *`.
 */
export function parseExportNames(moduleSource: string): string[] | undefined {
  const tail = moduleSource.slice(-256 * 1024);
  const m = /export\s*\{([^{}]*)\}\s*;?\s*(?:\/\/[^\n]*\s*)*$/.exec(tail);
  if (!m) return undefined;
  const names: string[] = [];
  for (const spec of m[1].split(',')) {
    const part = spec.trim();
    if (!part) continue;
    const as = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(part);
    const name = as ? as[2] : part;
    if (!IDENTIFIER.test(name)) return undefined;
    names.push(name);
  }
  return names.length > 0 ? names : undefined;
}

/** Names the generated module defines itself (never re-exported by destructuring). */
const LOCAL_EXPORTS = new Set(['query', 'startup', 'prewarm', 'default', '__fastOpus']);

export interface GenerateShimOptions {
  shimRoot: string;
  /** Root of the real SDK (contains node_modules/@anthropic-ai/claude-agent-sdk). */
  sdkRoot: string;
  sdkVersion: string;
  extensionVersion: string;
  fastMode: boolean;
  /** SDK target (win32-x64, ...); lets the shim check the native binary of a candidate copy. */
  target?: string;
  /** <home>/sdk-store/claude, for a store copy of the version VS Code expects at load time. */
  storeRoot?: string;
  /** Fast Claude's data directory, for the "disabled" marker the shim looks at (default: the parent of shimRoot). */
  home?: string;
  /** Key of this instance's record: instanceKeyFor() (default: installKeyFor(process.execPath)), and what the shim needs to know about it. */
  installKey?: string;
  install?: Pick<InstallRecord, 'marker' | 'wanted' | 'note' | 'checkedAt' | 'sha256' | 'shippedVersion' | 'vscodeCacheRoot' | 'appRoot'>;
  /** Store copy of VS Code's own version when sdkRoot is another one: the shim may fall back to it, so its exports count too. */
  fallbackSdkRoot?: string;
  /** The registry so far (default: installs.json); this installation's entry is replaced and stale ones are dropped. */
  installs?: Record<string, InstallRecord>;
  /** Records to take out: the one an older Fast Claude kept for this instance under its installation key. */
  dropKeys?: readonly string[];
  now?: () => number;
}

export interface GenerateShimResult {
  /** 'dynamic': picks the SDK copy per installation at load time. 'static': one fixed `export *`. */
  mode: 'dynamic' | 'static';
  installs: Record<string, InstallRecord>;
}

/**
 * Writes sdk.mjs, package.json, installs.json and fast-opus-shim.json atomically. Callers that share
 * the shim root across processes hold the store lock, since installs.json is read-modify-write.
 */
export async function generateShim(o: GenerateShimOptions): Promise<GenerateShimResult> {
  const now = o.now ?? Date.now;
  const realEntry = sdkEntryFor(o.sdkRoot);
  const realSource = await fsp.readFile(realEntry, 'utf8');
  const installKey = o.installKey ?? installKeyFor(process.execPath);
  const installs: Record<string, InstallRecord> = {};
  for (const [key, record] of Object.entries(o.installs ?? (await readInstalls(o.shimRoot)))) {
    if (key !== installKey && !o.dropKeys?.includes(key) && now() - Date.parse(record.seenAt) <= INSTALL_RECORD_TTL_MS) installs[key] = record;
  }
  installs[installKey] = { sdkVersion: o.sdkVersion, sdkPath: o.sdkRoot, ...o.install, seenAt: new Date(now()).toISOString() };

  // The union of every registered copy's exports, so whichever copy is picked at load time is covered.
  const own = parseExportNames(realSource);
  let exportNames: string[] | undefined;
  if (own && REQUIRED_SDK_EXPORTS.every((n) => own.includes(n))) {
    const all = new Set(own);
    const otherRoots = new Set(Object.values(installs).map((record) => record.sdkPath));
    if (o.fallbackSdkRoot) otherRoots.add(o.fallbackSdkRoot);
    otherRoots.delete(o.sdkRoot);
    for (const root of otherRoots) {
      const other = await fsp.readFile(sdkEntryFor(root), 'utf8').then(parseExportNames, () => undefined);
      for (const n of other ?? []) all.add(n);
    }
    exportNames = [...all].filter((n) => !LOCAL_EXPORTS.has(n)).sort();
  }
  const generatedBy = `fast-opus@${o.extensionVersion}`;
  const common = {
    configPath: shimConfigPath(o.shimRoot),
    logPath: shimLogPath(o.shimRoot),
    loadedDir: loadedDirFor(o.shimRoot),
    instancesDir: path.join(o.shimRoot, INSTANCES_DIR),
    disabledPath: disabledMarkerPath(o.home ?? path.dirname(o.shimRoot)),
    generatedBy,
    reexportDefault: hasDefaultExport(realSource),
  };
  const source = exportNames
    ? renderDynamicShimModule({
        ...common,
        exportNames,
        target: o.target ?? null,
        storeRoot: o.storeRoot ?? null,
        defaultInstall: installKey,
        installs,
      })
    : renderShimModule({ ...common, realSdkUrl: pathToFileURL(realEntry).href, sdkRoot: o.sdkRoot, sdkVersion: o.sdkVersion });
  const pkg = {
    name: '@anthropic-ai/claude-agent-sdk',
    version: `${o.sdkVersion}+fast-opus`,
    type: 'module',
    main: 'sdk.mjs',
    exports: { '.': './sdk.mjs' },
  };
  const dir = shimPackageDir(o.shimRoot);
  await writeFileAtomic(path.join(dir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
  await writeFileAtomic(path.join(dir, 'sdk.mjs'), source);
  await writeInstalls(o.shimRoot, installs);
  await writeShimConfig(o.shimRoot, {
    schema: 1,
    fastMode: o.fastMode,
    sdkVersion: o.sdkVersion,
    sdkPath: o.sdkRoot,
    generatedBy,
  });
  return { mode: exportNames ? 'dynamic' : 'static', installs };
}

interface RenderCommon {
  configPath: string;
  logPath: string;
  loadedDir: string;
  instancesDir: string;
  disabledPath: string;
  generatedBy: string;
  reexportDefault: boolean;
}

export interface RenderShimOptions extends RenderCommon {
  realSdkUrl: string;
  sdkRoot: string;
  sdkVersion: string;
}

export interface RenderDynamicShimOptions extends RenderCommon {
  exportNames: readonly string[];
  target: string | null;
  storeRoot: string | null;
  defaultInstall: string;
  installs: Record<string, InstallRecord>;
}

// Shared runtime of both shim variants. String.raw keeps the regexes readable; it must not contain
// backticks or "${". Every config, settings and logging problem degrades to passing the caller's
// options through unchanged: the shim must never make a call fail.
const SHIM_RUNTIME = String.raw`
function readConfig() {
  try {
    const c = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
    return c && typeof c === 'object' && c.schema === 1 ? c : undefined;
  } catch {
    return undefined;
  }
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// options.settings may be an object, a JSON string or a path to a JSON file (like --settings).
function settingsAsObject(settings, cwd) {
  if (settings === undefined || settings === null) return {};
  if (isPlainObject(settings)) return settings;
  if (typeof settings !== 'string') return undefined;
  try {
    const text = settings.trim();
    if (text.startsWith('{')) {
      const parsed = JSON.parse(text);
      return isPlainObject(parsed) ? parsed : undefined;
    }
    const file = isAbsolute(settings) ? settings : resolve(typeof cwd === 'string' ? cwd : process.cwd(), settings);
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return isPlainObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

// VS Code's agent host routes a session through GitHub Copilot ("proxy" transport) by putting its
// proxy's ANTHROPIC_BASE_URL and ANTHROPIC_AUTH_TOKEN into the flag settings; native sessions (your
// own Anthropic account) have neither. Fast mode is only for native sessions.
function isCopilotRouted(settings) {
  const env = isPlainObject(settings.env) ? settings.env : undefined;
  return env !== undefined && (Boolean(env.ANTHROPIC_AUTH_TOKEN) || Boolean(env.ANTHROPIC_BASE_URL));
}

function logActivity(fn, model, fastMode, skipped) {
  try {
    try {
      if (statSync(LOG_PATH).size > LOG_MAX_BYTES) renameSync(LOG_PATH, LOG_PATH + '.1');
    } catch {}
    const entry = { at: new Date().toISOString(), fn, fastMode, pid: process.pid };
    if (typeof model === 'string') entry.model = model.replace(/[^\w.\-@:=/\[\]]/g, '').slice(0, 120);
    if (skipped) entry.skipped = skipped;
    if (SELECTED && typeof SELECTED.sdkVersion === 'string') entry.sdk = SELECTED.sdkVersion;
    if (SELECTED && typeof SELECTED.expectedSdkVersion === 'string' && SELECTED.expectedSdkVersion !== SELECTED.sdkVersion) {
      entry.expectedSdk = SELECTED.expectedSdkVersion;
    }
    appendFileSync(LOG_PATH, JSON.stringify(entry) + '\n');
  } catch {}
}

// Fast mode for this process. "Disable" in any VS Code window wins. Then the value this VS Code
// instance wrote for itself (its own setting): instances with separate user data dirs (Stable and
// Insiders, or code --user-data-dir) have separate settings. Else the shared config.
function fastModeOn(config) {
  try {
    if (existsSync(DISABLED_PATH)) return false;
  } catch {}
  if (INSTANCE_FILE !== undefined) {
    try {
      const own = JSON.parse(readFileSync(INSTANCE_FILE, 'utf8'));
      if (own && typeof own.fastMode === 'boolean') return own.fastMode;
    } catch {}
  }
  return config.fastMode === true;
}

// Returns the options to use: the caller's object when nothing changes, else a shallow copy.
function withFastMode(fn, options) {
  let result = options;
  let applied = false;
  let skipped;
  try {
    const config = readConfig();
    if (config && fastModeOn(config) && (options === undefined || isPlainObject(options))) {
      const base = options ?? {};
      const settings = settingsAsObject(base.settings, base.cwd);
      if (settings && isCopilotRouted(settings)) {
        skipped = 'copilot-routed';
      } else if (settings) {
        result = { ...base, settings: { ...settings, fastMode: true } };
        applied = true;
      }
    }
  } catch {
    result = options;
    applied = false;
  }
  logActivity(fn, isPlainObject(options) ? options.model : undefined, applied, skipped);
  return result;
}

function wrapParams(fn, params) {
  if (params !== undefined && !isPlainObject(params)) return params;
  const options = params?.options;
  const next = withFastMode(fn, options);
  if (next === options) return params;
  return { ...(params ?? {}), options: next };
}

function installKey(execPath) {
  if (typeof execPath !== 'string' || execPath === '') return '';
  const p = execPath.replace(/\\/g, '/');
  if (process.platform === 'darwin') {
    const m = /^(.*?\.app)(?:\/|$)/.exec(p);
    if (m) return m[1];
  }
  const dir = p.slice(0, p.lastIndexOf('/'));
  return process.platform === 'win32' ? dir.toLowerCase() : dir;
}

// VS Code starts the agent host with "--user-data-dir <dir>" of its instance.
function userDataDir() {
  const argv = Array.isArray(process.argv) ? process.argv : [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (typeof a !== 'string') continue;
    if (a === '--user-data-dir' && typeof argv[i + 1] === 'string' && argv[i + 1] !== '') return argv[i + 1];
    if (a.startsWith('--user-data-dir=') && a.length > 16) return a.slice(16);
  }
  return undefined;
}

function userDataKey(dir) {
  let p = dir.replace(/\\/g, '/');
  while (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

// Same as instanceKeyFor in shimFiles.ts. Undefined when VS Code did not pass the user data dir.
function instanceKey() {
  const dir = userDataDir();
  return dir === undefined ? undefined : installKey(process.execPath) + '|' + userDataKey(dir);
}

let INSTANCE_KEY;
let INSTANCE_FILE;
try {
  INSTANCE_KEY = instanceKey();
  if (INSTANCE_KEY !== undefined) INSTANCE_FILE = join(INSTANCES_DIR, createHash('sha256').update(INSTANCE_KEY).digest('hex').slice(0, 16) + '.json');
} catch {}

export function query(params) {
  return real.query(wrapParams('query', params));
}

export function startup(params) {
  return real.startup(wrapParams('startup', params));
}

export const prewarm = typeof real.prewarm === 'function'
  ? function prewarm(params) { return real.prewarm(wrapParams('prewarm', params)); }
  : real.prewarm;

export const __fastOpus = Object.freeze({ selected: SELECTED, installKey, instance: INSTANCE_KEY });

// Tells Fast Claude which SDK copy this process has loaded: the process keeps using it (and its
// claude binary) until it exits, so the store cleanup of any VS Code window must leave it alone.
function recordLoaded() {
  try {
    mkdirSync(LOADED_DIR, { recursive: true });
    const file = join(LOADED_DIR, process.pid + '.json');
    const main = Number(process.env.VSCODE_PID);
    const entry = {
      pid: process.pid,
      ppid: process.ppid,
      mainPid: Number.isInteger(main) && main > 0 ? main : undefined,
      host: hostname(),
      install: installKey(process.execPath),
      instance: INSTANCE_KEY,
      sdkVersion: SELECTED.sdkVersion,
      root: SELECTED.root,
      at: new Date().toISOString(),
    };
    writeFileSync(file, JSON.stringify(entry) + '\n');
    // One exit listener per process, however often the module is loaded.
    const key = Symbol.for('fast-opus.shim.loaded');
    let files = globalThis[key];
    if (!(files instanceof Set)) {
      files = globalThis[key] = new Set();
      process.once('exit', () => {
        for (const f of files) {
          try {
            unlinkSync(f);
          } catch {}
        }
      });
    }
    files.add(file);
  } catch {}
}
recordLoaded();
`;

// Load-time choice of the real SDK copy (dynamic variant only).
const SHIM_SELECT = String.raw`
function sdkEntry(root) {
  return join(root, 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'sdk.mjs');
}

function isFile(p) {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function hasFiles(root) {
  if (!isFile(sdkEntry(root))) return false;
  return TARGET === null || isFile(join(root, 'node_modules', '@anthropic-ai', 'claude-agent-sdk-' + TARGET, BINARY));
}

function markerOk(root, sha) {
  try {
    return readFileSync(join(root, '.complete'), 'utf8') === 'v1:' + sha + '\n';
  } catch {
    return false;
  }
}

// The SDK version the running VS Code expects (its product.json), when it can be found.
function expectedSdk(install) {
  if (TARGET === null) return undefined;
  const appRoots = [];
  if (typeof process.resourcesPath === 'string') appRoots.push(join(process.resourcesPath, 'app'));
  if (install && typeof install.appRoot === 'string') appRoots.push(install.appRoot);
  for (const appRoot of appRoots) {
    try {
      const c = JSON.parse(readFileSync(join(appRoot, 'product.json'), 'utf8')).agentSdks.claude;
      const sha = c.integrityByTarget[TARGET];
      if (typeof c.version === 'string' && typeof sha === 'string' && /^[a-f0-9]{64}$/.test(sha)) return { version: c.version, sha };
    } catch {}
  }
  return undefined;
}

// Negative when a is older than b. Same as compareVersions in npmRegistry.ts.
function compareVersions(a, b) {
  const x = a.split('.');
  const y = b.split('.');
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const m = parseInt(x[i] ?? '0', 10) || 0;
    const n = parseInt(y[i] ?? '0', 10) || 0;
    if (m !== n) return m < n ? -1 : 1;
  }
  return 0;
}

// Order: a version this installation chose on purpose (it carries its own marker), while it is newer
// than the one VS Code expects. Otherwise this installation's expected version when it differs from
// the registered one, because VS Code moved on before Fast Claude regenerated the shim (a verified
// store copy, then VS Code's own cache), this installation's copy, VS Code's cache of that version,
// then any other registered copy. Copies with a sha must carry the matching marker.
// A VS Code instance that is not registered (no Fast Claude runs in it) falls back to a record of
// the same installation, else to the default record; a version another instance chose on purpose is
// not for it, so VS Code's own version comes first.
function hasRecord(key) {
  return typeof key === 'string' && Object.prototype.hasOwnProperty.call(INSTALLS, key);
}

// The record for this process and whether it was made for it. Records are keyed by installation and
// user data dir; ones written by an older Fast Claude by the installation alone.
function findRecord() {
  const install = installKey(process.execPath);
  const instance = instanceKey();
  if (hasRecord(instance)) return { record: INSTALLS[instance], own: true };
  if (hasRecord(install)) return { record: INSTALLS[install], own: true };
  const same = Object.keys(INSTALLS).filter((k) => k.startsWith(install + '|'));
  if (same.length > 0) {
    // Without a user data dir on the command line the one record of this installation must be ours.
    const key = same.includes(DEFAULT_INSTALL) ? DEFAULT_INSTALL : same[0];
    return { record: INSTALLS[key], own: instance === undefined && same.length === 1 };
  }
  return { record: INSTALLS[DEFAULT_INSTALL], own: false };
}

function selectSdk() {
  const found = findRecord();
  const own = found.own;
  const install = found.record;
  const expected = expectedSdk(install);
  const candidates = [];
  const chosen = typeof install.marker === 'string';
  if (own && chosen && (!expected || compareVersions(install.sdkVersion, expected.version) > 0)) {
    candidates.push({ root: install.sdkPath, sha: install.marker, version: install.sdkVersion, source: 'chosen' });
  }
  if (expected && (chosen || expected.version !== install.sdkVersion)) {
    if (STORE_ROOT !== null) candidates.push({ root: join(STORE_ROOT, expected.version, TARGET), sha: expected.sha, version: expected.version, source: 'store' });
    if (install.vscodeCacheRoot) candidates.push({ root: join(install.vscodeCacheRoot, expected.version, TARGET), sha: expected.sha, version: expected.version, source: 'vscode-cache' });
  }
  if (!own && chosen && STORE_ROOT !== null && TARGET !== null && typeof install.shippedVersion === 'string' && install.sha256) {
    candidates.push({ root: join(STORE_ROOT, install.shippedVersion, TARGET), sha: install.sha256, version: install.shippedVersion, source: 'default' });
  }
  candidates.push({ root: install.sdkPath, sha: chosen ? install.marker : undefined, version: install.sdkVersion, source: own ? 'install' : 'default' });
  if (!chosen && install.vscodeCacheRoot && install.sha256 && TARGET !== null) {
    candidates.push({ root: join(install.vscodeCacheRoot, install.sdkVersion, TARGET), sha: install.sha256, version: install.sdkVersion, source: 'vscode-cache' });
  }
  for (const k of Object.keys(INSTALLS)) {
    if (INSTALLS[k] !== install) candidates.push({ root: INSTALLS[k].sdkPath, sha: INSTALLS[k].marker, version: INSTALLS[k].sdkVersion, source: 'other-install' });
  }
  const expectedSdkVersion = expected ? expected.version : undefined;
  for (const c of candidates) {
    if ((c.sha === undefined || markerOk(c.root, c.sha)) && hasFiles(c.root)) {
      // A version chosen on purpose is not a mismatch with the one VS Code expects.
      return { root: c.root, sdkVersion: c.version, source: c.source, expectedSdkVersion: c.source === 'chosen' ? undefined : expectedSdkVersion };
    }
  }
  return { root: install.sdkPath, sdkVersion: install.sdkVersion, source: 'unverified', expectedSdkVersion };
}
`;

function header(o: RenderCommon, variant: string): string {
  return `// Generated by ${o.generatedBy}. Do not edit: regenerated by the Fast Claude extension.
${TEMPLATE_LINE}${SHIM_TEMPLATE}
// Re-exports the real Claude Agent SDK (${variant}) and adds the flag-tier opt-in
// settings.fastMode = true to query()/startup()/prewarm() options while ${JSON.stringify(path.basename(o.configPath))}
// says "fastMode": true. Sessions routed through GitHub Copilot are passed through unchanged.
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const CONFIG_PATH = ${JSON.stringify(o.configPath)};
const LOG_PATH = ${JSON.stringify(o.logPath)};
const LOADED_DIR = ${JSON.stringify(o.loadedDir)};
const INSTANCES_DIR = ${JSON.stringify(o.instancesDir)};
const DISABLED_PATH = ${JSON.stringify(o.disabledPath)};
const LOG_MAX_BYTES = ${SHIM_LOG_MAX_BYTES};
void join; void pathToFileURL;
`;
}

/** Static variant: one fixed SDK copy via `export *` (used when the export list cannot be parsed). */
export function renderShimModule(o: RenderShimOptions): string {
  const url = JSON.stringify(o.realSdkUrl);
  return `${header(o, 'one fixed copy')}
import * as real from ${url};
export * from ${url};
const SELECTED = { root: ${JSON.stringify(o.sdkRoot)}, sdkVersion: ${JSON.stringify(o.sdkVersion)}, source: 'static' };
${SHIM_RUNTIME}${o.reexportDefault ? '\nexport default real.default;\n' : ''}`;
}

/** Dynamic variant: chooses the SDK copy for the running VS Code installation at load time. */
export function renderDynamicShimModule(o: RenderDynamicShimOptions): string {
  const installs = Object.fromEntries(
    Object.entries(o.installs).map(([key, r]) => [
      key,
      {
        sdkVersion: r.sdkVersion,
        sdkPath: r.sdkPath,
        ...(r.marker ? { marker: r.marker } : {}),
        ...(r.sha256 ? { sha256: r.sha256 } : {}),
        ...(r.shippedVersion ? { shippedVersion: r.shippedVersion } : {}),
        ...(r.vscodeCacheRoot ? { vscodeCacheRoot: r.vscodeCacheRoot } : {}),
        ...(r.appRoot ? { appRoot: r.appRoot } : {}),
      },
    ]),
  );
  return `${header(o, 'the copy registered for the running VS Code installation')}
const TARGET = ${JSON.stringify(o.target)};
const BINARY = ${JSON.stringify(o.target ? sdkBinaryName(o.target) : null)};
const STORE_ROOT = ${JSON.stringify(o.storeRoot)};
const DEFAULT_INSTALL = ${JSON.stringify(o.defaultInstall)};
const INSTALLS = ${JSON.stringify(installs, null, 2)};
${SHIM_SELECT}
let SELECTED;
try {
  SELECTED = selectSdk();
} catch {
  SELECTED = { root: INSTALLS[DEFAULT_INSTALL].sdkPath, sdkVersion: INSTALLS[DEFAULT_INSTALL].sdkVersion, source: 'default' };
}
const real = await import(pathToFileURL(sdkEntry(SELECTED.root)).href);
export const {
${o.exportNames.map((n) => `  ${n},`).join('\n')}
} = real;
${SHIM_RUNTIME}${o.reexportDefault ? '\nexport default real.default;\n' : ''}`;
}
