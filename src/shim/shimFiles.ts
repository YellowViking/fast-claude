// The generated shim package and its sidecar files:
//   <shimRoot>/node_modules/@anthropic-ai/claude-agent-sdk/{sdk.mjs,package.json}
//   <shimRoot>/fast-opus-shim.json   live config, read by sdk.mjs on every query()/startup()
//   <shimRoot>/installs.json         registry of VS Code installations using the shim (written under the store lock)
//   <shimRoot>/shim.log              JSON-lines activity log written by sdk.mjs
import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readFileIfExists, writeFileAtomic } from './fsUtil';
import { SDK_PACKAGE_SEGMENTS, sdkBinaryName, sdkEntryFor } from './sdkStore';

export const SHIM_CONFIG_FILE = 'fast-opus-shim.json';
export const INSTALLS_FILE = 'installs.json';
export const SHIM_LOG_FILE = 'shim.log';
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

/** One VS Code installation (Stable, Insiders, a portable copy) that uses the shared shim. */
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

function parseInstalls(value: unknown): Record<string, InstallRecord> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Record<string, InstallRecord> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    const r = raw as Partial<InstallRecord> | null;
    if (!r || typeof r.sdkVersion !== 'string' || typeof r.sdkPath !== 'string' || typeof r.seenAt !== 'string') continue;
    out[key] = {
      sdkVersion: r.sdkVersion,
      sdkPath: r.sdkPath,
      seenAt: r.seenAt,
      ...(typeof r.marker === 'string' ? { marker: r.marker } : {}),
      ...(typeof r.wanted === 'string' ? { wanted: r.wanted } : {}),
      ...(typeof r.note === 'string' ? { note: r.note } : {}),
      ...(typeof r.checkedAt === 'string' ? { checkedAt: r.checkedAt } : {}),
      ...(typeof r.sha256 === 'string' ? { sha256: r.sha256 } : {}),
      ...(typeof r.vscodeCacheRoot === 'string' ? { vscodeCacheRoot: r.vscodeCacheRoot } : {}),
      ...(typeof r.appRoot === 'string' ? { appRoot: r.appRoot } : {}),
    };
  }
  return out;
}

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

/** Parses the most recent valid entry from the tail of shim.log. */
export async function readLastShimActivity(shimRoot: string): Promise<ShimActivity | undefined> {
  let fh: fsp.FileHandle | undefined;
  try {
    fh = await fsp.open(shimLogPath(shimRoot), 'r');
    const size = (await fh.stat()).size;
    const len = Math.min(size, 16 * 1024);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n').reverse();
    for (const line of lines) {
      const a = parseActivityLine(line);
      if (a) return a;
    }
    return undefined;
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
  /** This installation (default: from process.execPath) and what the shim needs to know about it. */
  installKey?: string;
  install?: Pick<InstallRecord, 'marker' | 'wanted' | 'note' | 'checkedAt' | 'sha256' | 'vscodeCacheRoot' | 'appRoot'>;
  /** Store copy of VS Code's own version when sdkRoot is another one: the shim may fall back to it, so its exports count too. */
  fallbackSdkRoot?: string;
  /** The registry so far (default: installs.json); this installation's entry is replaced and stale ones are dropped. */
  installs?: Record<string, InstallRecord>;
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
    if (key !== installKey && now() - Date.parse(record.seenAt) <= INSTALL_RECORD_TTL_MS) installs[key] = record;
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
    : renderShimModule({ ...common, realSdkUrl: pathToFileURL(realEntry).href, sdkVersion: o.sdkVersion });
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
  generatedBy: string;
  reexportDefault: boolean;
}

export interface RenderShimOptions extends RenderCommon {
  realSdkUrl: string;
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
    const entry = { at: new Date().toISOString(), fn, fastMode };
    if (typeof model === 'string') entry.model = model.replace(/[^\w.\-@:=/\[\]]/g, '').slice(0, 120);
    if (skipped) entry.skipped = skipped;
    if (SELECTED && typeof SELECTED.sdkVersion === 'string') entry.sdk = SELECTED.sdkVersion;
    if (SELECTED && typeof SELECTED.expectedSdkVersion === 'string' && SELECTED.expectedSdkVersion !== SELECTED.sdkVersion) {
      entry.expectedSdk = SELECTED.expectedSdkVersion;
    }
    appendFileSync(LOG_PATH, JSON.stringify(entry) + '\n');
  } catch {}
}

// Returns the options to use: the caller's object when nothing changes, else a shallow copy.
function withFastMode(fn, options) {
  let result = options;
  let applied = false;
  let skipped;
  try {
    const config = readConfig();
    if (config && config.fastMode === true && (options === undefined || isPlainObject(options))) {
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

export function query(params) {
  return real.query(wrapParams('query', params));
}

export function startup(params) {
  return real.startup(wrapParams('startup', params));
}

export const prewarm = typeof real.prewarm === 'function'
  ? function prewarm(params) { return real.prewarm(wrapParams('prewarm', params)); }
  : real.prewarm;

export const __fastOpus = Object.freeze({ selected: SELECTED, installKey });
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
function selectSdk() {
  const key = installKey(process.execPath);
  const own = Object.prototype.hasOwnProperty.call(INSTALLS, key) ? INSTALLS[key] : undefined;
  const install = own || INSTALLS[DEFAULT_INSTALL];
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
// Re-exports the real Claude Agent SDK (${variant}) and adds the flag-tier opt-in
// settings.fastMode = true to query()/startup()/prewarm() options while ${JSON.stringify(path.basename(o.configPath))}
// says "fastMode": true. Sessions routed through GitHub Copilot are passed through unchanged.
import { appendFileSync, readFileSync, renameSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const CONFIG_PATH = ${JSON.stringify(o.configPath)};
const LOG_PATH = ${JSON.stringify(o.logPath)};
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
const SELECTED = { sdkVersion: ${JSON.stringify(o.sdkVersion)}, source: 'static' };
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
