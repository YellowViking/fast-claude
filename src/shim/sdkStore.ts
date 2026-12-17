// Our private copy of the real Claude Agent SDK:
//   <home>/sdk-store/claude/<version>/<target>/{node_modules/..., .complete}
// Populated by hard-linking from VS Code's own verified cache when possible, otherwise by
// downloading the pinned archive and verifying it against product.json's sha256, exactly as
// VS Code's AgentSdkDownloader does (tar.x({file, cwd}) into the target dir, no strip, so the
// archive root holds node_modules/ directly; then `.complete` = "v1:<sha256>\n").
import { createHash, randomUUID } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import * as tar from 'tar';
import type { Logger } from '../log';
import {
  errorCode,
  isDirectory,
  linkOrCopyTree,
  pathExists,
  removePath,
  renameWithRetry,
  tempSiblingPath,
} from './fsUtil';
import { COMPLETE_MARKER, completeMarkerContent } from './product';

/** Upper bound on the SDK archive (the real one is ~100 MB compressed). */
export const MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024;

export const SDK_PACKAGE_SEGMENTS = ['node_modules', '@anthropic-ai', 'claude-agent-sdk'] as const;

export function storeRootFor(home: string): string {
  return path.join(home, 'sdk-store', 'claude');
}

export function storeDirFor(home: string, version: string, target: string): string {
  return path.join(storeRootFor(home), version, target);
}

export function vscodeCacheDirFor(userDataPath: string, version: string, target: string): string {
  return path.join(userDataPath, 'agent-host', 'sdk-cache', 'claude', version, target);
}

/** `<sdkRoot>/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs` */
export function sdkEntryFor(sdkRoot: string): string {
  return path.join(sdkRoot, ...SDK_PACKAGE_SEGMENTS, 'sdk.mjs');
}

/** File name of the native Claude Code binary in the platform package. */
export function sdkBinaryName(target: string): string {
  return target.startsWith('win32') ? 'claude.exe' : 'claude';
}

/** `<sdkRoot>/node_modules/@anthropic-ai/claude-agent-sdk-<target>/claude(.exe)`: what every session spawns. */
export function sdkBinaryFor(sdkRoot: string, target: string): string {
  return path.join(sdkRoot, 'node_modules', '@anthropic-ai', `claude-agent-sdk-${target}`, sdkBinaryName(target));
}

/** Temp and aside directories older than this are leftovers of a crashed process and may be swept. */
export const STALE_TEMP_MS = 24 * 60 * 60_000;

/**
 * Mirrors VS Code's `_completedCache`: the marker must be a file whose exact content is
 * "v1:<sha256>\n" and `node_modules` must be a directory.
 */
export async function isCompletedSdkDir(dir: string, sha256: string): Promise<boolean> {
  const expected = completeMarkerContent(sha256);
  try {
    const st = await fsp.stat(path.join(dir, COMPLETE_MARKER));
    if (!st.isFile() || st.size !== Buffer.byteLength(expected)) return false;
    if ((await fsp.readFile(path.join(dir, COMPLETE_MARKER), 'utf8')) !== expected) return false;
  } catch {
    return false;
  }
  return isDirectory(path.join(dir, 'node_modules'));
}

async function isFile(p: string): Promise<boolean> {
  try {
    return (await fsp.stat(p)).isFile();
  } catch {
    return false;
  }
}

/** The files a session needs: the SDK entry point and, when the target is known, the native binary. */
export async function hasSdkFiles(dir: string, target?: string): Promise<boolean> {
  return (await isFile(sdkEntryFor(dir))) && (target === undefined || (await isFile(sdkBinaryFor(dir, target))));
}

/** A completed dir whose SDK entry point (and native binary, given the target) is present. */
export async function isHealthySdkDir(dir: string, sha256: string, target?: string): Promise<boolean> {
  return (await isCompletedSdkDir(dir, sha256)) && (await hasSdkFiles(dir, target));
}

export type SdkSource = 'store' | 'vscode-cache' | 'download';

export interface EnsureSdkOptions {
  home: string;
  userDataPath: string;
  version: string;
  target: string;
  sha256: string;
  url: string;
  fetchImpl: typeof fetch;
  log: Logger;
  progress?: (msg: string) => void;
  signal?: AbortSignal;
  /** Re-populate even when the store dir looks complete (repair). */
  force?: boolean;
}

export interface EnsureSdkResult {
  dir: string;
  source: SdkSource;
}

/**
 * Callers must hold the store lock (see lock.ts) so that no other process populates or GCs the same
 * directory meanwhile. A healthy directory is never removed; an unhealthy one is renamed aside before
 * the new copy is moved in, so a reader never sees a half-deleted tree under the real name.
 */
export async function ensureSdkInStore(o: EnsureSdkOptions): Promise<EnsureSdkResult> {
  const dir = storeDirFor(o.home, o.version, o.target);
  if (!o.force && (await isHealthySdkDir(dir, o.sha256, o.target))) {
    o.log.trace(`[shim] SDK ${o.version}/${o.target} already in store`);
    return { dir, source: 'store' };
  }
  o.signal?.throwIfAborted();
  await fsp.mkdir(path.dirname(dir), { recursive: true });
  const tmp = tempSiblingPath(dir);
  try {
    let source: SdkSource;
    const vscodeDir = vscodeCacheDirFor(o.userDataPath, o.version, o.target);
    if (await isCompletedSdkDir(vscodeDir, o.sha256)) {
      o.progress?.(`Linking Claude Agent SDK ${o.version} from VS Code's cache...`);
      const r = await linkOrCopyTree(path.join(vscodeDir, 'node_modules'), path.join(tmp, 'node_modules'), o.signal);
      o.log.info(`[shim] SDK ${o.version}/${o.target} from VS Code cache: ${r.files} files (${r.linked} hard-linked, ${r.copied} copied)`);
      source = 'vscode-cache';
    } else {
      o.progress?.(`Downloading Claude Agent SDK ${o.version} (${o.target})...`);
      await fsp.mkdir(tmp, { recursive: true });
      const archive = path.join(tmp, 'sdk.tgz');
      const actual = await downloadToFile(o.url, archive, o.fetchImpl, o.signal, o.progress);
      if (actual.toLowerCase() !== o.sha256.toLowerCase()) {
        throw new Error(`SDK archive SHA-256 does not match VS Code's product.json integrity data (expected ${o.sha256}, got ${actual}).`);
      }
      o.progress?.('Extracting Claude Agent SDK...');
      await tar.x({ file: archive, cwd: tmp });
      if (!(await isDirectory(path.join(tmp, 'node_modules')))) throw new Error('SDK archive is missing a node_modules directory.');
      await fsp.rm(archive, { force: true });
      o.log.info(`[shim] SDK ${o.version}/${o.target} downloaded and verified`);
      source = 'download';
    }
    o.signal?.throwIfAborted();
    if (!(await hasSdkFiles(tmp, o.target))) {
      throw new Error(`The Claude Agent SDK copy is incomplete (missing sdk.mjs or ${sdkBinaryName(o.target)}).`);
    }
    await fsp.writeFile(path.join(tmp, COMPLETE_MARKER), completeMarkerContent(o.sha256));
    if (await pathExists(dir)) {
      if (!o.force && (await isHealthySdkDir(dir, o.sha256, o.target))) {
        // Someone else finished it meanwhile (only possible without the lock); keep theirs.
        await removePath(tmp).catch(() => undefined);
        return { dir, source: 'store' };
      }
      const aside = `${dir}.deleting.${randomUUID()}`;
      try {
        await renameWithRetry(dir, aside);
      } catch (err) {
        throw new Error(
          `Cannot replace the damaged Claude Agent SDK copy at ${dir} (${(err as Error).message}). ` +
            'A running Claude agent session may be using it: quit VS Code completely, start it again, then run Repair.',
        );
      }
      await renameWithRetry(tmp, dir);
      await removePath(aside).catch((err) => o.log.warn(`[shim] could not remove ${aside} (will retry later): ${(err as Error).message}`));
    } else {
      await renameWithRetry(tmp, dir);
    }
    return { dir, source };
  } catch (err) {
    await removePath(tmp).catch(() => undefined);
    if (o.signal?.aborted) throw new Error('Claude Agent SDK setup was cancelled.');
    throw err;
  }
}

/** Streams `url` to `file`, hashing on the way. Returns the lowercase sha256 hex. */
async function downloadToFile(
  url: string,
  file: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
  progress: ((msg: string) => void) | undefined,
): Promise<string> {
  let res: Response;
  try {
    res = await fetchImpl(url, { signal, redirect: 'follow' });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new Error(`Could not download the Claude Agent SDK from ${url}: ${(err as Error).message}`);
  }
  if (!res.ok || !res.body) {
    throw new Error(`Could not download the Claude Agent SDK from ${url}: HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`);
  }
  const total = Number(res.headers.get('content-length')) || undefined;
  if (total !== undefined && total > MAX_ARCHIVE_BYTES) throw new Error(`SDK archive is unexpectedly large (${total} bytes).`);
  const hash = createHash('sha256');
  const fh = await fsp.open(file, 'w');
  let received = 0;
  let lastReport = 0;
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > MAX_ARCHIVE_BYTES) throw new Error('SDK archive exceeds the maximum allowed size.');
      hash.update(value);
      await fh.write(value);
      if (progress && received - lastReport > 8 * 1024 * 1024) {
        lastReport = received;
        progress(`Downloading Claude Agent SDK... ${Math.round(received / 1048576)}${total ? ` / ${Math.round(total / 1048576)}` : ''} MB`);
      }
    }
  } catch (err) {
    await reader.cancel().catch(() => undefined);
    throw err;
  } finally {
    await fh.close();
  }
  return hash.digest('hex');
}

/** Leftover from a replaced copy (always garbage) or a temp dir old enough to be from a dead process. */
async function isSweepable(full: string, name: string, now: number): Promise<boolean> {
  if (name.includes('.deleting.')) return true;
  if (!name.includes('.tmp.')) return false;
  try {
    return now - (await fsp.stat(full)).mtimeMs > STALE_TEMP_MS;
  } catch {
    return false;
  }
}

/**
 * Keeps every version in `mustKeep` plus the most recently modified others up to `maxVersions`
 * in total, and deletes the rest along with leftover temp dirs. An old version stays one round
 * because a still-running agent host (it only re-imports after a VS Code restart) may spawn its
 * claude binary. Failures (e.g. a locked claude.exe) are logged and retried on the next GC.
 * Callers hold the store lock; temp dirs younger than a day are left alone anyway, in case a
 * process without the lock (an older Fast Claude) is still writing them.
 */
export async function gcStore(home: string, mustKeep: ReadonlySet<string>, log: Logger, maxVersions = 2, now: number = Date.now()): Promise<string[]> {
  const root = storeRootFor(home);
  let entries: string[];
  try {
    entries = await fsp.readdir(root);
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return [];
    throw err;
  }
  const others: { name: string; mtime: number }[] = [];
  for (const name of entries) {
    if (mustKeep.has(name)) continue;
    const full = path.join(root, name);
    try {
      const st = await fsp.stat(full);
      if (st.isDirectory() && !name.includes('.tmp.')) others.push({ name, mtime: st.mtimeMs });
    } catch {
      // vanished
    }
  }
  others.sort((a, b) => b.mtime - a.mtime);
  const keep = new Set(mustKeep);
  for (const o of others.slice(0, Math.max(0, maxVersions - mustKeep.size))) keep.add(o.name);
  const removed: string[] = [];
  for (const name of entries) {
    if (keep.has(name)) {
      // Clean leftovers inside kept versions too (<target>.tmp.<pid>.<uuid>, <target>.deleting.<uuid>).
      for (const inner of await fsp.readdir(path.join(root, name)).catch(() => [] as string[])) {
        const full = path.join(root, name, inner);
        if (await isSweepable(full, inner, now)) await removePath(full).catch(() => undefined);
      }
      continue;
    }
    if (name.includes('.tmp.') && !(await isSweepable(path.join(root, name), name, now))) continue;
    try {
      await removePath(path.join(root, name));
      removed.push(name);
      log.info(`[shim] removed unused SDK store version ${name}`);
    } catch (err) {
      log.warn(`[shim] could not remove SDK store version ${name} (will retry later): ${(err as Error).message}`);
    }
  }
  return removed;
}
