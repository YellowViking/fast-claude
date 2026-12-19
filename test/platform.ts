// Where things are on each OS, for the tests that run real programs (the Claude Code CLI, VS Code).
// The tests themselves are the same on every OS; only these lookups differ.
import * as os from 'node:os';
import * as path from 'node:path';

/** The user data directory of an installed VS Code Stable. */
export function vscodeUserDataDir(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, homeDir: string = os.homedir()): string {
  if (platform === 'win32') return path.join(env.APPDATA ?? path.join(homeDir, 'AppData', 'Roaming'), 'Code');
  if (platform === 'darwin') return path.join(homeDir, 'Library', 'Application Support', 'Code');
  return path.join(env.XDG_CONFIG_HOME || path.join(homeDir, '.config'), 'Code');
}

/** The main executable of an installed VS Code Stable, as @vscode/test-electron starts it. */
export function defaultVsCodeExecutable(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  if (platform === 'win32') {
    return env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'Programs', 'Microsoft VS Code', 'Code.exe') : 'C:/Program Files/Microsoft VS Code/Code.exe';
  }
  if (platform === 'darwin') return '/Applications/Visual Studio Code.app/Contents/MacOS/Code';
  return '/usr/share/code/code';
}

/**
 * A directory for temp files on the volume VS Code's SDK cache is on, so that the SDK store can
 * hard-link the cached copy instead of copying about 290 MB.
 */
export function tempBaseNearUserData(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, homeDir: string = os.homedir()): string {
  if (platform === 'win32') return path.join(env.LOCALAPPDATA ?? path.join(homeDir, 'AppData', 'Local'), 'Temp');
  // /tmp is often a file system of its own on Linux; macOS keeps its temp folder on the data volume.
  return platform === 'darwin' ? os.tmpdir() : env.XDG_CACHE_HOME || path.join(homeDir, '.cache');
}

/** Home, config and temp directories under `root` for a program that must not read the real ones. */
export function isolatedUserDirs(root: string): Record<string, string> {
  const home = path.join(root, 'user');
  const temp = path.join(root, 'tmp');
  return {
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'),
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    TEMP: temp,
    TMP: temp,
    TMPDIR: temp,
  };
}

/** Non-secret variables a program needs to find its shell, Git and the system libraries. */
export const SYSTEM_ENV_KEYS = [
  'PATH', 'SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATHEXT', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS', 'SHELL', 'USER', 'LOGNAME', 'LANG', 'LC_ALL',
] as const;

export function systemEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return Object.fromEntries(SYSTEM_ENV_KEYS.flatMap((k) => (env[k] === undefined ? [] : [[k, env[k]]])));
}