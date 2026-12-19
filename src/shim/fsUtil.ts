// Small filesystem helpers shared by the shim modules. No VS Code imports.
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, promises as fsp } from 'node:fs';
import * as path from 'node:path';

/** A unique sibling temp path for `target`, on the same volume so a rename is atomic. */
export function tempSiblingPath(target: string): string {
  return `${target}.tmp.${process.pid}.${randomUUID()}`;
}

/**
 * Writes `content` to `file` atomically: temp file in the same directory, then rename.
 * `mode` is the permission the file gets on macOS and Linux (Windows ignores it).
 */
export async function writeFileAtomic(file: string, content: string | Uint8Array, options: { mode?: number } = {}): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = tempSiblingPath(file);
  try {
    await fsp.writeFile(tmp, content, options.mode === undefined ? {} : { mode: options.mode });
    await renameWithRetry(tmp, file);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

/**
 * Windows rename can fail transiently with EPERM/EBUSY/EACCES while an antivirus scanner
 * or the indexer briefly holds the target open. Retry a few times before giving up.
 */
export async function renameWithRetry(from: string, to: string, attempts = 8): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      await fsp.rename(from, to);
      return;
    } catch (err) {
      const code = errorCode(err);
      if (i >= attempts - 1 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw err;
      await delay(25 * 2 ** i);
    }
  }
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function errorCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

export async function pathExists(p: string): Promise<boolean> {
  try {
    await fsp.stat(p);
    return true;
  } catch {
    return false;
  }
}

export async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await fsp.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

/** Reads a UTF-8 file, or returns undefined when it does not exist. Other errors propagate. */
export async function readFileIfExists(p: string): Promise<string | undefined> {
  try {
    return await fsp.readFile(p, 'utf8');
  } catch (err) {
    if (errorCode(err) === 'ENOENT' || errorCode(err) === 'ENOTDIR') return undefined;
    throw err;
  }
}

/** Recursively deletes `p`; a missing path is not an error. */
export async function removePath(p: string): Promise<void> {
  await fsp.rm(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

export async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

export interface LinkTreeResult {
  files: number;
  linked: number;
  copied: number;
}

/**
 * Mirrors the directory tree `src` into `dest` (which must not exist yet), hard-linking each
 * file and falling back to a copy when linking fails (different volume, FAT, permissions).
 * Symlinks are re-created as symlinks. The source is only read, never modified.
 */
export async function linkOrCopyTree(src: string, dest: string, signal?: AbortSignal): Promise<LinkTreeResult> {
  const result: LinkTreeResult = { files: 0, linked: 0, copied: 0 };
  let linkingWorks = true;
  const walk = async (from: string, to: string): Promise<void> => {
    signal?.throwIfAborted();
    await fsp.mkdir(to, { recursive: true });
    for (const entry of await fsp.readdir(from, { withFileTypes: true })) {
      const s = path.join(from, entry.name);
      const d = path.join(to, entry.name);
      if (entry.isDirectory()) {
        await walk(s, d);
      } else if (entry.isSymbolicLink()) {
        await fsp.symlink(await fsp.readlink(s), d);
      } else if (entry.isFile()) {
        result.files++;
        if (linkingWorks) {
          try {
            await fsp.link(s, d);
            result.linked++;
            continue;
          } catch {
            linkingWorks = false; // one failure means the volume/permissions don't allow it
          }
        }
        await fsp.copyFile(s, d);
        result.copied++;
      }
    }
  };
  await walk(src, dest);
  return result;
}

/** Case-insensitive on Windows; resolves and strips trailing separators. */
export function samePath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  const norm = (p: string): string => {
    const impl = platform === 'win32' ? path.win32 : path.posix;
    let r = impl.resolve(p);
    while (r.length > 1 && (r.endsWith('/') || r.endsWith('\\')) && !/^[A-Za-z]:[\\/]$/.test(r)) r = r.slice(0, -1);
    return platform === 'win32' ? r.toLowerCase() : r;
  };
  return norm(a) === norm(b);
}
