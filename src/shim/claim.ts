// First-come claims shared by every VS Code window. Each window runs its own extension host, and
// all of them get the same events (a changed setting, a proxy port that is taken, the first start
// after installation). A claim lets exactly one of them tell the user.
//
// A claim is a file created with the exclusive flag, which is atomic on every platform.
import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import { errorCode } from './fsUtil';
import { withDirLock } from './lock';

const CLAIMS_DIR = 'claims';
/** Claims nobody released (a VS Code that was closed meanwhile) are deleted after this long. */
const PRUNE_AFTER_MS = 7 * 24 * 60 * 60_000;

function claimPath(home: string, name: string): string {
  return path.join(home, CLAIMS_DIR, `${name.replace(/[^\w.-]/g, '_').slice(0, 120)}.json`);
}

/**
 * True for the first caller of `name`, false for every other one, in whichever process. With
 * `ttlMs` the claim can be taken again after that long.
 */
export async function claimOnce(home: string, name: string, o: { ttlMs?: number } = {}): Promise<boolean> {
  const file = claimPath(home, name);
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const create = async (): Promise<boolean> => {
    try {
      await fsp.writeFile(file, `${JSON.stringify({ pid: process.pid, at: new Date().toISOString() })}\n`, { flag: 'wx' });
      return true;
    } catch (err) {
      if (errorCode(err) !== 'EEXIST') throw err;
      return false;
    }
  };
  const expired = async (ttlMs: number): Promise<boolean> => {
    const st = await fsp.stat(file).catch(() => undefined);
    return !st || Date.now() - st.mtimeMs > ttlMs;
  };

  if (await create()) {
    void prune(path.dirname(file));
    return true;
  }
  const ttlMs = o.ttlMs;
  if (ttlMs === undefined || !(await expired(ttlMs))) return false;
  // Expired. Several windows can see that at once, so the claim is replaced under a lock and the
  // age is read again inside it: a window that waited finds the fresh claim of the one before it.
  return withDirLock(
    path.join(home, `${CLAIMS_DIR}.lock`),
    async () => {
      if (!(await expired(ttlMs))) return false;
      await fsp.rm(file, { force: true });
      return create();
    },
    { pollMs: 10, heartbeatMs: 2_000, staleMs: 30_000 },
  );
}

/** Lets `name` be claimed again. */
export async function releaseClaim(home: string, name: string): Promise<void> {
  await fsp.rm(claimPath(home, name), { force: true });
}

async function prune(dir: string): Promise<void> {
  try {
    for (const name of await fsp.readdir(dir)) {
      const file = path.join(dir, name);
      const st = await fsp.stat(file).catch(() => undefined);
      if (st && Date.now() - st.mtimeMs > PRUNE_AFTER_MS) await fsp.rm(file, { force: true });
    }
  } catch {
    // cleanup only
  }
}
