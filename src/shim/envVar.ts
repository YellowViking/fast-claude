// Persistent user-level environment variables. VS Code's main process (and so its agent host)
// only sees a new value after a full restart. Every OS has the same three operations; only where
// the value is kept differs (Windows: HKCU\Environment, macOS: launchd, Linux: environment.d).
import { execFile as nodeExecFile } from 'node:child_process';
import * as os from 'node:os';
import * as path from 'node:path';
import { readFileIfExists, removePath, writeFileAtomic } from './fsUtil';
import { withDirLock } from './lock';
import { defaultFastOpusHome } from './paths';

export const SDK_ROOT_ENV_VAR = 'VSCODE_AGENT_HOST_CLAUDE_SDK_ROOT';

export interface UserEnvVar {
  /** The value programs started from now on get, or undefined. */
  get(name: string): Promise<string | undefined>;
  set(name: string, value: string): Promise<void>;
  unset(name: string): Promise<void>;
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

function checkValue(value: string): void {
  if (!value) throw new Error('Refusing to set an empty value (that would delete the variable).');
  // The macOS and Linux stores are text files with one value per line or element.
  if (/[\u0000-\u001f\u007f]/.test(value)) throw new Error('Refusing to set a value that contains control characters.');
}

/** The lock, in Fast Claude's data directory, that serializes changes to the macOS and Linux stores between VS Code windows. */
const ENV_LOCK_NAME = 'user-env.lock';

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

export const MAC_LAUNCH_AGENT_LABEL = 'local.fast-opus.env';
/**
 * The program of the LaunchAgent: it gets name/value pairs as arguments. A file of its own rather
 * than `/bin/sh -c`, because macOS lists a login item under the name of its program.
 */
export const MAC_LOGIN_SCRIPT_NAME = 'Fast Claude Environment';
export const MAC_LOGIN_SCRIPT =
  '#!/bin/sh\n' +
  '# Run at login by the LaunchAgent local.fast-opus.env, which the Fast Claude extension for VS Code manages.\n' +
  '# Sets the name/value pairs it is given as arguments for the programs you start in this login session.\n' +
  'while [ "$#" -ge 2 ]; do /bin/launchctl setenv "$1" "$2"; shift 2; done\n';

/** macOS: the LaunchAgent that sets Fast Claude's variables again at every login. */
export function macLaunchAgentFile(homeDir: string = os.homedir()): string {
  return path.join(homeDir, 'Library', 'LaunchAgents', `${MAC_LAUNCH_AGENT_LABEL}.plist`);
}

const xmlEscape = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const xmlUnescape = (s: string): string => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

/** The LaunchAgent: `scriptFile` with the name/value pairs of `vars` as its arguments. */
export function renderMacLaunchAgent(scriptFile: string, vars: ReadonlyMap<string, string>): string {
  const args = [scriptFile, ...[...vars].flat()];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '\t<key>Label</key>',
    `\t<string>${MAC_LAUNCH_AGENT_LABEL}</string>`,
    '\t<key>ProgramArguments</key>',
    '\t<array>',
    ...args.map((arg) => `\t\t<string>${xmlEscape(arg)}</string>`),
    '\t</array>',
    '\t<key>RunAtLoad</key>',
    '\t<true/>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

/** The name/value pairs of a LaunchAgent written by renderMacLaunchAgent. */
export function parseMacLaunchAgent(text: string): Map<string, string> {
  const vars = new Map<string, string>();
  const array = /<array>([\s\S]*?)<\/array>/.exec(text)?.[1] ?? '';
  const args = [...array.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => xmlUnescape(m[1]));
  for (let i = 1; i + 1 < args.length; i += 2) {
    if (VALID_NAME.test(args[i])) vars.set(args[i], args[i + 1]);
  }
  return vars;
}

export interface MacUserEnvVarOptions {
  execFile?: ExecFileFn;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  /** Fast Claude's data directory: holds the login script and the lock. */
  dataDir?: string;
  /** For `launchctl bootout`. Default: this process's user. */
  uid?: number;
}

/**
 * macOS: `launchctl setenv` changes the environment of everything launchd starts from now on (the
 * Dock, Finder, Spotlight), but only until the next reboot. A LaunchAgent of Fast Claude's own
 * repeats it at every login. That file is also the list of variables Fast Claude set; it is private
 * to the user (it may hold the API key) and removed with the last variable. Values travel as
 * arguments, never inside a script.
 */
export function createMacUserEnvVar(o: MacUserEnvVarOptions = {}): UserEnvVar {
  const execFile = o.execFile ?? defaultExecFile;
  const env = o.env ?? process.env;
  const file = macLaunchAgentFile(o.homeDir);
  const dataDir = o.dataDir ?? defaultFastOpusHome();
  const scriptFile = path.join(dataDir, MAC_LOGIN_SCRIPT_NAME);
  const lockDir = path.join(dataDir, ENV_LOCK_NAME);
  const launchctl = (args: readonly string[]): Promise<{ stdout: string; stderr: string }> =>
    execFile('launchctl', args, { env: { PATH: env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin' }, timeout: 10_000, windowsHide: true });
  const readVars = async (): Promise<Map<string, string>> => parseMacLaunchAgent((await readFileIfExists(file)) ?? '');
  const writeVars = async (vars: ReadonlyMap<string, string>): Promise<void> => {
    if (vars.size > 0) {
      await writeFileAtomic(scriptFile, MAC_LOGIN_SCRIPT, { mode: 0o755 });
      await writeFileAtomic(file, renderMacLaunchAgent(scriptFile, vars), { mode: 0o600 });
      return;
    }
    await removePath(file);
    await removePath(scriptFile);
    const uid = o.uid ?? process.getuid?.();
    // The job stays loaded until logout otherwise. Not loaded (no login since Set Up) is the usual case.
    if (uid !== undefined) await launchctl(['bootout', `gui/${uid}/${MAC_LAUNCH_AGENT_LABEL}`]).catch(() => undefined);
  };
  return {
    async get(name) {
      checkName(name);
      try {
        const { stdout } = await launchctl(['getenv', name]);
        const value = stdout.replace(/\r?\n$/, '');
        return value.length > 0 ? value : undefined;
      } catch {
        return undefined;
      }
    },
    async set(name, value) {
      checkName(name);
      checkValue(value);
      await withDirLock(lockDir, async () => {
        const before = await readVars();
        await writeVars(new Map(before).set(name, value));
        try {
          await launchctl(['setenv', name, value]);
        } catch (err) {
          await writeVars(before).catch(() => undefined);
          throw err;
        }
      });
    },
    async unset(name) {
      checkName(name);
      await withDirLock(lockDir, async () => {
        const vars = await readVars();
        if (vars.delete(name)) await writeVars(vars);
        await launchctl(['unsetenv', name]);
      });
    },
  };
}

/** Linux: the systemd user environment.d file that Fast Claude owns. */
export function linuxEnvironmentDFile(homeDir: string = os.homedir(), env: NodeJS.ProcessEnv = process.env): string {
  const configHome = env.XDG_CONFIG_HOME || path.join(homeDir, '.config');
  return path.join(configHome, 'environment.d', 'fast-opus.conf');
}

const ENV_D_LINE = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/;

export interface LinuxUserEnvVarOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  /** Fast Claude's data directory: holds the lock. */
  dataDir?: string;
}

/**
 * Linux (and any other OS): one NAME="value" line per variable in an environment.d file of Fast
 * Claude's own, which the systemd user manager reads at login. So a change applies to programs
 * started after the next login. Lines for other variables stay as they are.
 */
export function createLinuxUserEnvVar(o: LinuxUserEnvVarOptions = {}): UserEnvVar {
  const file = linuxEnvironmentDFile(o.homeDir, o.env);
  const lockDir = path.join(o.dataDir ?? defaultFastOpusHome(), ENV_LOCK_NAME);
  const readLines = async (): Promise<string[]> => {
    const body = ((await readFileIfExists(file)) ?? '').replace(/\r?\n$/, '');
    return body === '' ? [] : body.split(/\r?\n/);
  };
  const withoutName = (lines: string[], name: string): string[] => lines.filter((line) => ENV_D_LINE.exec(line)?.[1] !== name);
  const writeLines = async (lines: string[]): Promise<void> => {
    if (lines.every((line) => line.trim() === '')) await removePath(file);
    else await writeFileAtomic(file, `${lines.join('\n')}\n`, { mode: 0o600 });
  };
  return {
    async get(name) {
      checkName(name);
      try {
        for (const line of await readLines()) {
          const m = ENV_D_LINE.exec(line);
          if (m && m[1] === name) return m[2].replace(/^"(.*)"$/, '$1') || undefined;
        }
      } catch {
        // not configured
      }
      return undefined;
    },
    async set(name, value) {
      checkName(name);
      checkValue(value);
      // environment.d expands $NAME and unquotes like a shell; none of these occur in a path or an API key.
      if (/["\\$`]/.test(value)) throw new Error(`Cannot store a value that contains ", \\, $ or \` in ${file}.`);
      await withDirLock(lockDir, async () => writeLines([...withoutName(await readLines(), name), `${name}="${value}"`]));
    },
    async unset(name) {
      checkName(name);
      await withDirLock(lockDir, async () => {
        const lines = await readLines();
        const kept = withoutName(lines, name);
        if (kept.length !== lines.length) await writeLines(kept);
      });
    },
  };
}

/** The implementation for this OS. */
export function createDefaultUserEnvVar(platform: NodeJS.Platform = process.platform): UserEnvVar {
  if (platform === 'win32') return createWindowsUserEnvVar();
  return platform === 'darwin' ? createMacUserEnvVar() : createLinuxUserEnvVar();
}

/** How a change to the user environment reaches VS Code, as a full sentence. */
export function restartHint(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return 'Quit VS Code completely and start it again from the Start menu or taskbar (not from an old terminal).';
  if (platform === 'darwin') return 'Quit VS Code completely (Cmd+Q) and start it again from the Dock or Finder (not from an old terminal).';
  return 'Log out and back in, then start VS Code again.';
}

/** The same without the detail, to continue a sentence: "... after you <restartStep()>". */
export function restartStep(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' || platform === 'darwin' ? 'quit VS Code completely and start it again' : 'log out and back in and start VS Code again';
}