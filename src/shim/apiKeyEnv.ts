// ANTHROPIC_API_KEY in the persistent user environment, so that VS Code's Claude agent (native
// sessions) and the Claude Code extension can use the key Fast Claude stores. VS Code-free: the
// uninstall hook uses it too. Fast Claude's own files hold only a keyed fingerprint of the key.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import * as path from 'node:path';
import type { UserEnvVar } from './envVar';
import { readFileIfExists, removePath, writeFileAtomic } from './fsUtil';
import { withDirLock } from './lock';

export const API_KEY_ENV_VAR = 'ANTHROPIC_API_KEY';
/** Variables that give a native Claude Code session a credential. */
const PROCESS_CREDENTIAL_VARS = [API_KEY_ENV_VAR, 'ANTHROPIC_AUTH_TOKEN'] as const;
const MARKER_FILE = 'api-key-env.json';

/** Records that Fast Claude set the variable, and to which key, without storing the key. */
interface Marker {
  schema: 1;
  salt: string;
  hmac: string;
}

export interface ApiKeyEnvStatus {
  /** The persistent user environment: no ANTHROPIC_API_KEY, the one Fast Claude set, or someone else's. */
  user: 'absent' | 'owned' | 'foreign';
  /** This VS Code process, and so its agent host and extensions, already has a key or auth token. */
  inProcess: boolean;
  /** False where the user environment cannot be written automatically (macOS, Linux). */
  automatic: boolean;
}

/** 'foreign': another value is already there and was left alone. 'manual': this OS has no automatic setter. */
export type ShareResult = 'set' | 'unchanged' | 'foreign' | 'manual';
/** 'kept': the variable exists but Fast Claude did not set it (or it was changed since). */
export type UnshareResult = 'removed' | 'kept' | 'absent';

function fingerprint(salt: string, key: string): Buffer {
  return createHmac('sha256', Buffer.from(salt, 'hex')).update(key).digest();
}

export class ApiKeyEnv {
  private readonly markerPath: string;
  /** The variable and its marker are changed together, by one VS Code window at a time. */
  private readonly lockDir: string;

  constructor(
    home: string,
    private readonly envVar: UserEnvVar,
    private readonly processEnv: NodeJS.ProcessEnv = process.env,
  ) {
    this.markerPath = path.join(home, MARKER_FILE);
    this.lockDir = path.join(home, 'api-key-env.lock');
  }

  async status(): Promise<ApiKeyEnvStatus> {
    const current = await this.envVar.get(API_KEY_ENV_VAR);
    return {
      user: current === undefined ? 'absent' : (await this.owns(current)) ? 'owned' : 'foreign',
      inProcess: PROCESS_CREDENTIAL_VARS.some((name) => !!this.processEnv[name]),
      automatic: this.envVar.automatic !== false,
    };
  }

  /** Sets the variable to `key`. Never replaces a value Fast Claude did not set. */
  async share(key: string): Promise<ShareResult> {
    if (this.envVar.automatic === false) return 'manual';
    return withDirLock(this.lockDir, () => this.shareLocked(key));
  }

  private async shareLocked(key: string): Promise<ShareResult> {
    const current = await this.envVar.get(API_KEY_ENV_VAR);
    // Also when the user put the same key there: it stays theirs, so no marker is written.
    if (current === key) return 'unchanged';
    if (current !== undefined && !(await this.owns(current))) return 'foreign';
    await this.envVar.set(API_KEY_ENV_VAR, key);
    try {
      const salt = randomBytes(16).toString('hex');
      const marker: Marker = { schema: 1, salt, hmac: fingerprint(salt, key).toString('hex') };
      await writeFileAtomic(this.markerPath, `${JSON.stringify(marker)}\n`);
    } catch (err) {
      // Without the marker the variable could never be removed again, so take it back.
      await this.envVar.unset(API_KEY_ENV_VAR).catch(() => undefined);
      throw err;
    }
    return 'set';
  }

  /** Follows a changed stored key, but only when Fast Claude set the variable. Returns whether it did. */
  async updateIfOwned(key: string): Promise<boolean> {
    if (this.envVar.automatic === false) return false;
    return withDirLock(this.lockDir, async () => {
      const current = await this.envVar.get(API_KEY_ENV_VAR);
      if (current === undefined || current === key || !(await this.owns(current))) return false;
      return (await this.shareLocked(key)) === 'set';
    });
  }

  /** Removes the variable only when it still holds the key Fast Claude set. */
  unshare(): Promise<UnshareResult> {
    return withDirLock(this.lockDir, async () => {
      const current = await this.envVar.get(API_KEY_ENV_VAR);
      const owned = current !== undefined && (await this.owns(current));
      if (owned) await this.envVar.unset(API_KEY_ENV_VAR);
      await removePath(this.markerPath);
      return owned ? 'removed' : current === undefined ? 'absent' : 'kept';
    });
  }

  private async owns(value: string): Promise<boolean> {
    const marker = await this.readMarker();
    if (!marker) return false;
    const expected = Buffer.from(marker.hmac, 'hex');
    const actual = fingerprint(marker.salt, value);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  }

  private async readMarker(): Promise<Marker | undefined> {
    try {
      const raw = await readFileIfExists(this.markerPath);
      const m = raw === undefined ? undefined : (JSON.parse(raw) as Partial<Marker> | null);
      if (!m || m.schema !== 1 || typeof m.salt !== 'string' || typeof m.hmac !== 'string') return undefined;
      return { schema: 1, salt: m.salt, hmac: m.hmac };
    } catch {
      return undefined;
    }
  }
}
