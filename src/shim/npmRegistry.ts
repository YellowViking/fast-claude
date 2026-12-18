// Looks up a Claude Agent SDK release on the npm registry, for fastOpus.claudeAgent.sdkVersion.
// VS Code pins one SDK version in product.json; a newer one comes from npm as two packages: the SDK
// itself and the per-platform package with the native Claude Code binary. The registry's sha512
// integrity values are what the downloads are verified against (the same trust as `npm install`).
export const NPM_REGISTRY = 'https://registry.npmjs.org';
export const SDK_PACKAGE = '@anthropic-ai/claude-agent-sdk';

/** A registry lookup must not hold up VS Code's start. */
export const REGISTRY_TIMEOUT_MS = 20_000;
const MAX_MANIFEST_BYTES = 1024 * 1024;

const EXACT_VERSION = /^\d+\.\d+\.\d+$/;

/** A plain release version (x.y.z). Pre-releases are not accepted. */
export function isExactVersion(value: string): boolean {
  return EXACT_VERSION.test(value);
}

/** A fastOpus.claudeAgent.sdkVersion value: "latest", a release version, or '' (the version VS Code ships) for anything else. */
export function normalizeSdkSpec(value: unknown): string {
  const spec = typeof value === 'string' ? value.trim() : '';
  return spec === 'latest' || isExactVersion(spec) ? spec : '';
}

/**
 * Compares the numeric dot-separated parts: negative when `a` is older than `b`, positive when newer.
 * The generated sdk.mjs contains the same function; keep them identical.
 */
export function compareVersions(a: string, b: string): number {
  const x = a.split('.');
  const y = b.split('.');
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const m = parseInt(x[i] ?? '0', 10) || 0;
    const n = parseInt(y[i] ?? '0', 10) || 0;
    if (m !== n) return m < n ? -1 : 1;
  }
  return 0;
}

export interface NpmPackageRef {
  name: string;
  tarball: string;
  /** The `sha512-<base64>` value from the registry. */
  integrity: string;
}

export interface NpmSdkRelease {
  version: string;
  /** The SDK package (sdk.mjs). */
  sdk: NpmPackageRef;
  /** The platform package (the native claude binary). */
  binary: NpmPackageRef;
}

/** The sha512 entry of an integrity string (which may list several hashes). */
export function sha512Of(integrity: string): string | undefined {
  return integrity.split(/\s+/).find((part) => /^sha512-[A-Za-z0-9+/]+=*$/.test(part));
}

interface Manifest {
  version: string;
  ref: NpmPackageRef;
  optionalDependencies: Record<string, string>;
}

async function fetchManifest(name: string, spec: string, fetchImpl: typeof fetch, signal: AbortSignal | undefined): Promise<Manifest> {
  const url = `${NPM_REGISTRY}/${name}/${spec}`;
  const timeout = AbortSignal.timeout(REGISTRY_TIMEOUT_MS);
  let res: Response;
  let text: string;
  try {
    res = await fetchImpl(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout, redirect: 'follow', headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    text = await res.text();
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new Error(`the npm registry did not answer for ${name}@${spec} (${timeout.aborted ? 'timed out' : (err as Error).message})`);
  }
  if (text.length > MAX_MANIFEST_BYTES) throw new Error(`the npm registry entry for ${name}@${spec} is unexpectedly large`);
  let parsed: { name?: unknown; version?: unknown; dist?: { tarball?: unknown; integrity?: unknown }; optionalDependencies?: unknown } | null;
  try {
    parsed = JSON.parse(text) as typeof parsed;
  } catch {
    throw new Error(`the npm registry entry for ${name}@${spec} is not valid JSON`);
  }
  const version = parsed?.version;
  const tarball = parsed?.dist?.tarball;
  const integrity = typeof parsed?.dist?.integrity === 'string' ? sha512Of(parsed.dist.integrity) : undefined;
  if (parsed?.name !== name || typeof version !== 'string' || !isExactVersion(version)) {
    throw new Error(`the npm registry entry for ${name}@${spec} names no release version`);
  }
  // Only the registry itself: a manifest must not be able to point the download anywhere else.
  if (typeof tarball !== 'string' || !tarball.startsWith(`${NPM_REGISTRY}/`) || integrity === undefined) {
    throw new Error(`the npm registry entry for ${name}@${version} has no usable download address or sha512 integrity value`);
  }
  const optional: Record<string, string> = {};
  if (parsed.optionalDependencies && typeof parsed.optionalDependencies === 'object') {
    for (const [k, v] of Object.entries(parsed.optionalDependencies as Record<string, unknown>)) if (typeof v === 'string') optional[k] = v;
  }
  return { version, ref: { name, tarball, integrity }, optionalDependencies: optional };
}

/** Resolves `latest` or an exact version to the two packages for `target` (win32-x64, ...). Throws with a readable reason. */
export async function resolveNpmSdk(spec: string, target: string, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<NpmSdkRelease> {
  if (spec !== 'latest' && !isExactVersion(spec)) throw new Error(`"${spec}" is not "latest" or a version like 0.3.352`);
  const sdk = await fetchManifest(SDK_PACKAGE, spec, fetchImpl, signal);
  const binaryName = `${SDK_PACKAGE}-${target}`;
  if (sdk.optionalDependencies[binaryName] !== sdk.version) {
    throw new Error(`Claude Agent SDK ${sdk.version} has no build for this platform (${target})`);
  }
  const binary = await fetchManifest(binaryName, sdk.version, fetchImpl, signal);
  if (binary.version !== sdk.version) throw new Error(`the npm registry returned ${binaryName}@${binary.version} for ${sdk.version}`);
  return { version: sdk.version, sdk: sdk.ref, binary: binary.ref };
}
