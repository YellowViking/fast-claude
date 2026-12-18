// Installs, toggles and reports the Claude Agent SDK shim for VS Code's built-in Claude agent.
// VS Code-free: the extension passes appRoot/userDataPath/logsDir in.
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Logger } from '../log';
import { SDK_ROOT_ENV_VAR, ManualEnvVarSetupError, createDefaultUserEnvVar, type UserEnvVar } from './envVar';
import { pathExists, samePath } from './fsUtil';
import { pidAlive, withDirLock } from './lock';
import { defaultFastOpusHome } from './paths';
import { archiveSha256ForTarget, expandSdkUrl, readClaudeSdkProductInfo, type AgentSdkProductInfo } from './product';
import { computeSdkTarget } from './sdkTarget';
import { compareVersions, normalizeSdkSpec, resolveNpmSdk } from './npmRegistry';
import {
  ensureNpmSdkInStore,
  ensureSdkInStore,
  gcStore,
  isHealthySdkDir,
  npmMarkerKey,
  sdkEntryFor,
  storeDirFor,
  storeRootFor,
  type SdkSource,
} from './sdkStore';
import {
  INSTALL_RECORD_TTL_MS,
  SHIM_TEMPLATE,
  clearDisabled,
  disabledMarkerPath,
  generateShim,
  installKeyFor,
  installsPath,
  instanceFilePath,
  instanceKeyFor,
  isDisabled,
  loadedDirFor,
  mainPidFromEnv,
  markDisabled,
  pruneInstanceFastModes,
  readInstalls,
  readInstanceFastMode,
  readLastShimActivity,
  readLoaded,
  readShimConfig,
  readShimTemplate,
  shimConfigPath,
  shimEntryFor,
  shimRootFor,
  writeInstalls,
  writeInstanceFastMode,
  writeShimConfig,
  type InstallRecord,
  type LoadedRecord,
  type ShimActivity,
  type ShimConfig,
} from './shimFiles';

export type ShimState =
  | 'not-installed' // env var unset and no shim in use
  | 'pending-restart' // env var set (user scope) to our shim root but this VS Code process doesn't have it yet
  | 'active' // process.env.VSCODE_AGENT_HOST_CLAUDE_SDK_ROOT === our shim root
  | 'disabled-pending-restart' // env var removed but this process still has it
  | 'foreign-override' // env var set to some other path (a VS Code developer's override) - never touch
  | 'error';

export interface ShimStatus {
  state: ShimState;
  platformSupported: boolean;
  /** Fast mode as the agent host of this VS Code instance applies it to new sessions. */
  fastMode: boolean;
  /** The SDK version VS Code ships (product.json). */
  expectedSdkVersion?: string;
  /** SDK version registered for this VS Code instance (installation and user data dir): what its agent host loads at its next start. */
  shimSdkVersion?: string;
  /**
   * SDK version the running agent host of this VS Code instance has loaded through the shim. It keeps
   * that copy until it exits (VS Code quits, or the agent host is restarted), whatever any window
   * registers meanwhile. Absent while the agent host has not loaded the shim (or loaded one from
   * before Fast Claude recorded this).
   */
  loadedSdkVersion?: string;
  /** Process id of that agent host. */
  loadedPid?: number;
  /** fastOpus.claudeAgent.sdkVersion as the shim was generated for ("latest" or a version). Absent: the version VS Code ships. */
  wantedSdkVersion?: string;
  /** ISO time npm was last asked for wantedSdkVersion. */
  sdkCheckedAt?: string;
  /** shimSdkVersion is newer than the one VS Code ships, on purpose (it came from npm). */
  sdkChosen?: boolean;
  sdkTarget?: string;
  shimRoot: string;
  /** Parsed from the shim.log tail. */
  lastActivity?: ShimActivity;
  /**
   * agenthost.log of the current VS Code session mentions the shim root, or the shim logged
   * activity after that log was created. Undefined when no logsDir/agenthost.log is known.
   */
  agentHostConfirmed?: boolean;
  /** Set by enable/repair/ensureUpToDate: where the SDK copy came from ('store' = it was already there). */
  lastSdkSource?: SdkSource;
  /** Human-readable. */
  problems: string[];
}

export interface ClaudeAgentShimManagerOptions {
  log: Logger;
  /** vscode.env.appRoot (has product.json). */
  appRoot: string;
  /** VS Code user data dir (the parent of User/). */
  userDataPath: string;
  /** VS Code logs dir for this session, or any directory below it (agenthost.log is searched upwards). */
  logsDir?: string;
  /** Default: %LOCALAPPDATA%/fast-opus on Windows, ~/.local/share/fast-opus elsewhere. */
  home?: string;
  envVar?: UserEnvVar;
  processEnv?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  extensionVersion: string;
  /** For tests; defaults to the current host (mirrors VS Code's target computation). */
  sdkTarget?: string | null;
  /** Executable of this VS Code installation (default process.execPath); with userDataPath it keys the install registry. */
  execPath?: string;
  /**
   * Main process of this VS Code instance, which is also the parent of its agent host. Default:
   * VSCODE_PID of processEnv, else the parent of this process (an extension host is its child).
   */
  mainPid?: number;
  /** For tests. */
  isAlive?: (pid: number) => boolean;
  lockStaleMs?: number;
  now?: () => number;
}

export interface ShimOperationOptions {
  /**
   * fastOpus.claudeAgent.fastMode. Used whenever the shim config is (re)written, so a regenerated
   * config never turns fast mode on against the setting. Without it the previous config's value is
   * kept, and with no readable config fast mode stays off (enable() defaults to on).
   */
  fastMode?: boolean;
  /**
   * fastOpus.claudeAgent.sdkVersion: "latest" (the newest release, which the extension asks for by
   * default), a release version, or '' for the version VS Code ships.
   * A newer version than VS Code's comes from npm; anything else leaves VS Code's version in use.
   * Without it the value the shim was last generated for is kept.
   */
  sdkVersion?: string;
}

interface SdkPlan {
  product: AgentSdkProductInfo;
  target: string;
  sha256: string;
  url: string;
}

/** The copy of a version chosen with fastOpus.claudeAgent.sdkVersion, or why there is none. */
interface SdkChoice {
  copy?: { dir: string; version: string; marker: string; source: SdkSource };
  /** Why the wanted version could not be fetched. */
  note?: string;
  /** Set when npm was asked. */
  checkedAt?: string;
}

/** A recorded install refreshes its timestamp at most this often (installs.json is otherwise rewritten on every start). */
const SEEN_REFRESH_MS = 7 * 24 * 60 * 60_000;
/**
 * "latest" is looked up on npm at most this often, so that VS Code's start does not depend on the
 * registry. Shorter than a day: a VS Code that is started once a day then finds a lookup due at
 * every start, and one that keeps running has the newest release ready for its next start.
 */
export const LATEST_CHECK_MS = 6 * 60 * 60_000;
/** After a failed lookup or download, the next try. */
export const LOOKUP_RETRY_MS = 60 * 60_000;
/** The config lock is held for a few file writes; a holder that is silent this long is stuck or gone. */
const CONFIG_LOCK_STALE_MS = 10_000;
/** A loaded record from another machine (a shared home directory) counts as in use for this long: its process cannot be checked. */
const REMOTE_LOADED_TTL_MS = 30 * 24 * 60 * 60_000;

export class ClaudeAgentShimManager {
  readonly shimRoot: string;
  private readonly home: string;
  private readonly log: Logger;
  private readonly envVar: UserEnvVar;
  private readonly processEnv: NodeJS.ProcessEnv;
  private readonly fetchImpl: typeof fetch;
  private readonly target: string | undefined;
  /** Key of this VS Code instance's record in installs.json: installation and user data dir. */
  private readonly recordKey: string;
  /** The key Fast Claude used before records were kept per user data dir. */
  private readonly legacyKey: string;
  /** Main process of this VS Code instance: the same for all its windows, another one after a restart. */
  readonly mainPid: number;
  private readonly isAlive: (pid: number) => boolean;
  private readonly generatedBy: string;
  private readonly now: () => number;
  /** Long operations (store population, generation, GC), one at a time per manager. */
  private queue: Promise<unknown> = Promise.resolve();
  /** Writes of fast-opus-shim.json, so a toggle never waits behind a download. */
  private configQueue: Promise<unknown> = Promise.resolve();
  private readonly inflight = new Set<AbortController>();
  /**
   * The latest fastMode asked for in this window; wins over values captured before a long operation.
   * Other windows and VS Code instances have their own manager: what they need to know is on disk
   * (the disabled marker, this instance's fast mode file, installs.json under the store lock).
   */
  private desiredFastMode: boolean | undefined;

  constructor(private readonly opts: ClaudeAgentShimManagerOptions) {
    this.log = opts.log;
    this.home = opts.home ?? defaultFastOpusHome();
    this.shimRoot = shimRootFor(this.home);
    this.envVar = opts.envVar ?? createDefaultUserEnvVar();
    this.processEnv = opts.processEnv ?? process.env;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.target = opts.sdkTarget === null ? undefined : (opts.sdkTarget ?? computeSdkTarget());
    const execPath = opts.execPath ?? process.execPath;
    this.recordKey = instanceKeyFor(execPath, opts.userDataPath);
    this.legacyKey = installKeyFor(execPath);
    this.mainPid = opts.mainPid ?? mainPidFromEnv(this.processEnv) ?? process.ppid;
    this.isAlive = opts.isAlive ?? pidAlive;
    this.generatedBy = `fast-opus@${opts.extensionVersion}`;
    this.now = opts.now ?? Date.now;
  }

  async status(): Promise<ShimStatus> {
    return this.computeStatus([]);
  }

  /**
   * Changes whenever a window of this or another VS Code instance changed something status() reads
   * from disk (Enable, Disable, a toggle, a regenerated shim, an agent host that started). Cheap: no
   * process is started, unlike reading the user environment for status().
   */
  async changeStamp(): Promise<string> {
    const files = [
      shimConfigPath(this.shimRoot),
      installsPath(this.shimRoot),
      disabledMarkerPath(this.home),
      instanceFilePath(this.shimRoot, this.recordKey),
      loadedDirFor(this.shimRoot),
    ];
    const stamps = await Promise.all(files.map((file) => fsp.stat(file).then((st) => `${st.mtimeMs}:${st.size}`, () => '-')));
    return stamps.join('|');
  }

  /** Ensure SDK in store -> generate shim -> set the user env var. Throws on failure or foreign override. */
  enable(progress?: (msg: string) => void, token?: AbortSignal, options: ShimOperationOptions = {}): Promise<ShimStatus> {
    return this.runExclusive(token, async (signal) => {
      const userValue = await this.envVar.get(SDK_ROOT_ENV_VAR);
      const procValue = this.processEnv[SDK_ROOT_ENV_VAR];
      const foreign = [userValue, procValue].find((v) => v && !this.isOurs(v));
      if (foreign) {
        throw new Error(`${SDK_ROOT_ENV_VAR} is already set to ${foreign} (a developer override). Fast Claude will not replace it; remove it yourself first if you want the Fast Claude shim.`);
      }
      const plan = await this.plan();
      this.desiredFastMode = options.fastMode ?? true;
      // Enable is the one thing that ends a Disable, in whichever window either was run.
      await clearDisabled(this.home);
      const source = await this.refreshStoreAndShim(plan, progress, signal, { regenerate: true, fastMode: true, sdkVersion: options.sdkVersion });
      signal.throwIfAborted();
      const extra: string[] = [];
      if (!userValue || !this.isOurs(userValue)) {
        progress?.(`Setting the user environment variable ${SDK_ROOT_ENV_VAR}...`);
        try {
          await this.envVar.set(SDK_ROOT_ENV_VAR, this.shimRoot);
          this.log.info(`[shim] set user env var ${SDK_ROOT_ENV_VAR}=${this.shimRoot}`);
        } catch (err) {
          if (!(err instanceof ManualEnvVarSetupError)) throw err;
          extra.push(err.instructions);
        }
      }
      return this.computeStatus(extra, source);
    });
  }

  /**
   * fastMode=false immediately (not queued behind a download), abort any running setup or update,
   * then unset the env var only if it points at our shim root.
   *
   * Other windows and VS Code instances cannot be aborted from here, and one of them may be in the
   * middle of regenerating the config with fast mode on. The marker written first stops them: the
   * shim itself treats it as "off", and every writer of "fastMode": true checks for it.
   */
  async disable(): Promise<ShimStatus> {
    for (const controller of this.inflight) controller.abort(new Error('Fast mode for the Claude agent was disabled.'));
    this.desiredFastMode = false;
    await markDisabled(this.home, this.now());
    await this.syncFastMode();
    return this.serialize(async () => {
      // Again, in case an aborted operation rewrote the config while unwinding.
      await this.syncFastMode();
      const extra: string[] = [];
      const userValue = await this.envVar.get(SDK_ROOT_ENV_VAR);
      const procValue = this.processEnv[SDK_ROOT_ENV_VAR];
      // macOS/Linux: the persistent value may be invisible to us (launchctl, a shell profile), so
      // always hand out the manual removal step while this process still loads our shim.
      const manualStore = this.envVar.automatic === false;
      if ((userValue && this.isOurs(userValue)) || (manualStore && procValue && this.isOurs(procValue))) {
        try {
          await this.envVar.unset(SDK_ROOT_ENV_VAR);
          this.log.info(`[shim] removed user env var ${SDK_ROOT_ENV_VAR}`);
        } catch (err) {
          if (!(err instanceof ManualEnvVarSetupError)) throw err;
          extra.push(err.instructions);
        }
      }
      return this.computeStatus(extra);
    });
  }

  /**
   * Live toggle: the shim reads this instance's fast mode file and fast-opus-shim.json on every
   * query()/startup(). Not queued behind long operations, and remembered so that a shim regenerated
   * meanwhile uses it. No-op when no shim exists; after Disable (in any window) fast mode stays off
   * until Enable.
   */
  setFastMode(on: boolean): Promise<void> {
    this.desiredFastMode = on;
    return this.syncFastMode();
  }

  /** Re-verify the store (markers and files), re-populate if needed (asking npm again for a chosen version), regenerate the shim. */
  repair(progress?: (msg: string) => void, token?: AbortSignal, options: ShimOperationOptions = {}): Promise<ShimStatus> {
    return this.runExclusive(token, async (signal) => {
      const plan = await this.plan();
      if (options.fastMode !== undefined) this.desiredFastMode = options.fastMode;
      const source = await this.refreshStoreAndShim(plan, progress, signal, { regenerate: true, sdkVersion: options.sdkVersion });
      return this.computeStatus([], source);
    });
  }

  /**
   * On activation, when fastOpus.claudeAgent.sdkVersion changes and whenever upkeepDue() says so, when
   * installed: if the SDK version to use (the one in product.json, or a newer one the setting asks
   * for) differs from the one registered for this installation (or the shim/store is damaged, or an
   * older Fast Claude generated it), fetch it and regenerate. Takes effect at the next agent host
   * start. Also GCs unreferenced store versions.
   */
  ensureUpToDate(progress?: (msg: string) => void, token?: AbortSignal, options: ShimOperationOptions = {}): Promise<ShimStatus> {
    return this.runExclusive(token, async (signal) => {
      const userValue = await this.envVar.get(SDK_ROOT_ENV_VAR).catch(() => undefined);
      const procValue = this.processEnv[SDK_ROOT_ENV_VAR];
      const installed = (userValue && this.isOurs(userValue)) || (procValue && this.isOurs(procValue));
      if (!installed) return this.computeStatus([]);
      const plan = await this.plan();
      if (options.fastMode !== undefined) this.desiredFastMode = options.fastMode;
      const source = await this.refreshStoreAndShim(plan, progress, signal, { regenerate: false, sdkVersion: options.sdkVersion });
      return this.computeStatus([], source);
    });
  }

  /**
   * Whether ensureUpToDate() has work for this VS Code instance right now: an npm lookup that is due
   * ("latest" is looked up every LATEST_CHECK_MS, a failed one again after LOOKUP_RETRY_MS), another
   * sdkVersion setting, or an SDK copy that is no longer in place. For a timer in a VS Code that
   * keeps running: a few file reads and no process, unlike ensureUpToDate(), which reads the user
   * environment first. False while this instance has no record; activation takes care of that.
   */
  async upkeepDue(options: ShimOperationOptions = {}): Promise<boolean> {
    try {
      const registered = (await readInstalls(this.shimRoot))[this.recordKey];
      if (!registered) return false;
      return !(await this.recordIsCurrent(registered, normalizeSdkSpec(options.sdkVersion ?? registered.wanted), await this.plan()));
    } catch (err) {
      this.log.trace(`[shim] could not tell whether an SDK lookup is due: ${(err as Error).message}`);
      return false;
    }
  }

  /** The running agent host of this VS Code instance and the SDK version it loaded through the shim. No process is started. */
  async loadedAgentHost(): Promise<{ pid: number; sdkVersion: string } | undefined> {
    const loaded = await this.loadedHere();
    return loaded ? { pid: loaded.pid, sdkVersion: loaded.sdkVersion } : undefined;
  }

  /**
   * After a restart of the agent host was requested: the new process, once it has imported the shim.
   * Undefined when none did within `timeoutMs`. `previousPid` is the agent host from before the
   * request; it may live a moment longer, and between the two nothing has the SDK loaded.
   */
  async agentHostAfterRestart(previousPid: number | undefined, timeoutMs: number, pollMs = 500): Promise<{ pid: number; sdkVersion: string } | undefined> {
    for (let waited = 0; ; waited += pollMs) {
      const loaded = await this.loadedAgentHost();
      if (loaded && loaded.pid !== previousPid) return loaded;
      if (waited >= timeoutMs) return undefined;
      await sleep(pollMs);
    }
  }

  // ---------------------------------------------------------------------------------------

  /**
   * Under the cross-process store lock: populate the store if needed, regenerate the shim when asked
   * to or when it is out of date for this installation, then GC. Returns the store source when the
   * store was checked.
   */
  private refreshStoreAndShim(
    plan: SdkPlan,
    progress: ((msg: string) => void) | undefined,
    signal: AbortSignal,
    o: { regenerate: boolean; fastMode?: boolean; sdkVersion?: string },
  ): Promise<SdkSource | undefined> {
    return withDirLock(
      path.join(this.home, 'store.lock'),
      async () => {
        const previous = await readShimConfig(this.shimRoot);
        const installs = await readInstalls(this.shimRoot);
        const registered = installs[this.recordKey];
        const mine = this.recordOf(installs, previous);
        const wanted = normalizeSdkSpec(o.sdkVersion ?? mine?.wanted);
        const template = await readShimTemplate(this.shimRoot);
        const upToDate =
          !o.regenerate &&
          previous !== undefined &&
          previous.generatedBy === this.generatedBy &&
          // The same Fast Claude version may still have written an older sdk.mjs (a development build).
          template === SHIM_TEMPLATE &&
          registered !== undefined &&
          (await this.recordIsCurrent(registered, wanted, plan));
        let source: SdkSource | undefined;
        if (!upToDate) {
          if (!o.regenerate) {
            this.log.info(
              `[shim] updating shim: VS Code ships SDK ${plan.product.version}${wanted ? `, the setting asks for ${wanted}` : ''}, ` +
                (registered ? `this VS Code has ${registered.sdkVersion} registered` : 'this VS Code is not registered yet') +
                (previous && previous.generatedBy !== this.generatedBy ? ` (generated by ${previous.generatedBy || 'unknown'})` : '') +
                (template !== undefined && template !== SHIM_TEMPLATE ? ` (shim revision ${template}, current ${SHIM_TEMPLATE})` : ''),
            );
          }
          // VS Code's own version is always there: it is what the shim falls back to.
          const store = await this.ensureStore(plan, progress, signal);
          signal.throwIfAborted();
          const choice = await this.chooseSdk(plan, wanted, mine, progress, signal);
          const sdk = choice.copy ?? { dir: store.dir, version: plan.product.version, source: store.source };
          source = sdk.source;
          signal.throwIfAborted();
          progress?.('Generating the Claude Agent SDK shim...');
          // The setting (or the latest toggle) decides; never a silent default of "on". Without either,
          // what this instance last asked for, then the shared value.
          const asked = this.desiredFastMode ?? o.fastMode;
          const fastMode = asked ?? (await readInstanceFastMode(this.shimRoot, this.recordKey)) ?? previous?.fastMode ?? false;
          // The record an older Fast Claude kept for this instance under the installation alone.
          const legacy = installs[this.legacyKey];
          const dropKeys = legacy !== undefined && this.isOwnLegacyRecord(legacy) ? [this.legacyKey] : [];
          await this.updateConfig(async () => {
            await generateShim({
              home: this.home,
              shimRoot: this.shimRoot,
              sdkRoot: sdk.dir,
              sdkVersion: sdk.version,
              extensionVersion: this.opts.extensionVersion,
              // Never "on" after Disable, also not for the moment until applyFastMode below.
              fastMode: fastMode && !(await isDisabled(this.home)),
              target: plan.target,
              storeRoot: storeRootFor(this.home),
              installKey: this.recordKey,
              dropKeys,
              ...(choice.copy ? { fallbackSdkRoot: store.dir } : {}),
              install: {
                ...(choice.copy ? { marker: choice.copy.marker } : {}),
                ...(wanted ? { wanted } : {}),
                ...(choice.note ? { note: choice.note } : {}),
                ...(choice.checkedAt ? { checkedAt: choice.checkedAt } : {}),
                sha256: plan.sha256,
                shippedVersion: plan.product.version,
                vscodeCacheRoot: this.vscodeCacheRoot(),
                appRoot: this.opts.appRoot,
              },
              installs,
              now: this.now,
            });
            await this.applyFastMode(fastMode, asked !== undefined);
          });
          // A toggle during a long download wins over the value captured above.
          if (this.desiredFastMode !== undefined && this.desiredFastMode !== fastMode) await this.syncFastMode();
        } else if (this.now() - Date.parse(registered.seenAt) > SEEN_REFRESH_MS) {
          await writeInstalls(this.shimRoot, { ...installs, [this.recordKey]: { ...registered, seenAt: new Date(this.now()).toISOString() } });
        }
        await this.gc(plan, [previous?.sdkVersion, mine?.sdkVersion]);
        return source;
      },
      {
        signal,
        log: this.log,
        onWait: () => progress?.('Waiting for another VS Code window to finish updating the Claude Agent SDK...'),
        ...(this.opts.lockStaleMs !== undefined ? { staleMs: this.opts.lockStaleMs } : {}),
      },
    );
  }

  private vscodeCacheRoot(): string {
    return path.join(this.opts.userDataPath, 'agent-host', 'sdk-cache', 'claude');
  }

  /** A record keyed by the installation alone belongs to this instance when it names this user data dir (or none). */
  private isOwnLegacyRecord(record: InstallRecord): boolean {
    return record.vscodeCacheRoot === undefined || samePath(record.vscodeCacheRoot, this.vscodeCacheRoot());
  }

  /** This instance's record; before it has one, what the shim falls back to for it. */
  private recordOf(installs: Record<string, InstallRecord>, config: ShimConfig | undefined): InstallRecord | undefined {
    const own = installs[this.recordKey];
    if (own) return own;
    const legacy = installs[this.legacyKey];
    return legacy !== undefined && this.isOwnLegacyRecord(legacy) ? legacy : legacyRecord(config);
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Queued, abortable by disable(), and linked to the caller's signal. */
  private runExclusive<T>(signal: AbortSignal | undefined, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    return this.serialize(async () => {
      const controller = new AbortController();
      const onAbort = (): void => controller.abort(signal?.reason);
      if (signal?.aborted) controller.abort(signal.reason);
      else signal?.addEventListener('abort', onAbort, { once: true });
      this.inflight.add(controller);
      try {
        return await fn(controller.signal);
      } finally {
        this.inflight.delete(controller);
        signal?.removeEventListener('abort', onAbort);
      }
    });
  }

  private inConfigQueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.configQueue.then(fn, fn);
    this.configQueue = run.catch(() => undefined);
    return run;
  }

  /**
   * For whatever reads fast-opus-shim.json and writes it back. In this window's config queue, and
   * under a lock of its own between windows: a toggle in one window must not write back the config
   * it read just before another window regenerated it. Held for a few file writes only, so a toggle
   * still never waits behind a download (that is the store lock).
   */
  private updateConfig<T>(fn: () => Promise<T>): Promise<T> {
    return this.inConfigQueue(() =>
      withDirLock(path.join(this.home, 'config.lock'), fn, { pollMs: 20, heartbeatMs: 2_000, staleMs: CONFIG_LOCK_STALE_MS, isAlive: this.isAlive }),
    );
  }

  /** Writes the latest desired fastMode (in the config queue, so the last request always wins). */
  private syncFastMode(): Promise<void> {
    if (this.desiredFastMode === undefined) return this.inConfigQueue(async () => undefined);
    return this.updateConfig(async () => {
      if (this.desiredFastMode !== undefined) await this.applyFastMode(this.desiredFastMode, true);
    });
  }

  private isOurs(value: string): boolean {
    return samePath(value, this.shimRoot);
  }

  private async plan(): Promise<SdkPlan> {
    if (!this.target) throw new Error(`The Claude agent SDK has no build for this platform (${process.platform}/${process.arch}).`);
    const product = await readClaudeSdkProductInfo(this.opts.appRoot);
    const sha256 = archiveSha256ForTarget(product, this.target);
    return { product, target: this.target, sha256, url: expandSdkUrl(product.urlTemplate, this.target) };
  }

  private ensureStore(plan: SdkPlan, progress: ((msg: string) => void) | undefined, signal: AbortSignal) {
    return ensureSdkInStore({
      home: this.home,
      userDataPath: this.opts.userDataPath,
      version: plan.product.version,
      target: plan.target,
      sha256: plan.sha256,
      url: plan.url,
      fetchImpl: this.fetchImpl,
      log: this.log,
      progress,
      signal,
    });
  }

  /** Whether this installation's record is what `wanted` and product.json ask for, with its files in place and no npm lookup due. */
  private async recordIsCurrent(mine: InstallRecord, wanted: string, plan: SdkPlan): Promise<boolean> {
    if ((mine.wanted ?? '') !== wanted) return false;
    const shipped = plan.product.version;
    // Also heals a record an older Fast Claude rewrote without this field (the shim uses it for
    // VS Code instances that have no record of their own).
    if (mine.shippedVersion !== shipped) return false;
    if (mine.marker !== undefined) {
      if (compareVersions(mine.sdkVersion, shipped) <= 0) return false;
      if (!(await isHealthySdkDir(mine.sdkPath, mine.marker, plan.target))) return false;
      if (!(await isHealthySdkDir(storeDirFor(this.home, shipped, plan.target), plan.sha256, plan.target))) return false;
    } else if (mine.sdkVersion !== shipped || !(await isHealthySdkDir(mine.sdkPath, plan.sha256, plan.target))) {
      return false;
    }
    if (wanted === '') return true;
    if (wanted !== 'latest') {
      // Nothing to ask npm: VS Code ships at least this version, or the copy is in place.
      if (compareVersions(wanted, shipped) <= 0 || (mine.marker !== undefined && mine.sdkVersion === wanted)) return true;
    }
    const last = mine.checkedAt ? Date.parse(mine.checkedAt) : Number.NaN;
    const age = this.now() - last;
    return age >= 0 && age <= (mine.note ? LOOKUP_RETRY_MS : LATEST_CHECK_MS);
  }

  /**
   * The store copy of the version fastOpus.claudeAgent.sdkVersion asks for, when it is newer than the
   * one VS Code ships. Never throws for a registry or download problem: the copy already in place is
   * kept, or VS Code's version is used and the reason is noted.
   */
  private async chooseSdk(
    plan: SdkPlan,
    wanted: string,
    mine: InstallRecord | undefined,
    progress: ((msg: string) => void) | undefined,
    signal: AbortSignal,
  ): Promise<SdkChoice> {
    const shipped = plan.product.version;
    if (wanted === '' || (wanted !== 'latest' && compareVersions(wanted, shipped) <= 0)) return {};
    const checkedAt = new Date(this.now()).toISOString();
    try {
      progress?.(`Looking up Claude Agent SDK ${wanted} on npm...`);
      const release = await resolveNpmSdk(wanted, plan.target, this.fetchImpl, signal);
      if (compareVersions(release.version, shipped) <= 0) return { checkedAt };
      const store = await ensureNpmSdkInStore({
        home: this.home,
        target: plan.target,
        release,
        fetchImpl: this.fetchImpl,
        log: this.log,
        progress,
        signal,
      });
      return { copy: { dir: store.dir, version: release.version, marker: npmMarkerKey(release), source: store.source }, checkedAt };
    } catch (err) {
      if (signal.aborted) throw err;
      const reason = err instanceof Error ? err.message : String(err);
      if (
        mine?.marker !== undefined &&
        mine.wanted === wanted &&
        compareVersions(mine.sdkVersion, shipped) > 0 &&
        (await isHealthySdkDir(mine.sdkPath, mine.marker, plan.target))
      ) {
        this.log.warn(`[shim] keeping Claude Agent SDK ${mine.sdkVersion}; the lookup of ${wanted} failed: ${reason}`);
        return { copy: { dir: mine.sdkPath, version: mine.sdkVersion, marker: mine.marker, source: 'store' }, checkedAt };
      }
      this.log.warn(`[shim] Claude Agent SDK ${wanted} is not available, using VS Code's ${shipped}: ${reason}`);
      return {
        note:
          `Claude Agent SDK ${wanted} (setting fastOpus.claudeAgent.sdkVersion) could not be fetched from npm: ${reason}. ` +
          `The Claude agent uses VS Code's own ${shipped} until it can; Fast Claude tries again later, or run Repair.`,
        checkedAt,
      };
    }
  }

  /**
   * Keeps the version VS Code ships, the one this instance chose, the versions in use before this run
   * (this instance's previous one and the shim's default), every version another recently seen VS Code
   * instance registered, and every version a running agent host has loaded: each VS Code instance has
   * its own agent host, which keeps spawning the claude binary of the copy it imported until it exits.
   */
  private async gc(plan: SdkPlan, previousVersions: ReadonlyArray<string | undefined>): Promise<void> {
    try {
      const keep = new Set([plan.product.version]);
      for (const v of previousVersions) if (v) keep.add(v);
      const installs = await readInstalls(this.shimRoot);
      for (const record of Object.values(installs)) {
        if (this.now() - Date.parse(record.seenAt) <= INSTALL_RECORD_TTL_MS) keep.add(record.sdkVersion);
      }
      await pruneInstanceFastModes(this.shimRoot, new Set([this.recordKey, ...Object.keys(installs)]));
      for (const loaded of await readLoaded(this.shimRoot)) {
        if (this.loadedInUse(loaded)) keep.add(loaded.sdkVersion);
        // Its process is gone without removing it (VS Code ends the agent host without an exit event).
        else await fsp.rm(loaded.file, { force: true }).catch(() => undefined);
      }
      await gcStore(this.home, keep, this.log, 2, this.now());
    } catch (err) {
      this.log.warn(`[shim] SDK store cleanup failed: ${(err as Error).message}`);
    }
  }

  private loadedInUse(loaded: LoadedRecord): boolean {
    if (loaded.host !== undefined && loaded.host !== os.hostname()) {
      const age = this.now() - Date.parse(loaded.at);
      return !(age > REMOTE_LOADED_TTL_MS);
    }
    // Process ids are reused. An agent host cannot outlive the main process of its VS Code, so a
    // record whose main process is gone is stale even when its own pid names a process again.
    return this.isAlive(loaded.pid) && (loaded.mainPid === undefined || this.isAlive(loaded.mainPid));
  }

  /** What the running agent host of this VS Code instance has loaded: the newest record of a live child of the same main process. */
  private async loadedHere(): Promise<LoadedRecord | undefined> {
    let found: LoadedRecord | undefined;
    for (const loaded of await readLoaded(this.shimRoot)) {
      if (loaded.mainPid !== this.mainPid && loaded.ppid !== this.mainPid) continue;
      if (loaded.host !== undefined && loaded.host !== os.hostname()) continue;
      if (!this.loadedInUse(loaded)) continue;
      if (!found || Date.parse(loaded.at) > Date.parse(found.at)) found = loaded;
    }
    return found;
  }

  /**
   * Fast mode for this VS Code instance. `own`: record it as what this instance asked for, in its
   * own file, which its agent host prefers; instances with other settings keep theirs. The shared
   * config follows too: it is what instances without a file, and shims loaded before that file
   * existed, go by.
   *
   * After Disable the shared value is never "on". Disable writes its marker first and the config
   * second, without a lock; so having written "on", look for the marker once more and take it back.
   * Whichever way the two interleave, the config ends up off.
   */
  private async applyFastMode(on: boolean, own: boolean): Promise<void> {
    if (!(await readShimConfig(this.shimRoot))) {
      this.log.trace(`[shim] setFastMode(${on}): no shim config, nothing to do`);
      return;
    }
    if (own && (await readInstanceFastMode(this.shimRoot, this.recordKey)) !== on) {
      await writeInstanceFastMode(this.shimRoot, this.recordKey, on);
      this.log.info(`[shim] fastMode=${on} for this VS Code instance`);
    }
    const shared = on && !(await isDisabled(this.home));
    await this.writeSharedFastMode(shared);
    if (shared && (await isDisabled(this.home))) await this.writeSharedFastMode(false);
  }

  private async writeSharedFastMode(on: boolean): Promise<void> {
    // Read right before the write: another window may have regenerated the config meanwhile.
    const config = await readShimConfig(this.shimRoot);
    if (!config || config.fastMode === on) return;
    await writeShimConfig(this.shimRoot, { ...config, fastMode: on });
    this.log.info(`[shim] fastMode=${on}`);
  }

  private async computeStatus(extraProblems: string[], lastSdkSource?: SdkSource): Promise<ShimStatus> {
    const problems: string[] = [];
    let expectedSdkVersion: string | undefined;
    let expectedSha: string | undefined;
    try {
      const plan = await this.plan();
      expectedSdkVersion = plan.product.version;
      expectedSha = plan.sha256;
    } catch (err) {
      problems.push((err as Error).message);
    }

    let userValue: string | undefined;
    let envError = false;
    try {
      userValue = await this.envVar.get(SDK_ROOT_ENV_VAR);
    } catch (err) {
      envError = true;
      problems.push(`Could not read the user environment variable ${SDK_ROOT_ENV_VAR}: ${(err as Error).message}`);
    }
    const procValue = this.processEnv[SDK_ROOT_ENV_VAR] || undefined;
    const config = await readShimConfig(this.shimRoot);
    const record = this.recordOf(await readInstalls(this.shimRoot), config);
    const loaded = await this.loadedHere();
    const fastMode =
      config !== undefined && !(await isDisabled(this.home)) && ((await readInstanceFastMode(this.shimRoot, this.recordKey)) ?? config.fastMode);

    // A version newer than VS Code's, put there on purpose: not a mismatch.
    const chosen = record?.marker !== undefined && (expectedSdkVersion === undefined || compareVersions(record.sdkVersion, expectedSdkVersion) > 0);

    let state: ShimState;
    if ((userValue && !this.isOurs(userValue)) || (procValue && !this.isOurs(procValue))) {
      state = 'foreign-override';
      problems.push(`${SDK_ROOT_ENV_VAR} points at ${userValue && !this.isOurs(userValue) ? userValue : procValue}, not the Fast Claude shim. Fast Claude leaves it alone.`);
    } else if (envError) {
      state = 'error';
    } else if (procValue) {
      // Without an automatic setter (macOS, Linux) the persistent value may not be visible to us
      // (a shell profile, or launchctl failing), so a process that has it counts as active.
      state = userValue || this.envVar.automatic === false ? 'active' : 'disabled-pending-restart';
    } else {
      state = userValue ? 'pending-restart' : 'not-installed';
    }

    if (state === 'active' || state === 'pending-restart') {
      const shimOk = await pathExists(shimEntryFor(this.shimRoot));
      const realOk = config !== undefined && record !== undefined && record.sdkPath !== '' && (await pathExists(sdkEntryFor(record.sdkPath)));
      if (!shimOk || !realOk) {
        state = 'error';
        problems.push('The Fast Claude shim files are missing or damaged, so the Claude agent cannot load its SDK. Run "Fast Claude: Repair Claude Agent Shim".');
      } else if (expectedSdkVersion && record && !chosen && record.sdkVersion !== expectedSdkVersion) {
        problems.push(`VS Code expects Claude Agent SDK ${expectedSdkVersion} but the shim uses ${record.sdkVersion}. Run Repair (or reload) to update; it applies once the agent host restarts.`);
      } else if (expectedSha && record && !(await isHealthySdkDir(record.sdkPath, record.marker ?? expectedSha, this.target))) {
        problems.push('The Claude Agent SDK copy used by the shim failed verification (marker, sdk.mjs or the claude binary is missing). Run Repair.');
      }
      if (record?.note) problems.push(record.note);
    }

    // shim.log is shared by every VS Code instance; show what this instance's agent host did.
    const lastActivity = await readLastShimActivity(this.shimRoot, loaded?.pid);
    return {
      state,
      platformSupported: this.target !== undefined && this.envVar.automatic !== false,
      fastMode,
      ...(expectedSdkVersion ? { expectedSdkVersion } : {}),
      ...(record?.sdkVersion ? { shimSdkVersion: record.sdkVersion } : {}),
      ...(loaded ? { loadedSdkVersion: loaded.sdkVersion, loadedPid: loaded.pid } : {}),
      ...(record?.wanted ? { wantedSdkVersion: record.wanted } : {}),
      ...(record?.wanted && record.checkedAt ? { sdkCheckedAt: record.checkedAt } : {}),
      ...(chosen ? { sdkChosen: true } : {}),
      ...(this.target ? { sdkTarget: this.target } : {}),
      shimRoot: this.shimRoot,
      ...(lastActivity ? { lastActivity } : {}),
      ...(await this.agentHostConfirmed(lastActivity)),
      ...(lastSdkSource ? { lastSdkSource } : {}),
      problems: [...problems, ...extraProblems],
    };
  }

  private async agentHostConfirmed(lastActivity: ShimActivity | undefined): Promise<{ agentHostConfirmed?: boolean }> {
    const logFile = await findAgentHostLog(this.opts.logsDir);
    if (!logFile) return {};
    try {
      const st = await fsp.stat(logFile);
      const fh = await fsp.open(logFile, 'r');
      let text: string;
      try {
        const len = Math.min(st.size, 8 * 1024 * 1024);
        const buf = Buffer.alloc(len);
        await fh.read(buf, 0, len, 0);
        text = buf.toString('utf8');
      } finally {
        await fh.close();
      }
      const haystack = process.platform === 'win32' ? text.toLowerCase() : text;
      const needle = process.platform === 'win32' ? this.shimRoot.toLowerCase() : this.shimRoot;
      if (haystack.includes(needle)) return { agentHostConfirmed: true };
      // VS Code imports the env-var SDK root without logging it, so fall back to shim activity
      // recorded after this session's agent host log was created.
      const sessionStart = st.birthtimeMs || st.ctimeMs;
      if (lastActivity && Date.parse(lastActivity.at) >= sessionStart) return { agentHostConfirmed: true };
      return { agentHostConfirmed: false };
    } catch {
      return {};
    }
  }
}

/** Shims generated before installs.json existed record a single SDK in fast-opus-shim.json. */
function legacyRecord(config: ShimConfig | undefined): InstallRecord | undefined {
  return config && config.sdkPath ? { sdkVersion: config.sdkVersion, sdkPath: config.sdkPath, seenAt: new Date(0).toISOString() } : undefined;
}

/** agenthost.log in `start` or one of its ancestors (so context.logUri can be passed directly). */
async function findAgentHostLog(start: string | undefined): Promise<string | undefined> {
  if (!start) return undefined;
  let dir = path.resolve(start);
  for (let i = 0; i < 5; i++) {
    const candidate = path.join(dir, 'agenthost.log');
    if (await pathExists(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}
