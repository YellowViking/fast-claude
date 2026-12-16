// Persistent user-level environment variables. VS Code's main process (and so its agent host)
// only sees a new value after a full restart.
import { execFile as nodeExecFile } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export const SDK_ROOT_ENV_VAR = 'VSCODE_AGENT_HOST_CLAUDE_SDK_ROOT';

export interface UserEnvVar {
  get(name: string): Promise<string | undefined>;
  set(name: string, value: string): Promise<void>;
  unset(name: string): Promise<void>;
  /** False when set/unset cannot be done automatically on this OS (they throw ManualEnvVarSetupError). */
  readonly automatic?: boolean;
}

/** Thrown by non-Windows setters: the user has to apply `instructions` themselves. */
export class ManualEnvVarSetupError extends Error {
  constructor(readonly instructions: string) {
    super(instructions);
    this.name = 'ManualEnvVarSetupError';
  }
}

export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; timeout: number; windowsHide: boolean },
) => Promise<{ stdout: string; stderr: string }>;

const defaultExecFile: ExecFileFn = (file, args, options) =>
  new Promise((resolve, reject) => {
    nodeExecFile(file, [...args], { ...options, encoding: 'utf8', maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${path.basename(file)} failed: ${err.message}${stderr ? `\n${String(stderr).trim()}` : ''}`));
      else resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
  });

const VALID_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function checkName(name: string): void {
  if (!VALID_NAME.test(name)) throw new Error(`Invalid environment variable name: ${name}`);
}

/**
 * Windows: [Environment]::SetEnvironmentVariable(name, value, 'User') writes HKCU\Environment
 * and broadcasts WM_SETTINGCHANGE. Name and value travel in environment variables of the
 * PowerShell child, never interpolated into the script.
 */
export function createWindowsUserEnvVar(execFile: ExecFileFn = defaultExecFile, baseEnv: NodeJS.ProcessEnv = process.env): UserEnvVar {
  const run = async (script: string, vars: Record<string, string>): Promise<string> => {
    const env: NodeJS.ProcessEnv = { ...baseEnv, ...vars };
    const { stdout } = await execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { env, timeout: 60_000, windowsHide: true },
    );
    return stdout;
  };
  return {
    automatic: true,
    async get(name) {
      checkName(name);
      const out = await run(
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $v = [Environment]::GetEnvironmentVariable($env:FAST_OPUS_ENV_NAME, 'User'); if ($null -ne $v) { [Console]::Out.Write($v) }",
        { FAST_OPUS_ENV_NAME: name },
      );
      return out.length > 0 ? out : undefined;
    },
    async set(name, value) {
      checkName(name);
      if (!value) throw new Error('Refusing to set an empty value (that would delete the variable).');
      await run("[Environment]::SetEnvironmentVariable($env:FAST_OPUS_ENV_NAME, $env:FAST_OPUS_ENV_VALUE, 'User')", {
        FAST_OPUS_ENV_NAME: name,
        FAST_OPUS_ENV_VALUE: value,
      });
    },
    async unset(name) {
      checkName(name);
      await run("[Environment]::SetEnvironmentVariable($env:FAST_OPUS_ENV_NAME, $null, 'User')", { FAST_OPUS_ENV_NAME: name });
    },
  };
}

/** Linux: systemd user environment.d file that we own. */
export function linuxEnvironmentDFile(homeDir: string = os.homedir(), env: NodeJS.ProcessEnv = process.env): string {
  const configHome = env.XDG_CONFIG_HOME || path.join(homeDir, '.config');
  return path.join(configHome, 'environment.d', 'fast-opus.conf');
}

/**
 * macOS and Linux: no automatic setter. get() reads what we can see (macOS: `launchctl getenv`,
 * read-only; Linux: our environment.d file); set()/unset() throw ManualEnvVarSetupError with
 * instructions. A value set some other way (a shell profile) stays invisible, so callers treat a
 * process that has the variable as authoritative on these platforms.
 */
export function createManualUserEnvVar(
  platform: NodeJS.Platform,
  homeDir: string = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
  execFile: ExecFileFn = defaultExecFile,
): UserEnvVar {
  const file = linuxEnvironmentDFile(homeDir, env);
  return {
    automatic: false,
    async get(name) {
      checkName(name);
      if (platform === 'darwin') {
        try {
          const { stdout } = await execFile('launchctl', ['getenv', name], { env: { PATH: env.PATH ?? '/usr/bin:/bin' }, timeout: 10_000, windowsHide: true });
          const value = stdout.replace(/\r?\n$/, '');
          return value.length > 0 ? value : undefined;
        } catch {
          return undefined;
        }
      }
      if (platform !== 'linux') return undefined;
      try {
        const text = await fsp.readFile(file, 'utf8');
        for (const line of text.split(/\r?\n/)) {
          const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
          if (m && m[1] === name) return m[2].replace(/^"(.*)"$/, '$1') || undefined;
        }
      } catch {
        // not configured
      }
      return undefined;
    },
    async set(name, value) {
      checkName(name);
      throw new ManualEnvVarSetupError(manualSetInstructions(platform, name, value, file));
    },
    async unset(name) {
      checkName(name);
      throw new ManualEnvVarSetupError(manualUnsetInstructions(platform, name, file));
    },
  };
}

export function manualSetInstructions(platform: NodeJS.Platform, name: string, value: string, linuxFile: string): string {
  if (platform === 'darwin') {
    return `Run: launchctl setenv ${name} "${value}"  then quit VS Code completely (Cmd+Q) and start it again from the Dock or Finder. ` +
      'launchctl settings do not survive a reboot; add the same command to a login item or LaunchAgent to keep it.';
  }
  return `Add the line ${name}="${value}" to ${linuxFile}, log out and back in, then start VS Code again. ` +
    `If you start VS Code from a shell, export ${name} in your shell profile instead.`;
}

export function manualUnsetInstructions(platform: NodeJS.Platform, name: string, linuxFile: string): string {
  if (platform === 'darwin') return `Run: launchctl unsetenv ${name}  then quit VS Code completely and start it again.`;
  return `Remove the ${name} line from ${linuxFile} (and any shell profile export), log out and back in, then start VS Code again.`;
}

/** The default implementation for this OS. */
export function createDefaultUserEnvVar(platform: NodeJS.Platform = process.platform): UserEnvVar {
  return platform === 'win32' ? createWindowsUserEnvVar() : createManualUserEnvVar(platform);
}
