// First-come claims shared by every VS Code window. Each window runs its own extension host, and
// all of them get the same events (a changed setting, a proxy port that is taken, the first start
// after installation). A claim lets exactly one of them tell the user.
//
// A claim is a file created with the exclusive flag, which is atomic on every platform.
import { randomUUID } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import { errorCode } from './fsUtil';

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
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await fsp.writeFile(file, `${JSON.stringify({ pid: process.pid, at: new Date().toISOString() })}\n`, { flag: 'wx' });
      void prune(path.dirname(file));
      return true;
    } catch (err) {
      if (errorCode(err) !== 'EEXIST') throw err;
    }
    if (o.ttlMs === undefined) return false;
    const st = await fsp.stat(file).catch(() => undefined);
    if (st && Date.now() - st.mtimeMs <= o.ttlMs) return false;
    if (st) {
      // Expired. Rename first: of several windows that see it expired, one rename succeeds, and the
      // exclusive create above then picks one winner.
      const aside = `${file}.${randomUUID()}`;
      await fsp.rename(file, aside).then(
        () => fsp.rm(aside, { force: true }),
        () => undefined,
      );
    }
  }
  return false;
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
