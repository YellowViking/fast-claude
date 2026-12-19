// Logic of the `vscode:uninstall` hook, kept as a function so it can be tested.
import { ClaudeCodeSettings } from '../claudeCode/settings';
import { API_KEY_ENV_VAR, ApiKeyEnv } from './apiKeyEnv';
import { SDK_ROOT_ENV_VAR, createDefaultUserEnvVar, restartStep, type UserEnvVar } from './envVar';
import { samePath } from './fsUtil';
import { defaultFastOpusHome } from './paths';
import { clearInstanceFastModes, markDisabled, readShimConfig, shimRootFor, writeShimConfig } from './shimFiles';

export interface UninstallDeps {
  home?: string;
  envVar?: UserEnvVar;
  print?: (line: string) => void;
}

/**
 * Unsets the user env var when it points at our shim root, removes ANTHROPIC_API_KEY when Fast
 * Claude set it, takes Fast Claude's entries out of Claude Code's settings file (without the
 * extension nothing serves the proxy address, so Claude Code could not reach the API), and turns
 * fastMode off in the shim config. Shim files are kept: the still-running
 * VS Code may point at them until it restarts. Other VS Code installations that still have Fast
 * Claude share these files; the "disabled" marker keeps them from turning fast mode back on until
 * one of them runs Enable.
 * Never throws; returns the lines it printed.
 */
export async function runUninstall(deps: UninstallDeps = {}): Promise<string[]> {
  const lines: string[] = [];
  const print = (line: string): void => {
    lines.push(line);
    try {
      (deps.print ?? console.log)(line);
    } catch {
      // printing must not fail the hook
    }
  };
  try {
    const home = deps.home ?? defaultFastOpusHome();
    const shimRoot = shimRootFor(home);
    const envVar = deps.envVar ?? createDefaultUserEnvVar();

    try {
      const current = await envVar.get(SDK_ROOT_ENV_VAR);
      if (current && samePath(current, shimRoot)) {
        await envVar.unset(SDK_ROOT_ENV_VAR);
        print(`fast-opus: removed user environment variable ${SDK_ROOT_ENV_VAR} (applies after you ${restartStep()}).`);
      } else if (current) {
        print(`fast-opus: ${SDK_ROOT_ENV_VAR} points elsewhere (${current}); left unchanged.`);
      } else {
        print(`fast-opus: ${SDK_ROOT_ENV_VAR} is not set; nothing to remove.`);
      }
    } catch (err) {
      print(`fast-opus: could not update ${SDK_ROOT_ENV_VAR}: ${(err as Error).message}`);
    }

    try {
      const result = await new ApiKeyEnv(home, envVar).unshare();
      if (result === 'removed') print(`fast-opus: removed user environment variable ${API_KEY_ENV_VAR} (set by Fast Claude).`);
      else if (result === 'kept') print(`fast-opus: ${API_KEY_ENV_VAR} was not set by Fast Claude; left unchanged.`);
    } catch (err) {
      print(`fast-opus: could not update ${API_KEY_ENV_VAR}: ${(err as Error).message}`);
    }

    try {
      const settings = new ClaudeCodeSettings({ home });
      const applied = await settings.applied();
      if (applied && (await settings.remove())) print(`fast-opus: removed the fast models, the proxy address and the sign-in entry from ${applied.file}.`);
    } catch (err) {
      print(`fast-opus: could not update Claude Code's settings file: ${(err as Error).message}`);
    }

    try {
      const config = await readShimConfig(shimRoot);
      if (config) {
        // The marker first, as Disable does: a window that is regenerating the config right now sees it.
        await markDisabled(home);
        if (config.fastMode) await writeShimConfig(shimRoot, { ...config, fastMode: false });
        // This VS Code's own value would outlive its Fast Claude. Others write theirs again at their next start.
        await clearInstanceFastModes(shimRoot);
        print(`fast-opus: Claude agent fast mode turned off in ${shimRoot}; shim files kept until VS Code restarts.`);
      } else {
        print('fast-opus: no Claude agent shim config found.');
      }
    } catch (err) {
      print(`fast-opus: could not update the shim config: ${(err as Error).message}`);
    }
  } catch (err) {
    print(`fast-opus: uninstall cleanup failed: ${(err as Error).message}`);
  }
  return lines;
}
