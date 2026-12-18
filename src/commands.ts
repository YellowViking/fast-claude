// Command handlers and the "Show Status" quick pick.
import * as vscode from 'vscode';
import { RESTART_AGENT_HOST_LABEL, canRestartAgentHost, offerSdkRestart, restartAgentHost } from './agentHostRestart';
import type { ClaudeCodeFastModels, ClaudeCodeStatus } from './claudeCode/fastModels';
import { CONFIG_SECTION, SETTINGS, readClaudeAgentFastMode, readClaudeAgentSdkVersion, readProviderConfig } from './config';
import type { CostTracker } from './costTracker';
import { describeError, type Logger } from './log';
import type { BenchmarkResult, ProviderHandle } from './provider';
import { DEFAULT_BASE_URL } from './provider/types';
import {
  describeClaudeCodeStep,
  describeOnboardingPlan,
  describeSdkChoice,
  describeShareResult,
  hasOnboardingWork,
  planOnboarding,
  wantsClaudeCodeSignIn,
  type OnboardingState,
} from './onboarding';
import { redactSecrets } from './redact';
import { API_KEY_ENV_VAR, SDK_ROOT_ENV_VAR, type ApiKeyEnv, type ClaudeAgentShimManager, type ShimStatus } from './shim';
import {
  COST_SOURCE_LABELS,
  describeClaudeCodeFastModels,
  describeClaudeCodeSignIn,
  describeCostBucket,
  describeKeyEnv,
  describeLastRequest,
  describeProxyRequest,
  describeSdkVersions,
  describeShimActivity,
  describeShimState,
  describeSourceCost,
  describeSpeedState,
  sdkWaitingForAgentHost,
} from './statusText';

export const COMMANDS = {
  setup: 'fastOpus.setup',
  setApiKey: 'fastOpus.setApiKey',
  clearApiKey: 'fastOpus.clearApiKey',
  showStatus: 'fastOpus.showStatus',
  claudeAgentEnable: 'fastOpus.claudeAgent.enable',
  claudeAgentDisable: 'fastOpus.claudeAgent.disable',
  claudeAgentRepair: 'fastOpus.claudeAgent.repair',
  claudeAgentRestartHost: 'fastOpus.claudeAgent.restartAgentHost',
  claudeCodeEnable: 'fastOpus.claudeCode.enable',
  claudeCodeDisable: 'fastOpus.claudeCode.disable',
  testFastMode: 'fastOpus.testFastMode',
  benchmark: 'fastOpus.benchmark',
  resetCost: 'fastOpus.resetCost',
  showLog: 'fastOpus.showLog',
} as const;

export const API_KEY_SECRET = 'fastOpus.anthropicApiKey';

const RESTART_HINT = 'Quit VS Code completely and start it again from the Start menu or taskbar (not from an old terminal).';
const NEW_SESSIONS_HINT = 'This applies to Claude agent sessions started from now on; a chat that is already open keeps its mode until you start a new chat or restart VS Code.';

export interface CommandHost {
  readonly context: vscode.ExtensionContext;
  readonly log: Logger;
  readonly channel: vscode.LogOutputChannel;
  readonly provider: ProviderHandle;
  readonly cost: CostTracker;
  readonly shim: ClaudeAgentShimManager;
  readonly keyEnv: ApiKeyEnv;
  readonly claudeCode: ClaudeCodeFastModels;
  /** Re-reads the shim status and updates the status bar. */
  refreshShimStatus(): Promise<ShimStatus>;
  /** Brings the estimated cost up to date, including usage from Claude Code's session logs. Never rejects. */
  refreshCost(): Promise<void>;
}

export function registerCommands(host: CommandHost): vscode.Disposable[] {
  const run = (id: string, fn: () => Promise<void>): vscode.Disposable =>
    vscode.commands.registerCommand(id, async () => {
      try {
        await fn();
      } catch (err) {
        host.log.error(`Command ${id} failed`, err);
        void vscode.window.showErrorMessage(`Fast Claude: ${redactSecrets(err instanceof Error ? err.message : String(err))}`);
      }
    });
  return [
    run(COMMANDS.setup, () => setup(host)),
    run(COMMANDS.setApiKey, () => setApiKey(host)),
    run(COMMANDS.clearApiKey, () => clearApiKey(host)),
    run(COMMANDS.showStatus, () => showStatus(host)),
    run(COMMANDS.claudeAgentEnable, () => enableClaudeAgent(host)),
    run(COMMANDS.claudeAgentDisable, () => disableClaudeAgent(host)),
    run(COMMANDS.claudeAgentRepair, () => repairClaudeAgent(host)),
    run(COMMANDS.claudeAgentRestartHost, () => restartClaudeAgentHost(host)),
    run(COMMANDS.claudeCodeEnable, () => enableClaudeCode(host)),
    run(COMMANDS.claudeCodeDisable, () => disableClaudeCode(host)),
    run(COMMANDS.testFastMode, () => testFastMode(host)),
    run(COMMANDS.benchmark, () => benchmark(host)),
    run(COMMANDS.resetCost, () => resetCost(host)),
    run(COMMANDS.showLog, async () => host.channel.show()),
  ];
}

const claudeAgentFastModeSetting = (): boolean => readClaudeAgentFastMode(vscode.workspace.getConfiguration(CONFIG_SECTION));
const claudeAgentSdkVersionSetting = (): string => readClaudeAgentSdkVersion(vscode.workspace.getConfiguration(CONFIG_SECTION));

// --- Copilot provider -------------------------------------------------------------------------

/** Asks for a key and stores it in secret storage. Returns the key, or undefined when cancelled. */
async function promptForApiKey(host: CommandHost): Promise<string | undefined> {
  const value = await vscode.window.showInputBox({
    title: 'Fast Claude: Anthropic API Key',
    prompt: 'Stored in VS Code secret storage for the Fast Claude models in Copilot Chat.',
    placeHolder: 'sk-ant-...',
    password: true,
    ignoreFocusOut: true,
    validateInput: (text) => {
      const key = text.trim();
      if (key === '') return 'Enter a key, or press Escape to cancel.';
      if (/\s/.test(key)) return 'The key must not contain spaces.';
      if (!key.startsWith('sk-ant-')) {
        return { message: 'Anthropic API keys usually start with "sk-ant-". Press Enter to save it anyway.', severity: vscode.InputBoxValidationSeverity.Warning };
      }
      return undefined;
    },
  });
  const key = value?.trim();
  if (!key || /\s/.test(key)) return undefined;
  await host.context.secrets.store(API_KEY_SECRET, key);
  host.provider.refresh('credentials');
  host.log.info('Anthropic API key stored in secret storage.');
  return key;
}

async function setApiKey(host: CommandHost): Promise<void> {
  const key = await promptForApiKey(host);
  if (!key) return;
  // A key Fast Claude shared with the Claude agent and Claude Code follows the stored one.
  if (await host.keyEnv.updateIfOwned(key)) {
    host.log.info(`Updated the user environment variable ${API_KEY_ENV_VAR}.`);
    void vscode.window.showInformationMessage(`Fast Claude: API key saved. ${API_KEY_ENV_VAR} in your user environment was updated too. ${RESTART_HINT}`);
    return;
  }
  void vscode.window.showInformationMessage('Fast Claude: API key saved.');
}

async function clearApiKey(host: CommandHost): Promise<void> {
  await host.context.secrets.delete(API_KEY_SECRET);
  host.provider.refresh('credentials');
  host.log.info('Stored Anthropic API key removed.');
  const result = await host.keyEnv.unshare();
  if (result === 'removed') {
    host.log.info(`Removed the user environment variable ${API_KEY_ENV_VAR}.`);
    // Claude Code's sign-in entry reads that variable; without it the entry would only fail.
    await host.claudeCode.setSignIn(false).catch((err) => host.log.warn(`Could not remove Claude Code's sign-in entry: ${describeError(err)}`));
    void vscode.window.showInformationMessage(
      `Fast Claude: stored API key removed, and ${API_KEY_ENV_VAR} removed from your user environment. ` +
        'VS Code keeps the key in memory until you quit it completely and start it again.',
    );
    return;
  }
  void vscode.window.showInformationMessage(
    'Fast Claude: stored API key removed. Requests now use ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN or an `ant` profile from the environment, if present.',
  );
}

// --- One-step setup ---------------------------------------------------------------------------

type FullState = OnboardingState & { shim: ShimStatus; key: string | undefined; claudeCodeStatus: ClaudeCodeStatus };

async function readOnboardingState(host: CommandHost): Promise<FullState> {
  const [shim, keyEnv, key, claudeCodeStatus] = await Promise.all([
    host.refreshShimStatus(),
    host.keyEnv.status(),
    host.context.secrets.get(API_KEY_SECRET),
    host.claudeCode.status(),
  ]);
  return {
    hasStoredKey: key !== undefined,
    keyEnv,
    shim,
    key,
    claudeCode: claudeCodeStatus.settings,
    claudeCodeStatus,
    sdkVersion: claudeAgentSdkVersionSetting(),
  };
}

/** The agent host and other extensions read their environment once, so only quitting VS Code applies it. */
async function offerQuit(message: string, detail: string): Promise<void> {
  const choice = await vscode.window.showInformationMessage(message, { modal: true, detail: `${detail}\n\n${RESTART_HINT}`.trim() }, 'Quit VS Code');
  if (choice === 'Quit VS Code') await vscode.commands.executeCommand('workbench.action.quit');
}

/**
 * Stores the API key, shares it with VS Code's Claude agent and Claude Code through the user
 * environment, turns on fast mode for the Claude agent and adds the fast models to Claude Code,
 * after one confirmation.
 */
async function setup(host: CommandHost): Promise<void> {
  const state = await readOnboardingState(host);
  const plan = planOnboarding(state);
  if (!hasOnboardingWork(plan)) {
    if (plan.needsRestart) await offerQuit('Fast Claude is set up, but VS Code has not loaded it yet.', state.shim.problems.join('\n\n'));
    else if (state.shim.state === 'active' || state.shim.sdkTarget === undefined) void vscode.window.showInformationMessage('Fast Claude is already set up.');
    else await showProblems('Fast Claude has a key, but fast mode for the Claude agent needs attention:', state.shim);
    return;
  }
  const confirm = await vscode.window.showInformationMessage('Set up Fast Claude?', { modal: true, detail: describeOnboardingPlan(plan, state) }, 'Set Up');
  if (confirm !== 'Set Up') return;

  const key = plan.askForKey ? await promptForApiKey(host) : state.key;
  if (plan.askForKey && !key) return;

  const notes: string[] = [];
  if (plan.shareKey && key) {
    const result = await host.keyEnv.share(key);
    // No "name: value" shape here: the log redacts whatever follows a key name and a colon.
    host.log.info(`Setup: user environment variable ${API_KEY_ENV_VAR} ${result}`);
    if (result !== 'set') notes.push(describeShareResult(result));
    // Fast models that were added before there was a key get their sign-in entry now.
    if (result === 'set' && !plan.claudeCode) {
      await host.claudeCode.setSignIn(true).catch((err) => host.log.warn(`Could not add Claude Code's sign-in entry: ${describeError(err)}`));
    }
  }
  if (plan.claudeCode) {
    // The other steps stand on their own, so a settings file that cannot be written does not undo them.
    try {
      await host.claudeCode.enable(plan.claudeCodeSignIn);
      notes.push(CLAUDE_CODE_NEW_SESSIONS_HINT);
    } catch (err) {
      host.log.error('Setup: could not add the fast models to Claude Code', err);
      notes.push(`The fast models were not added to Claude Code: ${redactSecrets(err instanceof Error ? err.message : String(err))}`);
    }
  }
  // Also reports a shim that Set Up leaves alone (damaged, or a developer override).
  const shim = plan.enableShim ? await setUpShim(host) : await host.refreshShimStatus();
  notes.push(...shim.problems);
  if (plan.needsRestart) await offerQuit('Fast Claude is set up.', notes.join('\n\n'));
  else void vscode.window.showInformationMessage(['Fast Claude is set up.', ...notes].join(' '));
}

/**
 * Before a billed request: with no stored key and no key in the environment, offer to set one first.
 * An `ant` profile cannot be detected cheaply, so "Send Anyway" stays available. Returns false to stop.
 */
async function credentialsLookUsable(host: CommandHost): Promise<boolean> {
  const stored = (await host.context.secrets.get(API_KEY_SECRET)) !== undefined;
  if (stored || process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) return true;
  const choice = await vscode.window.showWarningMessage(
    'No Anthropic API key found.',
    {
      modal: true,
      detail:
        'No key is stored in VS Code and neither ANTHROPIC_API_KEY nor ANTHROPIC_AUTH_TOKEN is set. Set a key first, or send anyway if you use an `ant auth login` profile.',
    },
    'Set API Key...',
    'Send Anyway',
  );
  if (choice === 'Set API Key...') {
    await vscode.commands.executeCommand(COMMANDS.setApiKey);
    return (await host.context.secrets.get(API_KEY_SECRET)) !== undefined;
  }
  return choice === 'Send Anyway';
}

async function testFastMode(host: CommandHost): Promise<void> {
  if (!(await credentialsLookUsable(host))) return;
  const config = readProviderConfig(vscode.workspace.getConfiguration(CONFIG_SECTION));
  const target = config.baseUrl || DEFAULT_BASE_URL;
  const confirm = await vscode.window.showWarningMessage(
    'Test fast mode?',
    { modal: true, detail: `This sends one tiny billed request (at most 64 output tokens, fast-mode pricing) to ${target} and reports which speed the API served it at.` },
    'Send Request',
  );
  if (confirm !== 'Send Request') return;
  const result = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Fast Claude: testing fast mode...', cancellable: true },
    (_progress, token) => host.provider.testFastMode(token),
  );
  if (!result) return; // cancelled
  void host.cost.record('test', result.cost);
  const tps = result.ms > 0 ? ` (${((result.outputTokens * 1000) / result.ms).toFixed(1)} tokens/s including latency)` : '';
  const summary = `${result.outputTokens} output tokens in ${result.ms} ms${tps}.`;
  if (result.observedSpeed === 'fast') {
    void vscode.window.showInformationMessage(
      `Fast Claude: fast mode works. The API served the request at speed "fast", so Copilot requests use fast mode again. ${summary}`,
    );
  } else if (result.observedSpeed) {
    void vscode.window.showWarningMessage(
      `Fast Claude: the API served the request at speed "${result.observedSpeed}", not "fast". Your organization may not have fast mode access yet. ${summary}`,
    );
  } else {
    void vscode.window.showWarningMessage(`Fast Claude: the API did not report which speed it used (no usage.speed). ${summary}`);
  }
}

function formatRun(r: BenchmarkResult['fast']): string {
  const tps = r.tokensPerSecond !== undefined ? `${r.tokensPerSecond.toFixed(1)} tokens/s` : 'tokens/s unknown';
  return `${r.requestedSpeed} (served ${r.observedSpeed ?? 'unknown'}): ${tps}, ${r.outputTokens} output tokens, first token after ${r.timeToFirstTokenMs} ms`;
}

async function benchmark(host: CommandHost): Promise<void> {
  if (!(await credentialsLookUsable(host))) return;
  const config = readProviderConfig(vscode.workspace.getConfiguration(CONFIG_SECTION));
  const target = config.baseUrl || DEFAULT_BASE_URL;
  const confirm = await vscode.window.showWarningMessage(
    'Benchmark fast vs standard speed?',
    {
      modal: true,
      detail:
        `This sends two billed requests to ${target}: the same ~600-word answer once at fast speed and once at standard speed ` +
        '(about 2 x 800 output tokens, roughly $0.05 in total), and reports output tokens per second for each.',
    },
    'Run Benchmark',
  );
  if (confirm !== 'Run Benchmark') return;
  const result = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Fast Claude: benchmarking fast vs standard...', cancellable: true },
    (_progress, token) => host.provider.benchmark(token),
  );
  if (!result) return; // cancelled
  for (const run of [result.fast, result.standard]) void host.cost.record('test', run.cost);
  const lines = [formatRun(result.fast), formatRun(result.standard)];
  if (result.speedup !== undefined) lines.push(`Fast mode generated ${result.speedup.toFixed(2)}x as many tokens per second (time to first token excluded).`);
  if (result.fast.observedSpeed !== 'fast') lines.push('The fast request was not served at speed "fast", so this is not a fast-mode measurement.');
  await vscode.window.showInformationMessage('Fast Claude benchmark', { modal: true, detail: lines.join('\n\n') });
}

async function resetCost(host: CommandHost): Promise<void> {
  await host.refreshCost();
  const { total, since } = host.cost.summary();
  const confirm = await vscode.window.showWarningMessage(
    'Reset the estimated cost?',
    { modal: true, detail: `This clears the totals counted since ${new Date(since).toLocaleDateString()} (${describeCostBucket(total)}).` },
    'Reset',
  );
  if (confirm !== 'Reset') return;
  await host.cost.reset();
  host.log.info('Estimated cost totals reset.');
}

// --- Claude agent shim ------------------------------------------------------------------------

async function withShimProgress(title: string, fn: (progress: (msg: string) => void, signal: AbortSignal) => Promise<ShimStatus>): Promise<ShimStatus> {
  return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: true }, async (progress, token) => {
    const controller = new AbortController();
    const sub = token.onCancellationRequested(() => controller.abort());
    try {
      return await fn((message) => progress.report({ message }), controller.signal);
    } finally {
      sub.dispose();
    }
  });
}

async function showProblems(prefix: string, status: ShimStatus): Promise<void> {
  if (status.problems.length === 0) return;
  const text = status.problems.join('\n\n');
  const choice = await vscode.window.showWarningMessage(prefix, { modal: true, detail: text }, 'Copy');
  if (choice === 'Copy') await vscode.env.clipboard.writeText(text);
}

function enableDetail(): string {
  const scope =
    process.platform === 'win32'
      ? `• It sets the user environment variable ${SDK_ROOT_ENV_VAR}, which applies to every VS Code window and installation (Stable, Insiders) for your Windows user.\n`
      : `• It prepares the shim; you then set the environment variable ${SDK_ROOT_ENV_VAR} yourself (Fast Claude shows the exact step).\n`;
  const sdk = describeSdkChoice(claudeAgentSdkVersionSetting());
  return (
    `Fast Claude makes the built-in Claude agent load a thin wrapper around its own Claude Agent SDK that opts into Claude Code's fast mode. ` +
    `Claude Code then sends speed "fast" for Opus 5.5 (fast-mode pricing, $8/$40 per MTok) and falls back to standard speed by itself when fast mode is rate-limited.\n\n` +
    scope +
    (sdk ? `• ${sdk}\n` : '') +
    `• It takes effect only after you quit VS Code completely and start it again.\n` +
    `• It applies to Claude agent sessions that use your own Anthropic API key. Sessions routed through GitHub Copilot are not changed.\n` +
    `• Disabling or uninstalling the extension alone does not switch the shim off; use "Fast Claude: Disable Fast Mode for Claude Agent".\n\n` +
    `You can turn it off any time with "Fast Claude: Disable Fast Mode for Claude Agent".`
  );
}

/** Sets up the shim and the environment variable; the caller has already asked for confirmation. */
async function setUpShim(host: CommandHost): Promise<ShimStatus> {
  await withShimProgress('Fast Claude: setting up the Claude agent shim', (progress, signal) =>
    host.shim.enable(progress, signal, { fastMode: claudeAgentFastModeSetting(), sdkVersion: claudeAgentSdkVersionSetting() }),
  );
  const status = await host.refreshShimStatus();
  host.log.info(`Claude agent shim enabled: state=${status.state}`);
  return status;
}

async function enableClaudeAgent(host: CommandHost): Promise<void> {
  const current = await host.refreshShimStatus();
  if (current.state === 'foreign-override') {
    await showProblems('Fast Claude cannot enable the Claude agent shim.', current);
    return;
  }
  const confirm = await vscode.window.showInformationMessage('Enable fast mode for VS Code\'s Claude agent?', { modal: true, detail: enableDetail() }, 'Enable');
  if (confirm !== 'Enable') return;

  const status = await setUpShim(host);

  if (!status.platformSupported) {
    await showProblems('The shim is ready. One manual step is left:', status);
    return;
  }
  if (status.state === 'error' || status.problems.length > 0) {
    await showProblems('The shim was set up, but there are problems:', status);
    return;
  }
  if (status.state === 'active') {
    void vscode.window.showInformationMessage('Fast Claude: the Claude agent shim is active.');
    return;
  }
  await vscode.window.showInformationMessage('Fast Claude is set up for the Claude agent.', { modal: true, detail: RESTART_HINT });
}

async function disableClaudeAgent(host: CommandHost): Promise<void> {
  const status = await host.shim.disable();
  await host.refreshShimStatus();
  host.log.info(`Claude agent shim disabled: state=${status.state}`);
  const manual = status.problems.filter((p) => p.includes(SDK_ROOT_ENV_VAR));
  if (manual.length > 0 && !status.platformSupported) {
    await showProblems('Fast mode for the Claude agent is off for new sessions. One manual step is left:', status);
    return;
  }
  const tail =
    status.state === 'disabled-pending-restart'
      ? ' The shim stays loaded (passing everything through) until you quit VS Code completely and start it again.'
      : '';
  void vscode.window.showInformationMessage(`Fast Claude: fast mode for the Claude agent is off for new sessions.${tail} ${NEW_SESSIONS_HINT}`);
}

async function repairClaudeAgent(host: CommandHost): Promise<void> {
  const current = await host.refreshShimStatus();
  if (current.state === 'foreign-override') {
    await showProblems('Fast Claude cannot repair the Claude agent shim.', current);
    return;
  }
  if (current.state === 'not-installed' || current.state === 'disabled-pending-restart') {
    // Nothing would load a repaired shim; don't download or write anything.
    const choice = await vscode.window.showInformationMessage(
      'Fast mode for the Claude agent is not enabled, so there is nothing to repair.',
      'Enable Fast Mode for Claude Agent...',
    );
    if (choice) await vscode.commands.executeCommand(COMMANDS.claudeAgentEnable);
    return;
  }
  const fastMode = claudeAgentFastModeSetting();
  const status = await withShimProgress('Fast Claude: repairing the Claude agent shim', (progress, signal) =>
    host.shim.repair(progress, signal, { fastMode, sdkVersion: claudeAgentSdkVersionSetting() }),
  );
  // The regenerated config must follow the setting (e.g. stay paused).
  await host.shim.setFastMode(fastMode);
  const after = await host.refreshShimStatus();
  host.log.info(`Claude agent shim repaired: state=${status.state}, SDK source=${status.lastSdkSource ?? 'none'}`);
  if (status.problems.length > 0) {
    await showProblems('Repair finished with remaining problems:', status);
    return;
  }
  if (sdkWaitingForAgentHost(after)) {
    // Repair asked npm again and found a newer release than the running agent host has loaded.
    await offerSdkRestart(host, after, 'The shim was verified and regenerated.');
    return;
  }
  const fetched = status.lastSdkSource === 'download' || status.lastSdkSource === 'vscode-cache' || status.lastSdkSource === 'npm';
  const restart = fetched && status.state === 'active' ? ' A fresh SDK copy was put in place; the Claude agent uses it the next time its agent host starts.' : '';
  void vscode.window.showInformationMessage(`Fast Claude: the Claude agent shim was verified and regenerated.${restart}`);
}

/** Loads the SDK version that is set up into the running VS Code, by restarting its agent host. */
async function restartClaudeAgentHost(host: CommandHost): Promise<void> {
  const status = await host.refreshShimStatus();
  if (!(await canRestartAgentHost())) {
    void vscode.window.showInformationMessage(`Fast Claude: this VS Code cannot restart its agent host alone. ${RESTART_HINT}`);
    return;
  }
  const waiting = sdkWaitingForAgentHost(status);
  const confirm = await vscode.window.showWarningMessage(
    'Restart the agent host?',
    {
      modal: true,
      detail:
        (waiting
          ? `It then loads Claude Agent SDK ${waiting} instead of ${status.loadedSdkVersion ?? '-'}. `
          : `It already runs the Claude Agent SDK that is set up${status.loadedSdkVersion ? ` (${status.loadedSdkVersion})` : ''}. `) +
        'All windows of this VS Code share the agent host: agent sessions that are running in any of them are interrupted.',
    },
    RESTART_AGENT_HOST_LABEL,
  );
  if (confirm === RESTART_AGENT_HOST_LABEL) await restartAgentHost(host);
}

// --- Claude Code fast models ------------------------------------------------------------------

const CLAUDE_CODE_NEW_SESSIONS_HINT =
  'The fast models are in the model picker of Claude Code sessions started from now on (run "Developer: Reload Window" if the picker still shows the old list).';

async function enableClaudeCode(host: CommandHost): Promise<void> {
  const [before, keyEnv] = await Promise.all([host.claudeCode.status(), host.keyEnv.status()]);
  const { settings } = before;
  if (settings.state === 'blocked' || settings.state === 'unreadable' || settings.state === 'unsupported') {
    void vscode.window.showWarningMessage(`Fast Claude cannot add the fast models to Claude Code. ${settings.problem ?? ''}`.trim());
    return;
  }
  const signIn = wantsClaudeCodeSignIn(keyEnv);
  // Already added: run again as the repair (restart the proxy, or move it to a free port), without asking.
  if (settings.state === 'off') {
    const detail =
      describeClaudeCodeStep(settings.file, signIn) +
      (signIn ? '' : `\n\n${API_KEY_ENV_VAR} is not in your user environment, so Claude Code keeps its own sign-in. "Fast Claude: Set Up" adds the key.`);
    const confirm = await vscode.window.showInformationMessage('Add the fast models to Claude Code?', { modal: true, detail }, 'Add');
    if (confirm !== 'Add') return;
  }
  const after = await host.claudeCode.enable(signIn);
  const restart = after.settings.signIn === 'helper' && !keyEnv.inProcess ? ` Claude Code signs in with the key after a restart: ${RESTART_HINT}` : '';
  void vscode.window.showInformationMessage(`Fast Claude: ${describeClaudeCodeFastModels(after)}. ${CLAUDE_CODE_NEW_SESSIONS_HINT}${restart}`);
}

async function disableClaudeCode(host: CommandHost): Promise<void> {
  const { settings } = await host.claudeCode.status();
  if (!(await host.claudeCode.disable())) {
    void vscode.window.showInformationMessage('Fast Claude: there are no fast models of Fast Claude in Claude Code.');
    return;
  }
  void vscode.window.showInformationMessage(
    `Fast Claude: removed the fast models, the proxy address and the sign-in entry from ${settings.file}. ` +
      'Claude Code sessions that are already open keep using the proxy until this VS Code window closes.',
  );
}

// --- Status view ------------------------------------------------------------------------------

interface StatusItem extends vscode.QuickPickItem {
  action?: () => Thenable<unknown>;
}

async function showStatus(host: CommandHost): Promise<void> {
  const [state] = await Promise.all([readOnboardingState(host), host.refreshCost()]);
  const { shim, keyEnv, hasStoredKey: storedKey, claudeCodeStatus } = state;
  const config = readProviderConfig(vscode.workspace.getConfiguration(CONFIG_SECTION));
  const envKey = !!process.env.ANTHROPIC_API_KEY || !!process.env.ANTHROPIC_AUTH_TOKEN;
  const exec = (id: string) => () => vscode.commands.executeCommand(id);
  const separator = (label: string): StatusItem => ({ label, kind: vscode.QuickPickItemKind.Separator });

  const items: StatusItem[] = [];
  if (hasOnboardingWork(planOnboarding(state))) {
    items.push({ label: '$(rocket) Set Up...', description: 'API key, Claude agent and Claude Code fast models in one step', action: exec(COMMANDS.setup) });
  }
  items.push(separator('Copilot Chat (Claude Opus 5.5 Fast)'));
  items.push({ label: '$(zap) Speed', description: describeSpeedState(host.provider.getSpeedState()) });
  const last = describeLastRequest(host.provider.getLastRequestInfo());
  if (last) items.push({ label: '$(history) Last request', description: last });
  items.push({
    label: '$(key) API key',
    description: storedKey
      ? 'Stored in VS Code secret storage'
      : envKey
        ? 'Not stored; using ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN from the environment'
        : 'Not set',
  });
  items.push({ label: '$(globe) Endpoint', description: config.baseUrl || DEFAULT_BASE_URL });
  items.push({ label: '$(key) Set Anthropic API Key...', action: exec(COMMANDS.setApiKey) });
  if (storedKey) items.push({ label: '$(trash) Clear Stored API Key', action: exec(COMMANDS.clearApiKey) });
  items.push({ label: '$(beaker) Test Fast Mode...', description: 'one tiny billed request', action: exec(COMMANDS.testFastMode) });
  items.push({ label: '$(dashboard) Benchmark Fast vs Standard...', description: 'two billed requests, about $0.05', action: exec(COMMANDS.benchmark) });

  const cost = host.cost.summary();
  items.push(separator('Estimated cost (all fast-model usage, list prices)'));
  items.push({ label: '$(credit-card) Today', description: describeCostBucket(cost.today) });
  items.push({ label: '$(credit-card) Since this window opened', description: describeCostBucket(cost.session) });
  items.push({ label: '$(credit-card) This month', description: describeCostBucket(cost.month) });
  items.push({ label: `$(credit-card) Since ${new Date(cost.since).toLocaleDateString()}`, description: describeCostBucket(cost.total) });
  for (const s of cost.sources) items.push({ label: `$(symbol-number) ${COST_SOURCE_LABELS[s.source]}`, description: describeSourceCost(s) });
  if (cost.total.requests > 0) items.push({ label: '$(clear-all) Reset Estimated Cost...', action: exec(COMMANDS.resetCost) });

  items.push(separator('Claude agent (VS Code agent host)'));
  items.push({ label: '$(hubot) State', description: describeShimState(shim) });
  items.push({ label: '$(key) Key for the Claude agent and Claude Code', description: describeKeyEnv(keyEnv) });
  const activity = describeShimActivity(shim);
  if (activity) items.push({ label: '$(pulse) Activity', description: activity.replace(/\n/g, ' ') });
  const sdkVersions = describeSdkVersions(shim);
  if (sdkVersions) items.push({ label: '$(package) Claude Agent SDK', description: sdkVersions });
  const waitingSdk = sdkWaitingForAgentHost(shim);
  if (waitingSdk && (await canRestartAgentHost())) {
    items.push({
      label: `$(debug-restart) ${RESTART_AGENT_HOST_LABEL}`,
      description: `loads Claude Agent SDK ${waitingSdk} now; interrupts agent sessions that are running`,
      action: exec(COMMANDS.claudeAgentRestartHost),
    });
  }
  for (const problem of shim.problems) items.push({ label: '$(warning) Problem', detail: problem });
  const installed = shim.state === 'active' || shim.state === 'pending-restart' || shim.state === 'error';
  if ((shim.state === 'not-installed' || shim.state === 'disabled-pending-restart') && shim.sdkTarget) {
    items.push({ label: '$(play) Enable Fast Mode for Claude Agent...', action: exec(COMMANDS.claudeAgentEnable) });
  }
  if (installed) {
    const fastOn = claudeAgentFastModeSetting();
    items.push({
      label: fastOn ? '$(debug-pause) Pause Claude Agent Fast Mode' : '$(debug-start) Resume Claude Agent Fast Mode',
      description: 'for new agent sessions, no restart',
      action: () =>
        vscode.workspace.getConfiguration(CONFIG_SECTION).update(SETTINGS.claudeAgentFastMode, !fastOn, vscode.ConfigurationTarget.Global),
    });
    items.push({ label: '$(tools) Repair Claude Agent Shim', action: exec(COMMANDS.claudeAgentRepair) });
    items.push({ label: '$(circle-slash) Disable Fast Mode for Claude Agent', action: exec(COMMANDS.claudeAgentDisable) });
  }

  items.push(separator('Claude Code (extension and command line)'));
  const cc = claudeCodeStatus.settings;
  items.push({ label: '$(list-unordered) Fast models', description: describeClaudeCodeFastModels(claudeCodeStatus) });
  if (cc.state === 'on') {
    const serves = claudeCodeStatus.proxy.kind === 'listening' || claudeCodeStatus.proxy.kind === 'elsewhere';
    items.push({ label: '$(key) Sign-in', description: describeClaudeCodeSignIn(cc.signIn, keyEnv) });
    const lastFast = describeProxyRequest(claudeCodeStatus.lastRequest);
    if (lastFast) items.push({ label: '$(history) Last fast request (this window)', description: lastFast });
    items.push({ label: '$(file) Settings file', description: cc.file });
    if (!serves) items.push({ label: '$(tools) Restart the Claude Code Proxy', action: exec(COMMANDS.claudeCodeEnable) });
    items.push({ label: '$(circle-slash) Remove Fast Models from Claude Code', action: exec(COMMANDS.claudeCodeDisable) });
  } else if (cc.state === 'off') {
    items.push({ label: '$(play) Add Fast Models to Claude Code...', action: exec(COMMANDS.claudeCodeEnable) });
  } else if (cc.rows > 0) {
    // The proxy address was replaced after the rows were added: the rows no longer work.
    items.push({ label: '$(circle-slash) Remove Fast Models from Claude Code', action: exec(COMMANDS.claudeCodeDisable) });
  }

  items.push(separator('More'));
  items.push({ label: '$(output) Show Log', action: exec(COMMANDS.showLog) });
  items.push({ label: '$(gear) Open Settings', action: () => vscode.commands.executeCommand('workbench.action.openSettings', '@ext:local.fast-opus') });

  const picked = await vscode.window.showQuickPick(items, { title: 'Fast Claude', placeHolder: 'Status and actions', matchOnDescription: true });
  if (!picked?.action) return;
  try {
    await picked.action();
  } catch (err) {
    host.log.error(`Status action failed: ${describeError(err)}`);
  }
}
