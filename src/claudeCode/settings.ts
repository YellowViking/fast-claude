// The entries Fast Claude adds to Claude Code's user settings file (~/.claude/settings.json): the
// fast picker rows, ANTHROPIC_BASE_URL pointing at the local proxy, and an apiKeyHelper that signs
// Claude Code in with the key from the environment. A marker under Fast Claude's home records what
// was added, so only that is ever changed or removed. No `vscode` import: the uninstall hook uses it.
import * as os from 'node:os';
import * as path from 'node:path';
import { errorCode, readFileIfExists, removePath, samePath, writeFileAtomic } from '../shim/fsUtil';
import { withDirLock } from '../shim/lock';
import { FAST_ROWS } from './rows';

export const BASE_URL_ENV = 'ANTHROPIC_BASE_URL';
/**
 * The apiKeyHelper prints the key from the environment, so the key itself is not written to the
 * settings file. Claude Code runs the line through the system shell: cmd on Windows, /bin/sh
 * elsewhere. With the variable unset both print nothing and succeed. On Windows the `if defined`
 * guard matters: a bare `echo %VAR%` prints the literal text when the variable is unset.
 */
const API_KEY_HELPER_WINDOWS = 'cmd /c if defined ANTHROPIC_API_KEY echo %ANTHROPIC_API_KEY%';
const API_KEY_HELPER_POSIX = `if [ -n "$ANTHROPIC_API_KEY" ]; then printf '%s\\n' "$ANTHROPIC_API_KEY"; fi`;
export function apiKeyHelperFor(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? API_KEY_HELPER_WINDOWS : API_KEY_HELPER_POSIX;
}
const MARKER_FILE = 'claude-code.json';

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/** What Fast Claude added to the settings file. */
interface Marker {
  schema: 1;
  /** The settings file that was changed. */
  file: string;
  /** The proxy address the file points at. */
  proxyUrl: string;
  /** Fast Claude added env.ANTHROPIC_BASE_URL (it was not there before). */
  baseUrl: boolean;
  /** The apiKeyHelper value Fast Claude added, if any. */
  apiKeyHelper?: string;
  /** Ids of the picker rows Fast Claude added. */
  rows: string[];
  /** The file did not exist before. */
  createdFile: boolean;
}

export type ClaudeCodeSettingsState =
  /** Nothing of Fast Claude's is in the file. */
  | 'off'
  /** The file points at the Fast Claude proxy. */
  | 'on'
  /** The file already sends Claude Code to another address; Fast Claude leaves it alone. */
  | 'blocked'
  /** The file cannot be read as JSON; Fast Claude leaves it alone. */
  | 'unreadable';

export interface ClaudeCodeSettingsStatus {
  state: ClaudeCodeSettingsState;
  file: string;
  /** The proxy address the file points at, when `on`. */
  proxyUrl?: string;
  /** How many of the fast rows are in the picker. */
  rows: number;
  /** 'helper': Fast Claude's apiKeyHelper is in place. 'other': the file has an apiKeyHelper of its own. */
  signIn: 'helper' | 'other' | 'none';
  problem?: string;
}

export interface ApplyOptions {
  /** Address of the local proxy. */
  proxyUrl: string;
  /** Add the apiKeyHelper (sensible only when ANTHROPIC_API_KEY is in the user's environment); false removes one Fast Claude added. */
  signIn: boolean;
}

/** A settings file Fast Claude will not change, with the reason worded for the user. */
export class ClaudeCodeSettingsError extends Error {
  constructor(
    readonly reason: 'blocked' | 'unreadable',
    message: string,
  ) {
    super(message);
    this.name = 'ClaudeCodeSettingsError';
  }
}

/** $CLAUDE_CONFIG_DIR/settings.json when that is set, else ~/.claude/settings.json. */
export function defaultClaudeSettingsFile(env: NodeJS.ProcessEnv = process.env, homeDir: string = os.homedir()): string {
  const configDir = env.CLAUDE_CONFIG_DIR?.trim();
  return path.join(configDir ? configDir : path.join(homeDir, '.claude'), 'settings.json');
}

export interface ClaudeCodeSettingsOptions {
  /** Fast Claude's data directory (holds the marker). */
  home: string;
  /** Claude Code's user settings file. */
  file?: string;
  /** Decides which shell the sign-in entry is written for. */
  platform?: NodeJS.Platform;
  /** The environment Claude Code is started with: an ANTHROPIC_BASE_URL there is respected like one in the file. */
  processEnv?: NodeJS.ProcessEnv;
}

export class ClaudeCodeSettings {
  readonly file: string;
  private readonly markerPath: string;
  /** Every VS Code window has its own instance of this class; the file and the marker are changed by one at a time. */
  private readonly lockDir: string;
  private readonly apiKeyHelper: string;
  private readonly processEnv: NodeJS.ProcessEnv;

  constructor(o: ClaudeCodeSettingsOptions) {
    this.file = o.file ?? defaultClaudeSettingsFile();
    this.processEnv = o.processEnv ?? process.env;
    this.markerPath = path.join(o.home, MARKER_FILE);
    this.lockDir = path.join(o.home, 'claude-code.lock');
    this.apiKeyHelper = apiKeyHelperFor(o.platform);
  }

  /** The settings file Fast Claude's entries are in and the proxy address it points at, while they are recorded. */
  async applied(): Promise<{ file: string; proxyUrl: string } | undefined> {
    const marker = await this.readMarker();
    return marker ? { file: marker.file, proxyUrl: marker.proxyUrl } : undefined;
  }

  async status(): Promise<ClaudeCodeSettingsStatus> {
    const marker = await this.readMarker();
    const file = marker?.file ?? this.file;
    let settings: Json;
    try {
      settings = (await this.read(file)).settings;
    } catch (err) {
      return { state: 'unreadable', file, rows: 0, signIn: 'none', problem: (err as Error).message };
    }
    const current = isObject(settings.env) ? settings.env[BASE_URL_ENV] : undefined;
    const ids = new Set(FAST_ROWS.map((r) => r.model));
    const rows = optionsOf(settings).filter((o) => isObject(o) && typeof o.model === 'string' && ids.has(o.model)).length;
    const ours = settings.apiKeyHelper === this.apiKeyHelper || (marker?.apiKeyHelper !== undefined && settings.apiKeyHelper === marker.apiKeyHelper);
    const signIn = settings.apiKeyHelper === undefined ? 'none' : ours ? 'helper' : 'other';
    if (marker && current === marker.proxyUrl) return { state: 'on', file, proxyUrl: marker.proxyUrl, rows, signIn };
    if (current !== undefined) {
      return { state: 'blocked', file, rows, signIn, problem: `${file} already sets ${BASE_URL_ENV} (${describeValue(current)}).` };
    }
    const fromEnv = this.envBaseUrlProblem();
    if (fromEnv) return { state: 'blocked', file, rows, signIn, problem: fromEnv };
    return { state: 'off', file, rows, signIn };
  }

  /** Claude Code already goes to another address through the environment: the file's entry would override it. */
  private envBaseUrlProblem(): string | undefined {
    const value = this.processEnv[BASE_URL_ENV]?.trim();
    return value ? ` is already set in your environment (${describeValue(value)}).` : undefined;
  }

  /**
   * Adds the rows, the proxy address and (with `signIn`) the apiKeyHelper. Keeps every other key, never
   * replaces a value Fast Claude did not add, and writes nothing when the file cannot be read as JSON.
   */
  apply(o: ApplyOptions): Promise<ClaudeCodeSettingsStatus> {
    return withDirLock(this.lockDir, () => this.applyLocked(o));
  }

  private async applyLocked(o: ApplyOptions): Promise<ClaudeCodeSettingsStatus> {
    let marker = await this.readMarker();
    if (marker && !samePath(marker.file, this.file)) {
      // CLAUDE_CONFIG_DIR changed: take the entries out of the old file first.
      await this.removeLocked();
      marker = undefined;
    }
    const { settings, exists } = await this.read(this.file);
    const before = JSON.stringify(settings);

    const env = settings.env === undefined ? {} : settings.env;
    if (!isObject(env)) throw new ClaudeCodeSettingsError('unreadable', `"env" in ${this.file} is not an object.`);
    const current = env[BASE_URL_ENV];
    const ownsUrl = marker !== undefined && marker.baseUrl && current === marker.proxyUrl;
    if (current !== undefined && current !== o.proxyUrl && !ownsUrl) {
      throw new ClaudeCodeSettingsError(
        'blocked',
        `${this.file} already sets ${BASE_URL_ENV} (${describeValue(current)}), so Claude Code sends its requests there. Fast Claude left the file unchanged. Remove that entry first if the fast models should be added.`,
      );
    }
    const fromEnv = current === undefined ? this.envBaseUrlProblem() : undefined;
    if (fromEnv) throw new ClaudeCodeSettingsError('blocked', `${fromEnv} Fast Claude left ${this.file} unchanged.`);
    const next: Marker = {
      schema: 1,
      file: this.file,
      proxyUrl: o.proxyUrl,
      baseUrl: current === undefined || ownsUrl,
      rows: [],
      createdFile: !exists || (marker?.createdFile ?? false),
    };
    env[BASE_URL_ENV] = o.proxyUrl;
    settings.env = env;

    const ownsHelper = marker?.apiKeyHelper !== undefined && settings.apiKeyHelper === marker.apiKeyHelper;
    if (o.signIn && (settings.apiKeyHelper === undefined || ownsHelper)) {
      settings.apiKeyHelper = this.apiKeyHelper;
      next.apiKeyHelper = this.apiKeyHelper;
    } else if (ownsHelper) {
      delete settings.apiKeyHelper;
    }

    const picker = settings.modelPicker === undefined ? {} : settings.modelPicker;
    if (!isObject(picker)) throw new ClaudeCodeSettingsError('unreadable', `"modelPicker" in ${this.file} is not an object.`);
    if (picker.options !== undefined && !Array.isArray(picker.options)) {
      throw new ClaudeCodeSettingsError('unreadable', `"modelPicker.options" in ${this.file} is not a list.`);
    }
    const owned = new Set(marker?.rows ?? []);
    const wanted = new Set(FAST_ROWS.map((r) => r.model));
    // Rows an earlier version added under ids that are no longer used.
    const options = (picker.options ?? []).filter((row) => !(isObject(row) && typeof row.model === 'string' && owned.has(row.model) && !wanted.has(row.model)));
    for (const row of FAST_ROWS) {
      const at = options.findIndex((existing) => isObject(existing) && existing.model === row.model);
      // A row with the same id that Fast Claude did not add stays as the user wrote it.
      if (at !== -1 && !owned.has(row.model)) continue;
      if (at === -1) options.push({ ...row });
      else options[at] = { ...row };
      next.rows.push(row.model);
    }
    picker.options = options;
    settings.modelPicker = picker;

    // The marker first: entries that no marker claims could never be removed again.
    await writeFileAtomic(this.markerPath, `${JSON.stringify(next)}\n`);
    if (JSON.stringify(settings) !== before || !exists) {
      try {
        await writeFileAtomic(this.file, `${JSON.stringify(settings, null, 2)}\n`);
      } catch (err) {
        if (marker) await writeFileAtomic(this.markerPath, `${JSON.stringify(marker)}\n`).catch(() => undefined);
        else await removePath(this.markerPath).catch(() => undefined);
        throw err;
      }
    }
    return this.status();
  }

  /**
   * Takes out what Fast Claude added and leaves everything else. Returns false when there was nothing
   * to remove. Throws, and keeps the marker for a later attempt, when the file cannot be read.
   */
  async remove(): Promise<boolean> {
    if (!(await this.readMarker())) return false;
    return withDirLock(this.lockDir, () => this.removeLocked());
  }

  private async removeLocked(): Promise<boolean> {
    const marker = await this.readMarker();
    if (!marker) return false;
    const { settings, exists } = await this.read(marker.file);
    if (exists) {
      const before = JSON.stringify(settings);
      if (isObject(settings.env) && marker.baseUrl && settings.env[BASE_URL_ENV] === marker.proxyUrl) {
        delete settings.env[BASE_URL_ENV];
        if (Object.keys(settings.env).length === 0) delete settings.env;
      }
      if (marker.apiKeyHelper !== undefined && settings.apiKeyHelper === marker.apiKeyHelper) delete settings.apiKeyHelper;
      const rows = new Set(marker.rows);
      if (isObject(settings.modelPicker) && Array.isArray(settings.modelPicker.options)) {
        const picker = settings.modelPicker;
        const kept = (picker.options as unknown[]).filter((row) => !(isObject(row) && typeof row.model === 'string' && rows.has(row.model)));
        if (kept.length > 0) picker.options = kept;
        else delete picker.options;
        if (Object.keys(picker).length === 0) delete settings.modelPicker;
      }
      // A default model that names a removed row would fail every new session.
      if (typeof settings.model === 'string' && rows.has(settings.model)) delete settings.model;
      if (marker.createdFile && Object.keys(settings).length === 0) await removePath(marker.file);
      else if (JSON.stringify(settings) !== before) await writeFileAtomic(marker.file, `${JSON.stringify(settings, null, 2)}\n`);
    }
    await removePath(this.markerPath);
    return true;
  }

  private async read(file: string): Promise<{ settings: Json; exists: boolean }> {
    let raw: string | undefined;
    try {
      raw = await readFileIfExists(file);
    } catch (err) {
      throw new ClaudeCodeSettingsError('unreadable', `${file} cannot be read (${errorCode(err) ?? (err as Error).message}).`);
    }
    const text = raw?.replace(/^\uFEFF/, '').trim() ?? '';
    if (text === '') return { settings: {}, exists: raw !== undefined };
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ClaudeCodeSettingsError('unreadable', `${file} is not valid JSON, so Fast Claude left it unchanged.`);
    }
    if (!isObject(parsed)) throw new ClaudeCodeSettingsError('unreadable', `${file} does not hold a JSON object, so Fast Claude left it unchanged.`);
    return { settings: parsed, exists: true };
  }

  private async readMarker(): Promise<Marker | undefined> {
    try {
      const raw = await readFileIfExists(this.markerPath);
      const m = raw === undefined ? undefined : (JSON.parse(raw) as Partial<Marker> | null);
      if (!m || m.schema !== 1 || typeof m.file !== 'string' || typeof m.proxyUrl !== 'string' || !Array.isArray(m.rows)) return undefined;
      return {
        schema: 1,
        file: m.file,
        proxyUrl: m.proxyUrl,
        baseUrl: m.baseUrl === true,
        ...(typeof m.apiKeyHelper === 'string' ? { apiKeyHelper: m.apiKeyHelper } : {}),
        rows: m.rows.filter((id): id is string => typeof id === 'string'),
        createdFile: m.createdFile === true,
      };
    } catch {
      return undefined;
    }
  }
}

function optionsOf(settings: Json): unknown[] {
  return isObject(settings.modelPicker) && Array.isArray(settings.modelPicker.options) ? settings.modelPicker.options : [];
}

/** A settings value for a message: the address without any credentials it may carry. */
function describeValue(value: unknown): string {
  if (typeof value !== 'string') return 'not a string';
  try {
    const url = new URL(value);
    return `${url.protocol}//${url.host}`;
  } catch {
    return 'not a URL';
  }
}
