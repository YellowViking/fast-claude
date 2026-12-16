// Logic of the `vscode:uninstall` hook, kept as a function so it can be tested.
import { SDK_ROOT_ENV_VAR, createDefaultUserEnvVar, type UserEnvVar } from './envVar';
import { samePath } from './fsUtil';
import { defaultFastOpusHome } from './paths';
import { readShimConfig, shimRootFor, writeShimConfig } from './shimFiles';

export interface UninstallDeps {
  home?: string;
  envVar?: UserEnvVar;
  print?: (line: string) => void;
}

/**
 * Unsets the user env var when it points at our shim root and turns fastMode off in the shim
 * config. Shim files are kept: the still-running VS Code may point at them until it restarts.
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
        print(`fast-opus: removed user environment variable ${SDK_ROOT_ENV_VAR} (restart VS Code to apply).`);
      } else if (current) {
        print(`fast-opus: ${SDK_ROOT_ENV_VAR} points elsewhere (${current}); left unchanged.`);
      } else {
        print(`fast-opus: ${SDK_ROOT_ENV_VAR} is not set; nothing to remove.`);
      }
    } catch (err) {
      print(`fast-opus: could not update ${SDK_ROOT_ENV_VAR}: ${(err as Error).message}`);
    }

    try {
      const config = await readShimConfig(shimRoot);
      if (config) {
        if (config.fastMode) await writeShimConfig(shimRoot, { ...config, fastMode: false });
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
