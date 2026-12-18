// Installs, toggles and reports the Claude Agent SDK shim for VS Code's built-in Claude agent.
// VS Code-free: the extension passes appRoot/userDataPath/logsDir in.
import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import type { Logger } from '../log';
import { SDK_ROOT_ENV_VAR, ManualEnvVarSetupError, createDefaultUserEnvVar, type UserEnvVar } from './envVar';
import { pathExists, samePath } from './fsUtil';
import { withDirLock } from './lock';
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
  generateShim,
  installKeyFor,
  readInstalls,
  readLastShimActivity,
  readShimConfig,
  shimEntryFor,
  shimRootFor,
  writeInstalls,
  writeShimConfig,
  type InstallRecord,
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
  fastMode: boolean;
  /** The SDK version VS Code ships (product.json). */
  expectedSdkVersion?: string;
  /** SDK version registered for this VS Code installation. */
  shimSdkVersion?: string;
  /** fastOpus.claudeAgent.sdkVersion as the shim was generated for ("latest" or a version). Absent: the version VS Code ships. */
  wantedSdkVersion?: string;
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
  /** Executable of this VS Code installation (default process.execPath); keys the install registry. */
  execPath?: string;
  /** For tests. */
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
   * fastOpus.claudeAgent.sdkVersion: '' for the version VS Code ships, "latest", or a release version.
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
/** "latest" is looked up on npm at most this often, so that VS Code's start does not depend on the registry. */
export const LATEST_CHECK_MS = 24 * 60 * 60_000;
/** After a failed lookup or download, the next try. */
export const LOOKUP_RETRY_MS = 60 * 60_000;

export class ClaudeAgentShimManager {
  readonly shimRoot: string;
  private readonly home: string;
  private readonly log: Logger;
  private readonly envVar: UserEnvVar;
  private readonly processEnv: NodeJS.ProcessEnv;
  private readonly fetchImpl: typeof fetch;
  private readonly target: string | undefined;
  private readonly installKey: string;
  private readonly generatedBy: string;
  private readonly now: () => number;
  /** Long operations (store population, generation, GC), one at a time per manager. */
  private queue: Promise<unknown> = Promise.resolve();
  /** Writes of fast-opus-shim.json, so a toggle never waits behind a download. */
  private configQueue: Promise<unknown> = Promise.resolve();
  private readonly inflight = new Set<AbortController>();
  /** The latest fastMode asked for in this session; wins over values captured before a long operation. */
  private desiredFastMode: boolean | undefined;

  constructor(private readonly opts: ClaudeAgentShimManagerOptions) {
    this.log = opts.log;
    this.home = opts.home ?? defaultFastOpusHome();
    this.shimRoot = shimRootFor(this.home);
    this.envVar = opts.envVar ?? createDefaultUserEnvVar();
    this.processEnv = opts.processEnv ?? process.env;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.target = opts.sdkTarget === null ? undefined : (opts.sdkTarget ?? computeSdkTarget());
    this.installKey = installKeyFor(opts.execPath ?? process.execPath);
    this.generatedBy = `fast-opus@${opts.extensionVersion}`;
    this.now = opts.now ?? Date.now;
  }

  async status(): Promise<ShimStatus> {
    return this.computeStatus([]);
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
   */
  async disable(): Promise<ShimStatus> {
    for (const controller of this.inflight) controller.abort(new Error('Fast mode for the Claude agent was disabled.'));
    this.desiredFastMode = false;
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
   * Live toggle: the shim reads fast-opus-shim.json on every query()/startup(). Not queued behind long
   * operations, and remembered so that a shim regenerated meanwhile uses it. No-op when no shim exists.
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
   * On activation and when fastOpus.claudeAgent.sdkVersion changes, when installed: if the SDK version
   * to use (the one in product.json, or a newer one the setting asks for) differs from the one
   * registered for this installation (or the shim/store is damaged, or an older Fast Claude generated
   * it), fetch it and regenerate. Takes effect at the next agent host start. Also GCs unreferenced
   * store versions.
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
        const mine = installs[this.installKey] ?? legacyRecord(previous);
        const wanted = normalizeSdkSpec(o.sdkVersion ?? mine?.wanted);
        const upToDate =
          !o.regenerate &&
          previous !== undefined &&
          previous.generatedBy === this.generatedBy &&
          mine !== undefined &&
          installs[this.installKey] !== undefined &&
          (await pathExists(shimEntryFor(this.shimRoot))) &&
          (await this.recordIsCurrent(mine, wanted, plan));
        let source: SdkSource | undefined;
        if (!upToDate) {
          if (!o.regenerate) {
            this.log.info(
              `[shim] updating shim: VS Code ships SDK ${plan.product.version}${wanted ? `, the setting asks for ${wanted}` : ''}, ` +
                `this installation has ${mine?.sdkVersion || '(none)'}` +
                (previous && previous.generatedBy !== this.generatedBy ? ` (generated by ${previous.generatedBy || 'unknown'})` : ''),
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
          // The setting (or the latest toggle) decides; never a silent default of "on".
          const fastMode = this.desiredFastMode ?? o.fastMode ?? previous?.fastMode ?? false;
          await this.inConfigQueue(() =>
            generateShim({
              shimRoot: this.shimRoot,
              sdkRoot: sdk.dir,
              sdkVersion: sdk.version,
              extensionVersion: this.opts.extensionVersion,
              fastMode,
              target: plan.target,
              storeRoot: storeRootFor(this.home),
              installKey: this.installKey,
              ...(choice.copy ? { fallbackSdkRoot: store.dir } : {}),
              install: {
                ...(choice.copy ? { marker: choice.copy.marker } : {}),
                ...(wanted ? { wanted } : {}),
                ...(choice.note ? { note: choice.note } : {}),
                ...(choice.checkedAt ? { checkedAt: choice.checkedAt } : {}),
                sha256: plan.sha256,
                vscodeCacheRoot: path.join(this.opts.userDataPath, 'agent-host', 'sdk-cache', 'claude'),
                appRoot: this.opts.appRoot,
              },
              installs,
              now: this.now,
            }),
          );
          // A toggle during a long download wins over the value captured above.
          if (this.desiredFastMode !== undefined && this.desiredFastMode !== fastMode) await this.syncFastMode();
        } else if (this.now() - Date.parse(installs[this.installKey].seenAt) > SEEN_REFRESH_MS) {
          await writeInstalls(this.shimRoot, { ...installs, [this.installKey]: { ...installs[this.installKey], seenAt: new Date(this.now()).toISOString() } });
        }
        await this.gc(plan, [previous?.sdkVersion, mine?.sdkVersion]);
        return source;
      },
      { signal, log: this.log, ...(this.opts.lockStaleMs !== undefined ? { staleMs: this.opts.lockStaleMs } : {}) },
    );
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

  /** Writes the latest desired fastMode (in the config queue, so the last request always wins). */
  private syncFastMode(): Promise<void> {
    return this.inConfigQueue(async () => {
      if (this.desiredFastMode !== undefined) await this.writeFastMode(this.desiredFastMode);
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
   * Keeps the version VS Code ships, the one this installation chose, the versions in use before this run (this
   * installation's previous one and the shim's default: a running agent host may still spawn their
   * binaries), and every version another recently seen installation registered.
   */
  private async gc(plan: SdkPlan, previousVersions: ReadonlyArray<string | undefined>): Promise<void> {
    try {
      const keep = new Set([plan.product.version]);
      for (const v of previousVersions) if (v) keep.add(v);
      for (const record of Object.values(await readInstalls(this.shimRoot))) {
        if (this.now() - Date.parse(record.seenAt) <= INSTALL_RECORD_TTL_MS) keep.add(record.sdkVersion);
      }
      await gcStore(this.home, keep, this.log, 2, this.now());
    } catch (err) {
      this.log.warn(`[shim] SDK store cleanup failed: ${(err as Error).message}`);
    }
  }

  private async writeFastMode(on: boolean): Promise<void> {
    const config = await readShimConfig(this.shimRoot);
    if (!config) {
      this.log.trace(`[shim] setFastMode(${on}): no shim config, nothing to do`);
      return;
    }
    if (config.fastMode === on) return;
    const next: ShimConfig = { ...config, fastMode: on };
    await writeShimConfig(this.shimRoot, next);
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
    const record = (await readInstalls(this.shimRoot))[this.installKey] ?? legacyRecord(config);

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
        problems.push(`VS Code expects Claude Agent SDK ${expectedSdkVersion} but the shim uses ${record.sdkVersion}. Run Repair (or reload) to update; it applies after a full VS Code restart.`);
      } else if (expectedSha && record && !(await isHealthySdkDir(record.sdkPath, record.marker ?? expectedSha, this.target))) {
        problems.push('The Claude Agent SDK copy used by the shim failed verification (marker, sdk.mjs or the claude binary is missing). Run Repair.');
      }
      if (record?.note) problems.push(record.note);
    }

    const lastActivity = await readLastShimActivity(this.shimRoot);
    return {
      state,
      platformSupported: this.target !== undefined && this.envVar.automatic !== false,
      fastMode: config?.fastMode ?? false,
      ...(expectedSdkVersion ? { expectedSdkVersion } : {}),
      ...(record?.sdkVersion ? { shimSdkVersion: record.sdkVersion } : {}),
      ...(record?.wanted ? { wantedSdkVersion: record.wanted } : {}),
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
