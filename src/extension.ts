// Fast Claude entry point: wires the Copilot provider, the Claude agent shim manager, the status bar
// and commands, and returns the public API.
import * as path from 'node:path';
import * as vscode from 'vscode';
import { createFastOpusApi, type FastOpusApi } from './api';
import { ClaudeCodeFastModels } from './claudeCode/fastModels';
import { FastProxy } from './claudeCode/proxy';
import { ClaudeCodeSettings } from './claudeCode/settings';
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
import { ApiKeyEnv, ClaudeAgentShimManager, createDefaultUserEnvVar, defaultFastOpusHome, type ShimStatus, type UserEnvVar } from './shim';
import { FastOpusStatusBar } from './statusBar';
import { describeClaudeCodeFastModels } from './statusText';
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

/** Background SDK downloads give up after this long (they are retried at the next start). */
const BACKGROUND_UPKEEP_TIMEOUT_MS = 30 * 60_000;
/** Window focus re-reads the shim status (shim.log, env var) at most this often. */
const FOCUS_REFRESH_MS = 30_000;
/** A focused window looks for new usage in Claude Code's session logs this often. */
const COST_SCAN_MS = 60_000;
/** How often a window checks that the proxy Claude Code's settings file points at is being served. */
const PROXY_CHECK_MS = 10_000;
/** globalState flag: the one-time offer to run Set Up was shown. */
const SETUP_OFFERED_KEY = 'fastOpus.setupOffered';

class FastOpusController implements CommandHost, vscode.Disposable {
  readonly provider: ProviderHandle;
  readonly cost: CostTracker;
  readonly shim: ClaudeAgentShimManager;
  readonly keyEnv: ApiKeyEnv;
  readonly claudeCode: ClaudeCodeFastModels;
  private readonly proxy: FastProxy;
  private readonly proxyTimer: NodeJS.Timeout;
  private proxyProblemShown = false;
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

  constructor(
    readonly context: vscode.ExtensionContext,
    readonly channel: vscode.LogOutputChannel,
    readonly log: Logger,
  ) {
    const config = (): vscode.WorkspaceConfiguration => vscode.workspace.getConfiguration(CONFIG_SECTION);

    // Extension tests keep all files under the extension's global storage and never read the real ~/.claude.
    const testMode = context.extensionMode === vscode.ExtensionMode.Test;
    const home = testMode ? path.join(context.globalStorageUri.fsPath, 'test-home') : defaultFastOpusHome();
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
    this.proxyTimer = setInterval(() => void this.checkClaudeCodeProxy(), PROXY_CHECK_MS);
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
          void this.refreshShimStatus().catch((err) => this.log.warn(`Shim status refresh failed: ${describeError(err)}`));
        }
      }),
      ...registerCommands(this),
    );
    this.costScanTimer = setInterval(() => {
      if (vscode.window.state.focused) void this.refreshCost();
    }, COST_SCAN_MS);
    this.costScanTimer.unref();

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
        await this.refreshShimStatus();
      }
    } catch (err) {
      if (this.lifetime.signal.aborted) return;
      this.log.error('Claude agent shim upkeep failed', err);
    }
    void this.offerSetupOnce();
  }

  /**
   * Keeps the proxy up while Claude Code's settings file points at it. When the proxy cannot start,
   * Claude Code cannot reach the API at all, so that is reported once, with the repair. Never throws.
   */
  private async checkClaudeCodeProxy(): Promise<void> {
    try {
      const state = await this.claudeCode.reconcile();
      if (state?.kind !== 'port-busy' && state?.kind !== 'error') {
        this.proxyProblemShown = false;
        return;
      }
      if (this.proxyProblemShown) return;
      this.proxyProblemShown = true;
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
      const choice = await vscode.window.showInformationMessage(
        "Fast Claude: set up your API key, VS Code's Claude agent and Claude Code in one step?",
        'Set Up',
      );
      if (choice === 'Set Up') await vscode.commands.executeCommand(COMMANDS.setup);
    } catch (err) {
      this.log.warn(`Could not offer the setup: ${describeError(err)}`);
    }
  }

  refreshShimStatus(): Promise<ShimStatus> {
    // Coalesce: status() may spawn PowerShell to read the user environment.
    this.shimStatusInFlight ??= this.shim
      .status()
      .then((status) => {
        if (this.lastShimStatus?.state !== status.state) this.log.info(`Claude agent shim state: ${status.state}`);
        this.lastShimStatus = status;
        this.lastShimStatusAt = Date.now();
        this.statusBar.setShimStatus(status);
        return status;
      })
      .finally(() => {
        this.shimStatusInFlight = undefined;
      });
    return this.shimStatusInFlight;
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

  /** Fetches the SDK version the setting now asks for and regenerates the shim. Every window gets the event; the store lock lets one do the work. */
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
        result = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: 'Fast Claude: Claude Agent SDK' },
          (progress) => this.shim.ensureUpToDate((message) => progress.report({ message }), signal, read()),
        );
      } finally {
        await this.shim.setFastMode(read().fastMode);
      }
      const status = await this.refreshShimStatus();
      // Only the window that regenerated the shim reports it.
      if (result.lastSdkSource === undefined) return;
      const problem = status.problems.join('\n\n');
      if (status.shimSdkVersion === before.shimSdkVersion) {
        if (problem) void vscode.window.showWarningMessage(`Fast Claude: ${problem}`);
        return;
      }
      const choice = await vscode.window.showInformationMessage(
        `Fast Claude: the Claude agent uses Claude Agent SDK ${status.shimSdkVersion ?? '-'} after you quit VS Code completely and start it again.${problem ? ` ${problem}` : ''}`,
        'Quit VS Code',
      );
      if (choice === 'Quit VS Code') await vscode.commands.executeCommand('workbench.action.quit');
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
  void controller.startBackgroundTasks();

  return createFastOpusApi({
    getSpeedState: () => controller.provider.getSpeedState(),
    getShimStatus: () => controller.refreshShimStatus(),
  });
}

export function deactivate(): void {
  // Everything is disposed through context.subscriptions.
}
