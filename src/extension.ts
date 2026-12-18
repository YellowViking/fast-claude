// Fast Claude entry point: wires the Copilot provider, the Claude agent shim manager, the status bar
// and commands, and returns the public API.
import * as path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import * as vscode from 'vscode';
import { createFastOpusApi, type FastOpusApi } from './api';
import { ClaudeCodeFastModels } from './claudeCode/fastModels';
import { FastProxy } from './claudeCode/proxy';
import { ClaudeCodeSettings } from './claudeCode/settings';
import { offerSdkRestart } from './agentHostRestart';
import { API_KEY_SECRET, COMMANDS, registerCommands, type CommandHost } from './commands';
import {
  CONFIG_SECTION,
  PROVIDER_SETTING_KEYS,
  SETTINGS,
  baseUrlProblem,
  readClaudeAgentFastMode,
  readClaudeAgentSdkVersion,
  readProviderConfig,
} from './config';
import { countClaudeUsage, defaultClaudeProjectsDir } from './claudeUsage';
import { createFileCostStore } from './costStoreFile';
import { CostTracker } from './costTracker';
import { describeError, type Logger } from './log';
import { createOutputLogger } from './outputLog';
import { hasOnboardingWork, planOnboarding } from './onboarding';
import { registerFastOpusProvider, type ProviderHandle } from './provider';
import { DEFAULT_BASE_URL } from './provider/types';
import {
  ApiKeyEnv,
  ClaudeAgentShimManager,
  claimOnce,
  createDefaultUserEnvVar,
  defaultFastOpusHome,
  releaseClaim,
  type ShimStatus,
  type UserEnvVar,
} from './shim';
import { FastOpusStatusBar } from './statusBar';
import { describeClaudeCodeFastModels, sdkWaitingForAgentHost } from './statusText';
import { userDataPathFromGlobalStorage } from './hostPaths';

/**
 * Extension tests (ExtensionMode.Test) must never read or write the real user environment or the
 * real %LOCALAPPDATA%/fast-opus, so they get an in-memory env var store.
 */
function createMemoryUserEnvVar(): UserEnvVar {
  const values = new Map<string, string>();
  return {
    automatic: true,
    get: async (name) => values.get(name),
    set: async (name, value) => {
      values.set(name, value);
    },
    unset: async (name) => {
      values.delete(name);
    },
  };
}

/** Background SDK downloads give up after this long (they are retried at the next start or check). */
const BACKGROUND_UPKEEP_TIMEOUT_MS = 30 * 60_000;
/**
 * How often a window asks whether the Claude Agent SDK needs upkeep while VS Code keeps running. The
 * question costs a few file reads; npm is asked only when the shim manager says a lookup is due.
 */
const SDK_CHECK_MS = 15 * 60_000;
/** After upkeep that failed outright (not a lookup npm did not answer: the manager retries those), the next try. */
const SDK_CHECK_RETRY_MS = 60 * 60_000;
/** Window focus re-reads the shim status (shim.log, env var) at most this often. */
const FOCUS_REFRESH_MS = 30_000;
/** A focused window looks for new usage in Claude Code's session logs this often. */
const COST_SCAN_MS = 60_000;
/**
 * How often a window checks that the proxy Claude Code's settings file points at is being served,
 * and whether another window or VS Code instance changed the Claude agent shim.
 */
const PROXY_CHECK_MS = 10_000;
/** globalState flag: the one-time offer to run Set Up was shown. */
const SETUP_OFFERED_KEY = 'fastOpus.setupOffered';
/**
 * Every window gets the same events (a changed setting, a busy proxy port). The window the user is
 * in acts and reports first; the others wait this long.
 */
const UNFOCUSED_HEAD_START_MS = 1_500;
/** Windows that start together offer the setup once; a VS Code with other user data started later may offer it too. */
const SETUP_OFFER_CLAIM_MS = 10 * 60_000;
/** Long enough for every window to finish handling one setting change. */
const SDK_CHANGE_CLAIM_MS = 30_000;
/** A proxy problem that persists is reported again at most this often (by a window opened later). */
const PROXY_PROBLEM_CLAIM_MS = 60 * 60_000;

class FastOpusController implements CommandHost, vscode.Disposable {
  readonly provider: ProviderHandle;
  readonly cost: CostTracker;
  readonly shim: ClaudeAgentShimManager;
  readonly keyEnv: ApiKeyEnv;
  readonly claudeCode: ClaudeCodeFastModels;
  private readonly proxy: FastProxy;
  private readonly proxyTimer: NodeJS.Timeout;
  /** The proxy problem this window has seen (and one window has reported). */
  private proxyProblem: string | undefined;
  /** Fast Claude's data directory, shared by every window and VS Code installation of this user. */
  private readonly home: string;
  /** shim.changeStamp() as of the last status read. */
  private shimStamp: string | undefined;
  private readonly statusBar: FastOpusStatusBar;
  private readonly disposables: vscode.Disposable[] = [];
  /** Aborted on deactivate, so a background download does not outlive the extension host. */
  private readonly lifetime = new AbortController();
  private shimStatusInFlight: Promise<ShimStatus> | undefined;
  private lastShimStatus: ShimStatus | undefined;
  private lastShimStatusAt = 0;
  private readonly claudeProjectsDir: string;
  private costScanInFlight: Promise<void> | undefined;
  private readonly costScanTimer: NodeJS.Timeout;
  private readonly sdkCheckTimer: NodeJS.Timeout;
  private sdkCheckInFlight = false;
  private sdkCheckNotBefore = 0;
  /** restartClaim() of the agent host restart this window last offered, or found offered by another window. */
  private restartOffered: string | undefined;

  constructor(
    readonly context: vscode.ExtensionContext,
    readonly channel: vscode.LogOutputChannel,
    readonly log: Logger,
  ) {
    const config = (): vscode.WorkspaceConfiguration => vscode.workspace.getConfiguration(CONFIG_SECTION);

    // Extension tests keep all files under the extension's global storage and never read the real ~/.claude.
    const testMode = context.extensionMode === vscode.ExtensionMode.Test;
    const home = testMode ? path.join(context.globalStorageUri.fsPath, 'test-home') : defaultFastOpusHome();
    this.home = home;
    this.claudeProjectsDir = testMode ? path.join(home, 'claude-projects') : defaultClaudeProjectsDir();

    this.cost = new CostTracker(
      createFileCostStore(path.join(home, 'cost.json')),
      () => this.statusBar.render(),
      (err) => log.warn(`Could not update the estimated cost: ${describeError(err)}`),
    );

    this.provider = registerFastOpusProvider({
      log,
      credentials: { getStoredApiKey: () => Promise.resolve(context.secrets.get(API_KEY_SECRET)) },
      getConfig: () => readProviderConfig(config()),
      onRequest: (info) => void this.cost.record('copilot', info),
    });

    const envVar = testMode ? createMemoryUserEnvVar() : createDefaultUserEnvVar();
    const extensionVersion = String((context.extension.packageJSON as { version?: unknown }).version ?? '0.0.0');
    this.shim = new ClaudeAgentShimManager({
      log,
      appRoot: vscode.env.appRoot,
      userDataPath: userDataPathFromGlobalStorage(context.globalStorageUri.fsPath),
      logsDir: context.logUri.fsPath,
      extensionVersion,
      home,
      envVar,
    });
    this.keyEnv = new ApiKeyEnv(home, envVar);

    // Claude Code's requests go to the public API, as they did before the proxy was put in between.
    this.proxy = new FastProxy({ getUpstream: () => DEFAULT_BASE_URL, log, version: extensionVersion });
    this.claudeCode = new ClaudeCodeFastModels({
      // Extension tests use a settings file of their own and a free port, never ~/.claude or the real port.
      settings: new ClaudeCodeSettings(testMode ? { home, file: path.join(home, 'claude', 'settings.json'), processEnv: {} } : { home }),
      proxy: this.proxy,
      log,
      ...(testMode ? { ports: [0] } : {}),
    });
    // Also takes the port over when the VS Code window that served it has closed.
    this.proxyTimer = setInterval(() => {
      void this.checkClaudeCodeProxy();
      void this.followOtherWindows();
    }, PROXY_CHECK_MS);
    this.proxyTimer.unref();

    this.statusBar = new FastOpusStatusBar(
      {
        getSpeedState: () => this.provider.getSpeedState(),
        getLastRequestInfo: () => this.provider.getLastRequestInfo(),
        getCostSummary: () => this.cost.summary(),
      },
      COMMANDS.showStatus,
    );
    this.disposables.push(
      this.provider,
      this.statusBar,
      this.provider.onDidChangeSpeedState(() => this.statusBar.render()),
      context.secrets.onDidChange((e) => {
        // Another key may belong to an account with fast mode or spare capacity: clear the sticky state.
        if (e.key === API_KEY_SECRET) this.provider.refresh('credentials');
      }),
      vscode.workspace.onDidChangeConfiguration((e) => this.onConfigChanged(e)),
      vscode.window.onDidChangeWindowState((e) => {
        if (!e.focused) return;
        this.statusBar.render();
        void this.refreshCost();
        // Agent sessions write shim.log in another process; re-read it so the tooltip is not stale.
        if (Date.now() - this.lastShimStatusAt > FOCUS_REFRESH_MS) {
          void this.refreshShimStatus().then(
            (status) => this.offerLoadedSdk(status),
            (err) => this.log.warn(`Shim status refresh failed: ${describeError(err)}`),
          );
        } else {
          void this.followOtherWindows();
          void this.offerLoadedSdk(this.lastShimStatus);
        }
      }),
      ...registerCommands(this),
    );
    this.costScanTimer = setInterval(() => {
      if (vscode.window.state.focused) void this.refreshCost();
    }, COST_SCAN_MS);
    this.costScanTimer.unref();
    this.sdkCheckTimer = setInterval(() => void this.keepSdkCurrent(), SDK_CHECK_MS);
    this.sdkCheckTimer.unref();

    const problem = baseUrlProblem(config());
    if (problem) log.warn(problem);
  }

  /** Background upkeep after activation. Never throws. */
  async startBackgroundTasks(): Promise<void> {
    void this.refreshCost();
    // First: Claude Code cannot reach the API until the proxy its settings file names is up.
    void this.checkClaudeCodeProxy();
    try {
      const status = await this.refreshShimStatus();
      // 'error' is included on purpose: missing or damaged shim/store files leave the Claude agent
      // unable to load its SDK, and ensureUpToDate rebuilds them (it checks the env var itself).
      if (status.state === 'active' || status.state === 'pending-restart' || status.state === 'error') {
        const fastMode = (): boolean => readClaudeAgentFastMode(vscode.workspace.getConfiguration(CONFIG_SECTION));
        const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(BACKGROUND_UPKEEP_TIMEOUT_MS)]);
        try {
          await this.shim.ensureUpToDate((msg) => this.log.info(`[shim] ${msg}`), signal, {
            fastMode: fastMode(),
            sdkVersion: readClaudeAgentSdkVersion(vscode.workspace.getConfiguration(CONFIG_SECTION)),
          });
        } finally {
          // After upkeep, so a regenerated config always ends up matching the setting.
          await this.shim.setFastMode(fastMode());
        }
        // The agent host may have started before a newer SDK was fetched.
        void this.offerLoadedSdk(await this.refreshShimStatus());
      }
    } catch (err) {
      if (this.lifetime.signal.aborted) return;
      this.log.error('Claude agent shim upkeep failed', err);
    }
    void this.offerSetupOnce();
  }

  /**
   * While VS Code keeps running: looks for a newer Claude Agent SDK when a lookup is due (and repairs
   * a copy that went missing), the same upkeep as at activation. Every window has this timer; the
   * store lock lets one do the work and the others then find nothing due. Never throws.
   */
  private async keepSdkCurrent(): Promise<void> {
    if (this.sdkCheckInFlight || Date.now() < this.sdkCheckNotBefore) return;
    const state = this.lastShimStatus?.state;
    if (state !== 'active' && state !== 'pending-restart' && state !== 'error') return;
    this.sdkCheckInFlight = true;
    try {
      const read = (): { fastMode: boolean; sdkVersion: string } => {
        const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
        return { fastMode: readClaudeAgentFastMode(config), sdkVersion: readClaudeAgentSdkVersion(config) };
      };
      if (await this.shim.upkeepDue(read())) {
        const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(BACKGROUND_UPKEEP_TIMEOUT_MS)]);
        try {
          await this.shim.ensureUpToDate((msg) => this.log.info(`[shim] ${msg}`), signal, read());
        } finally {
          await this.shim.setFastMode(read().fastMode);
        }
        await this.refreshShimStatus();
      }
      // Not awaited: the notification stays open until the user answers it.
      void this.offerLoadedSdk(this.lastShimStatus);
    } catch (err) {
      if (this.lifetime.signal.aborted) return;
      this.sdkCheckNotBefore = Date.now() + SDK_CHECK_RETRY_MS;
      this.log.error('Claude Agent SDK upkeep failed', err);
    } finally {
      this.sdkCheckInFlight = false;
    }
  }

  /**
   * One claim per agent host process. New SDK releases come out on most days: a VS Code that keeps
   * running is asked once, and again only after its agent host did restart.
   */
  private restartClaim(status: ShimStatus): string {
    return `sdk-restart-${this.shim.mainPid}-${status.loadedPid ?? 'none'}`;
  }

  /**
   * When a newer SDK is set up than the running agent host has loaded: offers to restart the agent
   * host, in the window the user is in, once for all windows of this VS Code. Never throws.
   */
  private async offerLoadedSdk(status: ShimStatus | undefined): Promise<void> {
    try {
      if (!status || !sdkWaitingForAgentHost(status) || !vscode.window.state.focused) return;
      const claim = this.restartClaim(status);
      if (this.restartOffered === claim) return;
      this.restartOffered = claim;
      if (!(await claimOnce(this.home, claim))) return;
      await offerSdkRestart(this, status);
    } catch (err) {
      this.log.warn(`Could not offer to load the new Claude Agent SDK: ${describeError(err)}`);
    }
  }

  /**
   * Keeps the proxy up while Claude Code's settings file points at it. When the proxy cannot start,
   * Claude Code cannot reach the API at all, so that is reported once, with the repair. Never throws.
   */
  private async checkClaudeCodeProxy(): Promise<void> {
    try {
      const state = await this.claudeCode.reconcile();
      if (state?.kind !== 'port-busy' && state?.kind !== 'error') {
        const solved = this.proxyProblem;
        this.proxyProblem = undefined;
        if (solved !== undefined) await releaseClaim(this.home, solved).catch(() => undefined);
        return;
      }
      const problem = `proxy-${state.kind}-${state.url}`;
      if (this.proxyProblem === problem) return;
      this.proxyProblem = problem;
      // Every window tries the same port and finds the same problem: one of them reports it.
      if (!(await this.announceOnce(problem, PROXY_PROBLEM_CLAIM_MS))) return;
      const choice = await vscode.window.showWarningMessage(`Fast Claude, Claude Code: ${describeClaudeCodeFastModels(await this.claudeCode.status())}`, 'Repair');
      if (choice === 'Repair') await vscode.commands.executeCommand(COMMANDS.claudeCodeEnable);
    } catch (err) {
      this.log.warn(`Could not check the Claude Code proxy: ${describeError(err)}`);
    }
  }

  /** Once per user: a notification whose button runs the one-step setup. Never throws. */
  private async offerSetupOnce(): Promise<void> {
    try {
      if (this.context.extensionMode === vscode.ExtensionMode.Test || this.context.globalState.get(SETUP_OFFERED_KEY)) return;
      const [shim, keyEnv, key, claudeCode] = await Promise.all([
        this.refreshShimStatus(),
        this.keyEnv.status(),
        this.context.secrets.get(API_KEY_SECRET),
        this.claudeCode.status(),
      ]);
      if (!hasOnboardingWork(planOnboarding({ hasStoredKey: key !== undefined, keyEnv, shim, claudeCode: claudeCode.settings }))) return;
      await this.context.globalState.update(SETUP_OFFERED_KEY, true);
      // Windows that start together (a restored session) all get here before that flag reaches them.
      if (!(await this.announceOnce('setup-offered', SETUP_OFFER_CLAIM_MS))) return;
      const choice = await vscode.window.showInformationMessage(
        "Fast Claude: set up your API key, VS Code's Claude agent and Claude Code in one step?",
        'Set Up',
      );
      if (choice === 'Set Up') await vscode.commands.executeCommand(COMMANDS.setup);
    } catch (err) {
      this.log.warn(`Could not offer the setup: ${describeError(err)}`);
    }
  }

  /**
   * True in one window only, and in the one the user is in when there is one. For what every window
   * finds out at the same time but the user should be told once. `ttlMs`: after that long it may be
   * told again.
   */
  private async announceOnce(name: string, ttlMs?: number): Promise<boolean> {
    try {
      if (!vscode.window.state.focused) await sleep(UNFOCUSED_HEAD_START_MS);
      return await claimOnce(this.home, name, ttlMs === undefined ? {} : { ttlMs });
    } catch (err) {
      // Rather told in two windows than in none.
      this.log.warn(`Could not coordinate with other VS Code windows: ${describeError(err)}`);
      return true;
    }
  }

  /**
   * Shows what another window or VS Code instance did to the Claude agent shim (Enable, Disable, a
   * toggle, an update) in this window's status bar too. Never throws.
   */
  private async followOtherWindows(): Promise<void> {
    try {
      if (this.shimStatusInFlight || (await this.shim.changeStamp()) === this.shimStamp) return;
      await this.refreshShimStatus();
    } catch (err) {
      this.log.warn(`Shim status refresh failed: ${describeError(err)}`);
    }
  }

  refreshShimStatus(): Promise<ShimStatus> {
    // Coalesce: status() may spawn PowerShell to read the user environment.
    this.shimStatusInFlight ??= this.readShimStatus().finally(() => {
      this.shimStatusInFlight = undefined;
    });
    return this.shimStatusInFlight;
  }

  private async readShimStatus(): Promise<ShimStatus> {
    // Taken first: a change during the read is then seen as one at the next look.
    const stamp = await this.shim.changeStamp().catch(() => undefined);
    const status = await this.shim.status();
    if (this.lastShimStatus?.state !== status.state) this.log.info(`Claude agent shim state: ${status.state}`);
    this.lastShimStatus = status;
    this.lastShimStatusAt = Date.now();
    this.shimStamp = stamp;
    this.statusBar.setShimStatus(status);
    return status;
  }

  /** Loads the shared totals and counts fast-mode usage Claude Code logged since the last look. Never rejects. */
  refreshCost(): Promise<void> {
    this.costScanInFlight ??= countClaudeUsage(this.cost, this.claudeProjectsDir)
      .then((counted) => {
        if (counted > 0) this.log.trace(`Counted ${counted} fast-mode request(s) from Claude Code's session logs.`);
      })
      .finally(() => {
        this.costScanInFlight = undefined;
      });
    return this.costScanInFlight;
  }

  private onConfigChanged(e: vscode.ConfigurationChangeEvent): void {
    const affects = (key: string): boolean => e.affectsConfiguration(`${CONFIG_SECTION}.${key}`);
    if (PROVIDER_SETTING_KEYS.some(affects)) {
      const problem = baseUrlProblem(vscode.workspace.getConfiguration(CONFIG_SECTION));
      if (problem) this.log.warn(problem);
      this.provider.refresh('config');
      this.statusBar.render();
    }
    if (affects(SETTINGS.claudeAgentFastMode)) void this.applyClaudeAgentFastMode();
    if (affects(SETTINGS.claudeAgentSdkVersion)) void this.applyClaudeAgentSdkVersion();
  }

  /**
   * Fetches the SDK version the setting now asks for and regenerates the shim. Every window of this
   * VS Code gets the event; the store lock lets one of them do the work, and the others then find it
   * done. The window the user is in goes first and shows the progress and the result, with the
   * button that loads the version (a restart of the agent host).
   */
  private async applyClaudeAgentSdkVersion(): Promise<void> {
    try {
      const before = await this.refreshShimStatus();
      if (before.state !== 'active' && before.state !== 'pending-restart' && before.state !== 'error') return;
      const read = (): { fastMode: boolean; sdkVersion: string } => {
        const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
        return { fastMode: readClaudeAgentFastMode(config), sdkVersion: readClaudeAgentSdkVersion(config) };
      };
      const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(BACKGROUND_UPKEEP_TIMEOUT_MS)]);
      let result: ShimStatus;
      try {
        if (vscode.window.state.focused) {
          result = await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: 'Fast Claude: Claude Agent SDK' },
            (progress) => this.shim.ensureUpToDate((message) => progress.report({ message }), signal, read()),
          );
        } else {
          await sleep(UNFOCUSED_HEAD_START_MS, undefined, { signal });
          result = await this.shim.ensureUpToDate((message) => this.log.info(`[shim] ${message}`), signal, read());
        }
      } finally {
        await this.shim.setFastMode(read().fastMode);
      }
      const status = await this.refreshShimStatus();
      const problem = status.problems.join('\n\n');
      const changed = status.shimSdkVersion !== before.shimSdkVersion;
      // Nothing to tell: the same version as before, and this window did not regenerate the shim or found no problem.
      if (!changed && (result.lastSdkSource === undefined || !problem)) return;
      // Told once, whichever window did the work. Other VS Code instances have their own setting.
      const claim = `sdk-${this.shim.mainPid}-${before.shimSdkVersion ?? 'none'}-${status.shimSdkVersion ?? 'none'}`;
      if (!(await this.announceOnce(claim, SDK_CHANGE_CLAIM_MS))) return;
      if (!changed) {
        void vscode.window.showWarningMessage(`Fast Claude: ${problem}`);
        return;
      }
      if (status.state === 'active' && status.loadedSdkVersion !== undefined && status.loadedSdkVersion === status.shimSdkVersion) {
        // Back to the version the running agent host has: nothing to load.
        void vscode.window.showInformationMessage(`Fast Claude: the Claude agent stays on Claude Agent SDK ${status.loadedSdkVersion}.${problem ? ` ${problem}` : ''}`);
        return;
      }
      // Said here; the periodic check does not offer the same restart again.
      this.restartOffered = this.restartClaim(status);
      await claimOnce(this.home, this.restartOffered).catch(() => undefined);
      await offerSdkRestart(this, status, problem);
    } catch (err) {
      if (this.lifetime.signal.aborted) return;
      this.log.error('Could not apply fastOpus.claudeAgent.sdkVersion to the shim', err);
    }
  }

  private async applyClaudeAgentFastMode(): Promise<void> {
    try {
      const status = await this.refreshShimStatus();
      // After "Disable", the shim stays loaded until restart; the setting must not switch it back on.
      if (status.state !== 'active' && status.state !== 'pending-restart' && status.state !== 'error') return;
      await this.shim.setFastMode(readClaudeAgentFastMode(vscode.workspace.getConfiguration(CONFIG_SECTION)));
      await this.refreshShimStatus();
    } catch (err) {
      this.log.error('Could not apply fastOpus.claudeAgent.fastMode to the shim', err);
    }
  }

  dispose(): void {
    this.lifetime.abort(new Error('Fast Claude is shutting down.'));
    clearInterval(this.costScanTimer);
    clearInterval(this.sdkCheckTimer);
    clearInterval(this.proxyTimer);
    this.proxy.dispose();
    for (const d of this.disposables.splice(0).reverse()) {
      try {
        d.dispose();
      } catch (err) {
        this.log.warn(`Dispose failed: ${describeError(err)}`);
      }
    }
  }
}

export function activate(context: vscode.ExtensionContext): FastOpusApi {
  const channel = vscode.window.createOutputChannel('Fast Claude', { log: true });
  context.subscriptions.push(channel);
  const log = createOutputLogger(channel);
  log.info(`Fast Claude ${String((context.extension.packageJSON as { version?: unknown }).version)} activating (VS Code ${vscode.version}).`);

  const controller = new FastOpusController(context, channel, log);
  context.subscriptions.push(controller);
  // All windows of one VS Code share this process, its agent host, and so the SDK copy that is loaded.
  log.info(`VS Code main process ${controller.shim.mainPid}.`);
  void controller.startBackgroundTasks();

  return createFastOpusApi({
    getSpeedState: () => controller.provider.getSpeedState(),
    getShimStatus: () => controller.refreshShimStatus(),
  });
}

export function deactivate(): void {
  // Everything is disposed through context.subscriptions.
}
