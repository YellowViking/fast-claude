// What "Fast Claude: Set Up" has to do, decided from the current state, and how it is worded.
// VS Code-free so it can be unit-tested.
import { API_KEY_ENV_VAR, SDK_ROOT_ENV_VAR, type ApiKeyEnvStatus, type ShareResult, type ShimStatus } from './shim';

export interface OnboardingState {
  /** A key is in VS Code's secret storage. */
  hasStoredKey: boolean;
  keyEnv: ApiKeyEnvStatus;
  shim: Pick<ShimStatus, 'state' | 'sdkTarget'>;
}

export interface OnboardingPlan {
  /** No key anywhere: ask for one and store it. */
  askForKey: boolean;
  /** Put the key into the user environment variable ANTHROPIC_API_KEY. */
  shareKey: boolean;
  /** Set up the Claude agent shim. */
  enableShim: boolean;
  /** Only a full VS Code restart applies what is, or will be, in the user environment. */
  needsRestart: boolean;
}

export function planOnboarding(state: OnboardingState): OnboardingPlan {
  const { keyEnv, shim } = state;
  const keyInEnvironment = keyEnv.user !== 'absent' || keyEnv.inProcess;
  const askForKey = !state.hasStoredKey && !keyInEnvironment;
  // A key that is already in the environment, whoever put it there, is left alone.
  const shareKey = keyEnv.automatic && !keyInEnvironment;
  // 'error' is left to Repair, and a foreign override is never touched.
  const enableShim = shim.sdkTarget !== undefined && (shim.state === 'not-installed' || shim.state === 'disabled-pending-restart');
  return {
    askForKey,
    shareKey,
    enableShim,
    needsRestart: shareKey || enableShim || shim.state === 'pending-restart' || (keyEnv.user !== 'absent' && !keyEnv.inProcess),
  };
}

export function hasOnboardingWork(plan: OnboardingPlan): boolean {
  return plan.askForKey || plan.shareKey || plan.enableShim;
}

/** The confirmation text: every change the plan makes, including where the key ends up. */
export function describeOnboardingPlan(plan: OnboardingPlan, state: OnboardingState): string {
  const steps: string[] = [];
  if (plan.askForKey) {
    steps.push("Ask for your Anthropic API key and store it in VS Code's secret storage, for the Fast Claude models in Copilot Chat.");
  }
  if (plan.shareKey) {
    steps.push(
      `Set the user environment variable ${API_KEY_ENV_VAR} to that key, so VS Code's Claude agent and the Claude Code extension can use it. ` +
        'The variable is stored unencrypted in your user profile. Every program you run can read it and bill requests to the key, ' +
        'and Claude Code then uses the key instead of a claude.ai sign-in. "Fast Claude: Clear Anthropic API Key" removes it again.',
    );
  }
  if (plan.enableShim) {
    steps.push(
      `Turn on fast mode for VS Code's Claude agent (fast-mode pricing). ` +
        (state.keyEnv.automatic
          ? `This sets the user environment variable ${SDK_ROOT_ENV_VAR} for every VS Code installation of your user. `
          : `You then set the environment variable ${SDK_ROOT_ENV_VAR} yourself (Fast Claude shows the exact step). `) +
        '"Fast Claude: Disable Fast Mode for Claude Agent" turns it off again.',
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
