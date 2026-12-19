// Human-readable status of both halves, shared by the status bar tooltip and the status view.
// VS Code-free so the wording can be unit-tested.
import type { ClaudeCodeStatus } from './claudeCode/fastModels';
import type { ProxyRequestInfo } from './claudeCode/proxy';
import type { CostBucket, CostSource, CostSummary, SourceCost } from './costTracker';
import { API_MODEL, type LastRequestInfo, type SpeedState } from './provider/types';
import { restartStep, type ApiKeyEnvStatus, type ShimStatus } from './shim';

/** "Quit VS Code completely and start it again" (Linux: after a new login), to start a sentence. */
function restartNow(platform: NodeJS.Platform): string {
  const step = restartStep(platform);
  return step.charAt(0).toUpperCase() + step.slice(1);
}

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
  if (info.model && !info.model.startsWith(info.requestedModel ?? API_MODEL)) parts.push(`answered by ${info.model}`);
  if (info.outputTokens !== undefined) {
    const input = info.inputTokens !== undefined ? `${formatCount(info.inputTokens)} input / ` : '';
    parts.push(`${input}${formatCount(info.outputTokens)} output tokens`);
  }
  if (info.tokensPerSecond !== undefined) parts.push(`${info.tokensPerSecond.toFixed(1)} tokens/s`);
  if (info.costUsd !== undefined) parts.push(`about ${formatUsd(info.costUsd)}`);
  return parts.join(', ');
}

export function formatUsd(usd: number): string {
  return usd > 0 && usd < 0.01 ? '<$0.01' : `$${usd.toFixed(2)}`;
}

function formatCount(n: number): string {
  return n.toLocaleString('en-US');
}

export function describeCostBucket(bucket: CostBucket): string {
  if (bucket.requests === 0) return 'no requests yet';
  const cached = bucket.cacheReadTokens > 0 ? ` (${formatCount(bucket.cacheReadTokens)} cached)` : '';
  const parts = [
    formatUsd(bucket.usd),
    `${bucket.requests} request${bucket.requests === 1 ? '' : 's'}`,
    `${formatCount(bucket.inputTokens)} input${cached} / ${formatCount(bucket.outputTokens)} output tokens`,
  ];
  if (bucket.unpriced > 0) parts.push(`${bucket.unpriced} not priced (unknown model)`);
  return parts.join(', ');
}

export const COST_SOURCE_LABELS: Record<CostSource, string> = {
  copilot: 'Copilot Chat',
  claudeAgent: 'Claude agent',
  claudeCode: 'Claude Code',
  test: 'Test and benchmark',
};

export function describeSourceCost(s: SourceCost): string {
  const requests = `${formatCount(s.total.requests)} request${s.total.requests === 1 ? '' : 's'}`;
  return `today ${formatUsd(s.today.usd)}, this month ${formatUsd(s.month.usd)}, total ${formatUsd(s.total.usd)} (${requests})`;
}

export function describeShimState(status: ShimStatus, platform: NodeJS.Platform = process.platform): string {
  switch (status.state) {
    case 'not-installed':
      return status.platformSupported ? 'Off (run "Fast Claude: Enable Fast Mode for Claude Agent")' : 'Off';
    case 'pending-restart':
      return `Set up. ${restartNow(platform)} to load it.`;
    case 'active':
      return status.fastMode
        ? 'Active, fast mode on for new sessions'
        : 'Active, fast mode off for new sessions (setting fastOpus.claudeAgent.fastMode)';
    case 'disabled-pending-restart':
      // On Linux the variable stays in the login session, so a VS Code restart alone does not drop it.
      return `Disabled${status.fastMode ? '' : ' (fast mode already off)'}. The shim stays loaded until you ${restartStep(platform)}.`;
    case 'foreign-override':
      return 'Not used: VSCODE_AGENT_HOST_CLAUDE_SDK_ROOT points at another SDK (left alone)';
    case 'error':
      return 'Needs attention (see problems)';
  }
}

/** The SDK version the shim loads next to the one VS Code ships, and what the setting asks for. */
export function describeSdkVersions(status: ShimStatus): string | undefined {
  if (!status.shimSdkVersion && !status.expectedSdkVersion) return undefined;
  const checkedAt = status.wantedSdkVersion === 'latest' && status.sdkCheckedAt ? Date.parse(status.sdkCheckedAt) : Number.NaN;
  const checked = Number.isNaN(checkedAt) ? '' : `, npm checked ${new Date(checkedAt).toLocaleString()}`;
  const asked = status.wantedSdkVersion ? `setting fastOpus.claudeAgent.sdkVersion = ${status.wantedSdkVersion}${checked}` : undefined;
  // One agent host serves every window of this VS Code and keeps the copy it started with.
  const loaded =
    status.loadedSdkVersion && status.shimSdkVersion && status.loadedSdkVersion !== status.shimSdkVersion
      ? `; this VS Code has ${status.loadedSdkVersion} loaded until its agent host restarts`
      : '';
  if (status.sdkChosen) return `shim ${status.shimSdkVersion ?? '-'} (${asked ?? 'chosen'}), VS Code ships ${status.expectedSdkVersion ?? '-'}${loaded}`;
  return `shim ${status.shimSdkVersion ?? '-'}, VS Code expects ${status.expectedSdkVersion ?? '-'}${asked ? ` (${asked}: nothing newer in use)` : ''}${loaded}`;
}

/**
 * The SDK version that is set up but not in use yet: the agent host of this VS Code is running and
 * started with another one. Undefined when there is nothing to restart for.
 */
export function sdkWaitingForAgentHost(status: ShimStatus): string | undefined {
  const { shimSdkVersion: ready, loadedSdkVersion: loaded } = status;
  return status.state === 'active' && ready && loaded && ready !== loaded ? ready : undefined;
}

/** Whether VS Code's Claude agent and Claude Code's sign-in entry have a key in their environment. */
export function describeKeyEnv(status: ApiKeyEnvStatus, platform: NodeJS.Platform = process.platform): string {
  const restart = status.inProcess ? '' : ` ${restartNow(platform)} to load it.`;
  switch (status.user) {
    case 'owned':
      return `ANTHROPIC_API_KEY set by Fast Claude in your user environment.${restart}`;
    case 'foreign':
      return `ANTHROPIC_API_KEY is set in your user environment (not by Fast Claude).${restart}`;
    case 'absent':
      return status.inProcess
        ? 'Using a key or auth token from the environment VS Code was started with'
        : 'Not in the environment ("Fast Claude: Set Up" adds it)';
  }
}

/** The fast rows in Claude Code's model picker, and whether the proxy they need is running. */
export function describeClaudeCodeFastModels(status: ClaudeCodeStatus): string {
  const { settings, proxy } = status;
  switch (settings.state) {
    case 'unreadable':
    case 'blocked':
      return `Not added: ${settings.problem ?? 'the settings file cannot be changed'}`;
    case 'off':
      return 'Off ("Fast Claude: Add Fast Models to Claude Code" adds them)';
    case 'on': {
      const rows = `${settings.rows} fast model${settings.rows === 1 ? '' : 's'} in the picker`;
      const at = settings.proxyUrl ?? 'the local proxy';
      const serves = (proxy.kind === 'listening' || proxy.kind === 'elsewhere') && proxy.url === settings.proxyUrl;
      if (serves) return `On: ${rows}, proxy at ${at}${proxy.kind === 'elsewhere' ? ' (served by another VS Code window)' : ''}`;
      const again = 'Run "Fast Claude: Add Fast Models to Claude Code" again';
      if (proxy.kind === 'port-busy') return `Not working: another program uses ${at}, so Claude Code cannot reach the API. ${again} to move to a free port.`;
      if (proxy.kind === 'error') return `Not working: the proxy at ${at} could not start (${proxy.message}), so Claude Code cannot reach the API. ${again}.`;
      return `On: ${rows}; the proxy at ${at} is starting`;
    }
  }
}

/** How Claude Code gets its credential, as far as the settings file says. */
export function describeClaudeCodeSignIn(
  signIn: ClaudeCodeStatus['settings']['signIn'],
  keyEnv: ApiKeyEnvStatus,
  platform: NodeJS.Platform = process.platform,
): string {
  switch (signIn) {
    case 'helper':
      return keyEnv.user === 'absent'
        ? 'The sign-in entry is in place, but ANTHROPIC_API_KEY is not in your user environment ("Fast Claude: Set Up" adds it)'
        : `Signs in with ANTHROPIC_API_KEY from the environment.${keyEnv.inProcess ? '' : ` ${restartNow(platform)} to load the key.`}`;
    case 'other':
      return 'Uses the apiKeyHelper that was already in the settings file (left alone)';
    case 'none':
      return 'No sign-in entry from Fast Claude; Claude Code uses its own sign-in';
  }
}

export function describeProxyRequest(info: ProxyRequestInfo | undefined): string | undefined {
  return info ? `${clock(info.at)}: ${info.model}, speed ${info.speed}, HTTP ${info.status}` : undefined;
}

export function describeShimActivity(status: ShimStatus): string | undefined {
  const a = status.lastActivity;
  const lines: string[] = [];
  if (a) {
    const when = Number.isNaN(Date.parse(a.at)) ? a.at : new Date(a.at).toLocaleString();
    const how = a.fastMode ? 'applied' : a.skipped === 'copilot-routed' ? 'not applied (routed through GitHub Copilot)' : 'not applied';
    lines.push(`Last Claude agent call: ${when}, ${a.fn}${a.model ? ` (${a.model})` : ''}, fast mode ${how}`);
    if (a.expectedSdk && a.sdk && a.expectedSdk !== a.sdk) {
      lines.push(`The agent host loaded Claude Agent SDK ${a.sdk} although VS Code expects ${a.expectedSdk}; the next start after Fast Claude updates the shim fixes this.`);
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

export function buildTooltipMarkdown(
  speed: SpeedState,
  last: LastRequestInfo | undefined,
  shim: ShimStatus | undefined,
  cost?: CostSummary,
): string {
  const lines: string[] = ['**Fast Claude**', '', `**Copilot Chat:** ${escapeMarkdown(describeSpeedState(speed))}`];
  const lastText = describeLastRequest(last);
  if (lastText) lines.push('', `Last request ${escapeMarkdown(lastText)}`);
  if (cost && cost.total.requests > 0) {
    lines.push(
      '',
      `**Estimated cost:** today ${escapeMarkdown(formatUsd(cost.today.usd))}, this month ${escapeMarkdown(formatUsd(cost.month.usd))}, ` +
        `this session ${escapeMarkdown(formatUsd(cost.session.usd))}`,
    );
  }
  lines.push('', `**Claude agent:** ${shim ? escapeMarkdown(describeShimState(shim)) : 'checking...'}`);
  const activity = shim ? describeShimActivity(shim) : undefined;
  if (activity) lines.push('', escapeMarkdown(activity));
  for (const problem of shim?.problems ?? []) lines.push('', `$(warning) ${escapeMarkdown(problem)}`);
  lines.push('', 'Click for status and actions.');
  return lines.join('\n');
}

/** Tooltip of the cost status bar item: a table of cost and token counts per period. */
export function buildCostTooltipMarkdown(cost: CostSummary, last: LastRequestInfo | undefined): string {
  const lines: string[] = ['**Fast Claude estimated cost**', ''];
  if (cost.total.requests === 0 && !last) {
    lines.push('No requests counted yet.');
  } else {
    const row = (label: string, usd: string, requests: number, input: number, cacheRead: number, cacheWrite: number, output: number): string =>
      `| ${escapeMarkdown(label)} | ${escapeMarkdown(usd)} | ${[requests, input, cacheRead, cacheWrite, output].map(formatCount).join(' | ')} |`;
    const bucketRow = (label: string, b: CostBucket): string =>
      row(label, formatUsd(b.usd), b.requests, b.inputTokens, b.cacheReadTokens, b.cacheWriteTokens, b.outputTokens);
    lines.push('| | Cost | Requests | Input | Cache read | Cache write | Output |', '|:--|--:|--:|--:|--:|--:|--:|');
    if (last) {
      const usd = last.costUsd !== undefined ? formatUsd(last.costUsd) : 'not priced';
      lines.push(row('Last Copilot Chat request', usd, 1, last.inputTokens ?? 0, last.cacheReadTokens ?? 0, last.cacheWriteTokens ?? 0, last.outputTokens ?? 0));
    }
    lines.push(bucketRow('Since this window opened', cost.session), bucketRow('Today', cost.today));
    for (const s of cost.sources) {
      if (s.today.requests > 0) lines.push(bucketRow(`Today: ${COST_SOURCE_LABELS[s.source]}`, s.today));
    }
    lines.push(
      bucketRow('This month', cost.month),
      bucketRow(`Since ${new Date(cost.since).toLocaleDateString()}`, cost.total),
      '',
      'Token counts; Input includes cache reads and cache writes.',
    );
    if (cost.total.unpriced > 0) lines.push('', `${cost.total.unpriced} request(s) from a model without a known price are not in the cost.`);
  }
  lines.push(
    '',
    'Counts the Fast Claude models in Copilot Chat, fast-mode requests of the Claude agent and Claude Code (read from their session logs), ' +
      'and Test Fast Mode and benchmark runs. List prices; your Anthropic invoice is authoritative.',
    '',
    'Click for status and actions.',
  );
  return lines.join('\n');
}
