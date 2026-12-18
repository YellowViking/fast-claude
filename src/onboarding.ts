// What "Fast Claude: Set Up" has to do, decided from the current state, and how it is worded.
// VS Code-free so it can be unit-tested.
import type { ClaudeCodeSettingsStatus } from './claudeCode/settings';
import { DEFAULT_BASE_URL } from './provider/types';
import { API_KEY_ENV_VAR, SDK_ROOT_ENV_VAR, type ApiKeyEnvStatus, type ShareResult, type ShimStatus } from './shim';

export interface OnboardingState {
  /** A key is in VS Code's secret storage. */
  hasStoredKey: boolean;
  keyEnv: ApiKeyEnvStatus;
  shim: Pick<ShimStatus, 'state' | 'sdkTarget'>;
  claudeCode: Pick<ClaudeCodeSettingsStatus, 'state' | 'file'>;
  /** fastOpus.claudeAgent.sdkVersion as readClaudeAgentSdkVersion() returns it. Absent: not mentioned. */
  sdkVersion?: string;
}

export interface OnboardingPlan {
  /** No key anywhere: ask for one and store it. */
  askForKey: boolean;
  /** Put the key into the user environment variable ANTHROPIC_API_KEY. */
  shareKey: boolean;
  /** Set up the Claude agent shim. */
  enableShim: boolean;
  /** Add the fast models, the proxy address and the sign-in entry to Claude Code's settings file. */
  claudeCode: boolean;
  /** With `claudeCode`: also sign Claude Code in with the key from the environment. */
  claudeCodeSignIn: boolean;
  /** Only a full VS Code restart applies what is, or will be, in the user environment. */
  needsRestart: boolean;
}

/** The sign-in entry reads ANTHROPIC_API_KEY from the user environment, so it is added only when the variable is there. */
export function wantsClaudeCodeSignIn(keyEnv: ApiKeyEnvStatus): boolean {
  return keyEnv.user !== 'absent';
}

export function planOnboarding(state: OnboardingState): OnboardingPlan {
  const { keyEnv, shim } = state;
  const keyInEnvironment = keyEnv.user !== 'absent' || keyEnv.inProcess;
  const askForKey = !state.hasStoredKey && !keyInEnvironment;
  // A key that is already in the environment, whoever put it there, is left alone.
  const shareKey = keyEnv.automatic && !keyInEnvironment;
  // 'error' is left to Repair, and a foreign override is never touched.
  const enableShim = shim.sdkTarget !== undefined && (shim.state === 'not-installed' || shim.state === 'disabled-pending-restart');
  // Only a file Fast Claude can change safely: not one that already sends Claude Code elsewhere or is not valid JSON.
  const claudeCode = state.claudeCode.state === 'off';
  return {
    askForKey,
    shareKey,
    enableShim,
    claudeCode,
    claudeCodeSignIn: claudeCode && (shareKey || wantsClaudeCodeSignIn(keyEnv)),
    needsRestart: shareKey || enableShim || shim.state === 'pending-restart' || (keyEnv.user !== 'absent' && !keyEnv.inProcess),
  };
}

export function hasOnboardingWork(plan: OnboardingPlan): boolean {
  return plan.askForKey || plan.shareKey || plan.enableShim || plan.claudeCode;
}

/**
 * Which Claude Agent SDK the Claude agent gets once the shim is set up, for a confirmation dialog:
 * what is downloaded and what it changes on the bill. Empty for the version VS Code ships.
 */
export function describeSdkChoice(sdkVersion: string | undefined): string {
  if (!sdkVersion) return '';
  if (sdkVersion !== 'latest') {
    return `The agent loads Claude Agent SDK ${sdkVersion} from npm while that is newer than the version VS Code ships (setting fastOpus.claudeAgent.sdkVersion).`;
  }
  return (
    'Fast Claude also keeps the Claude Agent SDK that the agent loads up to date: it downloads the newest release from npm ' +
    '(about 170 MB, verified against the registry) instead of the one VS Code ships, and looks for a newer one every 6 hours. ' +
    'A newer SDK gives Fable 5.2 fast mode too ($16/$80 per MTok). ' +
    'Set fastOpus.claudeAgent.sdkVersion to "vscode" to stay with the version VS Code ships.'
  );
}

/** Everything adding the fast models to Claude Code changes, for a confirmation dialog. */
export function describeClaudeCodeStep(file: string, signIn: boolean): string {
  return (
    "Add four fast models to Claude Code's model picker: Opus 5.5 and Fable 5.2 in fast mode, each with the regular and with a 1M context window " +
    '(fast-mode pricing, $8/$40 and $16/$80 per MTok). ' +
    `This edits ${file}: it adds the four rows and points ANTHROPIC_BASE_URL at a local proxy (127.0.0.1) that runs inside VS Code` +
    (signIn
      ? `, and it adds an apiKeyHelper that signs Claude Code in with ${API_KEY_ENV_VAR} from the environment (the key itself is not written to the file). `
      : '. ') +
    `The proxy forwards every request unchanged to ${DEFAULT_BASE_URL}, except that it sends the fast rows as the real model with speed "fast". ` +
    "It does that whatever Claude Code's own fast-mode setting for your organization says. " +
    "Claude Code (extension and command line) and VS Code's Claude agent read the same file: they all get the rows, " +
    'and they reach the API only while a VS Code window with Fast Claude enabled is open. ' +
    '"Fast Claude: Remove Fast Models from Claude Code" takes the entries out again.'
  );
}

/** The confirmation text: every change the plan makes, including where the key ends up. */
export function describeOnboardingPlan(plan: OnboardingPlan, state: OnboardingState): string {
  const steps: string[] = [];
  if (plan.askForKey) {
    steps.push("Ask for your Anthropic API key and store it in VS Code's secret storage, for the Fast Claude models in Copilot Chat.");
  }
  if (plan.shareKey) {
    steps.push(
      `Set the user environment variable ${API_KEY_ENV_VAR} to that key, so VS Code's Claude agent can use it` +
        (plan.claudeCodeSignIn ? ' (Claude Code reads it through the sign-in entry below). ' : '. ') +
        'The variable is stored unencrypted in your user profile. Every program you run can read it and bill requests to the key. ' +
        '"Fast Claude: Clear Anthropic API Key" removes it again.',
    );
  }
  if (plan.enableShim) {
    steps.push(
      `Turn on fast mode for VS Code's Claude agent (fast-mode pricing). ` +
        (state.keyEnv.automatic
          ? `This sets the user environment variable ${SDK_ROOT_ENV_VAR} for every VS Code installation of your user. `
          : `You then set the environment variable ${SDK_ROOT_ENV_VAR} yourself (Fast Claude shows the exact step). `) +
        '"Fast Claude: Disable Fast Mode for Claude Agent" turns it off again.' +
        (state.sdkVersion ? ` ${describeSdkChoice(state.sdkVersion)}` : ''),
    );
  }
  if (plan.claudeCode) {
    steps.push(
      describeClaudeCodeStep(state.claudeCode.file, plan.claudeCodeSignIn) +
        (plan.claudeCodeSignIn ? ' Claude Code then uses the key instead of a claude.ai sign-in.' : ''),
    );
  }
  const notes: string[] = [];
  if (!state.keyEnv.automatic && !state.keyEnv.inProcess && state.keyEnv.user === 'absent') {
    notes.push(
      `Fast Claude does not write the environment on this OS: set ${API_KEY_ENV_VAR} in your environment yourself ` +
        "if VS Code's Claude agent and the Claude Code extension should use the key.",
    );
  }
  if (plan.needsRestart) notes.push('The changes apply after you quit VS Code completely and start it again.');
  return ['Fast Claude will:', ...steps.map((s) => `• ${s}`), ...notes].join('\n\n');
}

export function describeShareResult(result: ShareResult): string {
  switch (result) {
    case 'set':
      return `${API_KEY_ENV_VAR} is set in your user environment.`;
    case 'unchanged':
      return `${API_KEY_ENV_VAR} already held this key.`;
    case 'foreign':
      return `${API_KEY_ENV_VAR} already holds another value in your user environment. Fast Claude left it unchanged, so the Claude agent and Claude Code use that one.`;
    case 'manual':
      return `Set ${API_KEY_ENV_VAR} in your environment yourself so the Claude agent and Claude Code can use the key.`;
  }
}
