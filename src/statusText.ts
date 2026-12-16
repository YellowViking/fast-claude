// Human-readable status of both halves, shared by the status bar tooltip and the status view.
// VS Code-free so the wording can be unit-tested.
import { API_MODEL, type LastRequestInfo, type SpeedState } from './provider/types';
import type { ShimStatus } from './shim';

function clock(ms: number): string {
  return new Date(ms).toLocaleTimeString();
}

export function describeSpeedState(state: SpeedState): string {
  switch (state.kind) {
    case 'fast':
      return 'Fast mode';
    case 'cooldown':
      return `Standard speed until ${clock(state.until)} (fast mode: ${state.reason})`;
    case 'standard-only':
      return (
        `Standard speed only (the API rejected fast mode: ${state.reason}). ` +
        'A new API key, a changed Copilot setting, a Test Fast Mode run served fast, or a reload tries fast again.'
      );
  }
}

export function describeLastRequest(info: LastRequestInfo | undefined): string | undefined {
  if (!info) return undefined;
  const parts = [`${clock(info.at)}: requested ${info.requestedSpeed}, served ${info.observedSpeed ?? 'unknown'}`];
  // After a refusal fallback (including sticky routing) another model answers at its own speed and price.
  if (info.model && !info.model.startsWith(API_MODEL)) parts.push(`answered by ${info.model}`);
  if (info.outputTokens !== undefined) parts.push(`${info.outputTokens} output tokens`);
  if (info.tokensPerSecond !== undefined) parts.push(`${info.tokensPerSecond.toFixed(1)} tokens/s`);
  return parts.join(', ');
}

export function describeShimState(status: ShimStatus): string {
  switch (status.state) {
    case 'not-installed':
      return status.platformSupported ? 'Off (run "Fast Opus: Enable Fast Mode for Claude Agent")' : 'Off';
    case 'pending-restart':
      return 'Set up. Quit VS Code completely and start it again to load it.';
    case 'active':
      return status.fastMode
        ? 'Active, fast mode on for new sessions'
        : 'Active, fast mode off for new sessions (setting fastOpus.claudeAgent.fastMode)';
    case 'disabled-pending-restart':
      return status.fastMode
        ? 'Disabled. The shim stays loaded until VS Code restarts.'
        : 'Disabled (fast mode already off). The shim stays loaded until VS Code restarts.';
    case 'foreign-override':
      return 'Not used: VSCODE_AGENT_HOST_CLAUDE_SDK_ROOT points at another SDK (left alone)';
    case 'error':
      return 'Needs attention (see problems)';
  }
}

export function describeShimActivity(status: ShimStatus): string | undefined {
  const a = status.lastActivity;
  const lines: string[] = [];
  if (a) {
    const when = Number.isNaN(Date.parse(a.at)) ? a.at : new Date(a.at).toLocaleString();
    const how = a.fastMode ? 'applied' : a.skipped === 'copilot-routed' ? 'not applied (routed through GitHub Copilot)' : 'not applied';
    lines.push(`Last Claude agent call: ${when}, ${a.fn}${a.model ? ` (${a.model})` : ''}, fast mode ${how}`);
    if (a.expectedSdk && a.sdk && a.expectedSdk !== a.sdk) {
      lines.push(`The agent host loaded Claude Agent SDK ${a.sdk} although VS Code expects ${a.expectedSdk}; the next start after Fast Opus updates the shim fixes this.`);
    }
  }
  if (status.state === 'active' && status.agentHostConfirmed === false) {
    lines.push('No Claude agent session has used the shim since VS Code started.');
  }
  return lines.length > 0 ? lines.join('\n') : undefined;
}

export type StatusSeverity = 'ok' | 'warning';

export function statusSeverity(speed: SpeedState, shim: ShimStatus | undefined): StatusSeverity {
  if (speed.kind !== 'fast') return 'warning';
  if (!shim) return 'ok';
  return shim.state === 'error' || shim.state === 'pending-restart' || shim.state === 'disabled-pending-restart' ? 'warning' : 'ok';
}

/** Escapes text for a MarkdownString (status bar tooltips render markdown). */
export function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_{}[\]()#+\-.!|<>]/g, '\\$&');
}

export function buildTooltipMarkdown(speed: SpeedState, last: LastRequestInfo | undefined, shim: ShimStatus | undefined): string {
  const lines: string[] = ['**Fast Opus**', '', `**Copilot Chat:** ${escapeMarkdown(describeSpeedState(speed))}`];
  const lastText = describeLastRequest(last);
  if (lastText) lines.push('', `Last request ${escapeMarkdown(lastText)}`);
  lines.push('', `**Claude agent:** ${shim ? escapeMarkdown(describeShimState(shim)) : 'checking...'}`);
  const activity = shim ? describeShimActivity(shim) : undefined;
  if (activity) lines.push('', escapeMarkdown(activity));
  for (const problem of shim?.problems ?? []) lines.push('', `$(warning) ${escapeMarkdown(problem)}`);
  lines.push('', 'Click for status and actions.');
  return lines.join('\n');
}
