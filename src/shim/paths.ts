import * as os from 'node:os';
import * as path from 'node:path';

/**
 * Per-user data root for Fast Claude: %LOCALAPPDATA%/fast-opus on Windows,
 * $XDG_DATA_HOME/fast-opus (default ~/.local/share/fast-opus) elsewhere.
 * Must not depend on VS Code so the uninstall hook can compute it too.
 */
export function defaultFastOpusHome(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, homeDir: string = os.homedir()): string {
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || path.win32.join(homeDir, 'AppData', 'Local');
    return path.win32.join(local, 'fast-opus');
  }
  const dataHome = env.XDG_DATA_HOME || path.posix.join(homeDir, '.local', 'share');
  return path.posix.join(dataHome, 'fast-opus');
}
