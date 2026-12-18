// Loading a Claude Agent SDK that was updated while VS Code runs: the agent host keeps the copy it
// started with, so it has to start again. VS Code can restart it alone, without quitting.
import * as vscode from 'vscode';
import { describeError, type Logger } from './log';
import type { ClaudeAgentShimManager, ShimStatus } from './shim';
import { sdkWaitingForAgentHost } from './statusText';

/** VS Code's "Developer: Restart Local Agent Host". Not part of the extension API, so it is looked up before use. */
export const RESTART_AGENT_HOST_COMMAND = 'workbench.action.chat.restartLocalAgentHost';
export const RESTART_AGENT_HOST_LABEL = 'Restart Agent Host';
const QUIT_LABEL = 'Quit VS Code';
/** A restarted agent host imports the shim within a second; this is how long that is waited for. */
const RESTART_WAIT_MS = 20_000;

export interface AgentHostRestartHost {
  readonly shim: ClaudeAgentShimManager;
  readonly log: Logger;
  refreshShimStatus(): Promise<ShimStatus>;
}

export async function canRestartAgentHost(): Promise<boolean> {
  return (await vscode.commands.getCommands(true)).includes(RESTART_AGENT_HOST_COMMAND);
}

/**
 * Restarts the agent host of this VS Code (all its windows share it) and reports which SDK version
 * the new one loaded. Agent sessions that are running in it are interrupted.
 */
export async function restartAgentHost(host: AgentHostRestartHost): Promise<void> {
  const before = await host.shim.loadedAgentHost();
  host.log.info(`Restarting the agent host (pid ${before?.pid ?? 'unknown'}, Claude Agent SDK ${before?.sdkVersion ?? 'unknown'}).`);
  const after = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Fast Claude: restarting the agent host...' }, async () => {
    await vscode.commands.executeCommand(RESTART_AGENT_HOST_COMMAND);
    return host.shim.agentHostAfterRestart(before?.pid, RESTART_WAIT_MS);
  });
  const status = await host.refreshShimStatus();
  if (after) {
    host.log.info(`The agent host restarted (pid ${after.pid}) with Claude Agent SDK ${after.sdkVersion}.`);
    void vscode.window.showInformationMessage(`Fast Claude: the Claude agent now runs Claude Agent SDK ${after.sdkVersion}.`);
    return;
  }
  host.log.warn('The agent host did not load the Claude Agent SDK again after the restart was requested.');
  void vscode.window.showInformationMessage(
    `Fast Claude: the restart was requested. The Claude agent loads Claude Agent SDK ${status.shimSdkVersion ?? '-'} when its agent host starts; ` +
      'if "Fast Claude: Show Status" still shows the old version after your next Claude agent session, quit VS Code completely and start it again.',
  );
}

/**
 * Tells the user that `status.shimSdkVersion` is set up but not loaded yet, with the button that
 * loads it: a restart of the agent host where VS Code has that command and the shim is loaded, else
 * quitting VS Code. Never throws.
 */
export async function offerSdkRestart(host: AgentHostRestartHost, status: ShimStatus, problem = ''): Promise<void> {
  try {
    const version = status.shimSdkVersion ?? '-';
    const tail = problem ? ` ${problem}` : '';
    if (status.state !== 'active' || !(await canRestartAgentHost())) {
      const choice = await vscode.window.showInformationMessage(
        `Fast Claude: the Claude agent uses Claude Agent SDK ${version} after you quit VS Code completely and start it again.${tail}`,
        QUIT_LABEL,
      );
      if (choice === QUIT_LABEL) await vscode.commands.executeCommand('workbench.action.quit');
      return;
    }
    const waiting = sdkWaitingForAgentHost(status);
    host.log.info(`Offering to restart the agent host: Claude Agent SDK ${version} is set up, ${status.loadedSdkVersion ?? 'none'} is loaded.`);
    const choice = await vscode.window.showInformationMessage(
      (waiting
        ? `Fast Claude: Claude Agent SDK ${waiting} is ready, and the Claude agent of this VS Code still runs ${status.loadedSdkVersion ?? '-'}. `
        : `Fast Claude: the Claude agent uses Claude Agent SDK ${version} the next time its agent host starts. `) +
        `Restarting the agent host loads it now and interrupts agent sessions that are running; otherwise it loads the next time VS Code starts.${tail}`,
      RESTART_AGENT_HOST_LABEL,
      'Later',
    );
    if (choice === RESTART_AGENT_HOST_LABEL) await restartAgentHost(host);
  } catch (err) {
    host.log.warn(`Could not restart the agent host: ${describeError(err)}`);
    void vscode.window.showWarningMessage(
      `Fast Claude: the agent host could not be restarted (${describeError(err)}). Quit VS Code completely and start it again to load the new Claude Agent SDK.`,
    );
  }
}
