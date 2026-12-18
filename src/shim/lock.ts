// Cross-process lock for the shared SDK store and shim files. Every VS Code window runs its own
// extension host (and Stable/Insiders share %LOCALAPPDATA%/fast-opus), so in-process queues are not
// enough: two windows could populate, replace or GC the same store directory at once.
//
// mkdir is atomic on every platform, so the lock is a directory holding owner.json. The holder
// refreshes `at` while it works; a waiter breaks the lock when the owner process is gone or the
// heartbeat is older than `staleMs` (a crashed or suspended holder).
import { randomUUID } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Logger } from '../log';
import { errorCode, removePath } from './fsUtil';

export interface LockOwner {
  pid: number;
  hostname: string;
  /** Last heartbeat (epoch ms). */
  at: number;
  token: string;
}

export interface DirLockOptions {
  signal?: AbortSignal;
  log?: Logger;
  pollMs?: number;
  staleMs?: number;
  heartbeatMs?: number;
  /** Called once when the lock is held by another live process and this call starts waiting. */
  onWait?: () => void;
  /** Injected by tests. */
  isAlive?: (pid: number) => boolean;
  now?: () => number;
}

export const DEFAULT_LOCK_STALE_MS = 2 * 60_000;
const OWNER_FILE = 'owner.json';

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to someone else.
    return errorCode(err) === 'EPERM';
  }
}

async function readOwner(lockDir: string): Promise<LockOwner | undefined> {
  try {
    const o = JSON.parse(await fsp.readFile(path.join(lockDir, OWNER_FILE), 'utf8')) as Partial<LockOwner>;
    if (typeof o.pid === 'number' && typeof o.hostname === 'string' && typeof o.at === 'number' && typeof o.token === 'string') {
      return o as LockOwner;
    }
  } catch {
    // missing or half-written
  }
  return undefined;
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'));
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Runs `fn` while holding the lock directory `lockDir`. Waits (abortably) while another live process holds it. */
export async function withDirLock<T>(lockDir: string, fn: () => Promise<T>, o: DirLockOptions = {}): Promise<T> {
  const now = o.now ?? Date.now;
  const staleMs = o.staleMs ?? DEFAULT_LOCK_STALE_MS;
  const isAlive = o.isAlive ?? pidAlive;
  const token = randomUUID();
  await fsp.mkdir(path.dirname(lockDir), { recursive: true });
  let waitedLogged = false;

  for (;;) {
    o.signal?.throwIfAborted();
    try {
      await fsp.mkdir(lockDir);
      break;
    } catch (err) {
      if (errorCode(err) !== 'EEXIST') throw err;
    }
    const owner = await readOwner(lockDir);
    let stale: string | undefined;
    if (owner) {
      if (owner.hostname === os.hostname() && owner.pid !== process.pid && !isAlive(owner.pid)) stale = `owner process ${owner.pid} is gone`;
      else if (now() - owner.at > staleMs) stale = `no heartbeat for ${Math.round((now() - owner.at) / 1000)} s`;
    } else {
      // Created but owner.json not written yet, or the creator crashed in between.
      const st = await fsp.stat(lockDir).catch(() => undefined);
      if (st && now() - st.mtimeMs > staleMs) stale = 'no owner recorded';
    }
    if (stale) {
      o.log?.warn(`[shim] breaking stale lock ${lockDir} (${stale})`);
      const aside = `${lockDir}.stale.${randomUUID()}`;
      // Rename first: if two waiters race, only one rename succeeds and the other just retries.
      await fsp.rename(lockDir, aside).then(
        () => removePath(aside).catch(() => undefined),
        () => undefined,
      );
      continue;
    }
    if (!waitedLogged) {
      waitedLogged = true;
      o.log?.info(`[shim] waiting for another VS Code window to finish updating the Claude Agent SDK store...`);
      try {
        o.onWait?.();
      } catch {
        // a progress reporter must not break the lock
      }
    }
    await abortableDelay(o.pollMs ?? 250, o.signal);
  }

  const ownerFile = path.join(lockDir, OWNER_FILE);
  const writeOwner = (): Promise<void> =>
    fsp.writeFile(ownerFile, JSON.stringify({ pid: process.pid, hostname: os.hostname(), at: now(), token } satisfies LockOwner));
  await writeOwner();
  const heartbeat = setInterval(() => void writeOwner().catch(() => undefined), o.heartbeatMs ?? 15_000);
  heartbeat.unref?.();
  try {
    return await fn();
  } finally {
    clearInterval(heartbeat);
    // Only remove the lock if it is still ours (it may have been broken as stale meanwhile).
    const owner = await readOwner(lockDir);
    if (owner?.token === token) {
      const aside = `${lockDir}.done.${randomUUID()}`;
      await fsp.rename(lockDir, aside).then(
        () => removePath(aside).catch(() => undefined),
        () => undefined,
      );
    }
  }
}
