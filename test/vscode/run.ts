// Runs the extension-host suite in a throwaway VS Code instance:
//   - temp --user-data-dir and --extensions-dir, every other extension disabled, workspace trust off
//   - user settings pre-seeded so the provider talks only to the local mock Anthropic server, and the
//     built-in agent host does not start Claude/Codex agents (no SDK downloads, no sign-in)
//   - a child environment built from an allowlist: the machine's real Anthropic credentials, proxy
//     URLs and VS Code IPC variables never reach the test instance; it gets a dummy key instead.
// Only the VS Code processes started here (identified by the unique user-data dir) are ever killed.
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runTests } from '@vscode/test-electron';
import { startMockAnthropic } from '../mock/anthropicServer';
import { defaultVsCodeExecutable } from '../platform';
import { DUMMY_API_KEY, ENV_CONTROL_TOKEN, ENV_CONTROL_URL, ENV_MOCK_URL, startControlServer } from './control';

const OVERALL_TIMEOUT_MS = 5 * 60_000;

/** Environment variables the test VS Code needs; everything else from this process is dropped. */
const ENV_ALLOWLIST = new Set(
  [
    'PATH', 'PATHEXT', 'SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'TEMP', 'TMP', 'USERPROFILE', 'USERNAME',
    'USERDOMAIN', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)',
    'ProgramW6432', 'CommonProgramFiles', 'CommonProgramFiles(x86)', 'CommonProgramW6432', 'ALLUSERSPROFILE', 'PUBLIC',
    'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER', 'PROCESSOR_LEVEL', 'PROCESSOR_REVISION',
    'OS', 'COMPUTERNAME', 'HOME', 'LANG', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS',
    'TMPDIR', 'USER', 'LOGNAME', 'SHELL', 'XAUTHORITY', '__CF_USER_TEXT_ENCODING',
  ].map((k) => k.toUpperCase()),
);

function isolateProcessEnv(): void {
  // runTests() spawns VS Code with {...process.env, ...extensionTestsEnv}, so trim our own env first.
  for (const key of Object.keys(process.env)) {
    if (!ENV_ALLOWLIST.has(key.toUpperCase())) delete process.env[key];
  }
}

function seedUserSettings(userDataDir: string, mockUrl: string): void {
  const settings = {
    'fastOpus.baseUrl': mockUrl,
    // Setting ids verified in VS Code 1.150's workbench.desktop.main.js.
    'chat.agentHost.claudeAgent.enabled': false,
    'chat.agentHost.codexAgent.enabled': false,
    'chat.agentHost.experimental.prewarmSessions': false,
    'update.mode': 'none',
    'extensions.autoUpdate': false,
    'extensions.autoCheckUpdates': false,
    'telemetry.telemetryLevel': 'off',
    'workbench.enableExperiments': false,
    'workbench.startupEditor': 'none',
  };
  const dir = path.join(userDataDir, 'User');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(settings, null, 2));
}

/** Kills only processes whose command line contains our unique user-data dir. */
function killOurVsCode(userDataDir: string): Promise<void> {
  if (process.platform !== 'win32') {
    // -f matches the whole command line; the pattern is a regular expression, so the path is escaped.
    const pattern = userDataDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new Promise((resolve) => {
      execFile('pkill', ['-f', '--', pattern], { timeout: 60_000 }, () => resolve());
    });
  }
  const script =
    "$d = $env:FAST_OPUS_KILL_MARKER; Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($d) } | " +
    'ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }';
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { env: { SystemRoot: process.env.SystemRoot ?? 'C:\\Windows', FAST_OPUS_KILL_MARKER: userDataDir }, windowsHide: true, timeout: 60_000 },
      () => resolve(),
    );
  });
}

async function removeDir(dir: string): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  console.warn(`Could not remove ${dir}; delete it manually.`);
}

async function main(): Promise<number> {
  const repoRoot = path.resolve(__dirname, '..', '..', '..');
  const vscodeExecutablePath = process.env.FAST_OPUS_TEST_CODE_EXE ?? defaultVsCodeExecutable();
  if (!fs.existsSync(vscodeExecutablePath)) {
    console.error(`VS Code not found at ${vscodeExecutablePath}. Set FAST_OPUS_TEST_CODE_EXE to the VS Code executable to test against.`);
    return 1;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fast-opus-vscode-'));
  const userDataDir = path.join(tmp, 'user-data');
  const extensionsDir = path.join(tmp, 'extensions');
  const workspaceDir = path.join(tmp, 'workspace');
  const anthropicConfigDir = path.join(tmp, 'anthropic-config');
  for (const d of [extensionsDir, workspaceDir, anthropicConfigDir]) fs.mkdirSync(d, { recursive: true });

  const mock = await startMockAnthropic();
  const control = await startControlServer(mock);
  seedUserSettings(userDataDir, mock.url);
  isolateProcessEnv();

  let timedOut = false;
  const watchdog = setTimeout(() => {
    timedOut = true;
    console.error(`Extension tests did not finish within ${OVERALL_TIMEOUT_MS / 1000}s; stopping the test VS Code instance.`);
    void killOurVsCode(userDataDir);
  }, OVERALL_TIMEOUT_MS);

  try {
    await runTests({
      vscodeExecutablePath,
      extensionDevelopmentPath: repoRoot,
      extensionTestsPath: path.join(__dirname, 'suite', 'index.js'),
      launchArgs: [
        workspaceDir,
        `--user-data-dir=${userDataDir}`,
        `--extensions-dir=${extensionsDir}`,
        '--disable-extensions',
        '--disable-workspace-trust',
        '--disable-telemetry',
        '--new-window',
      ],
      extensionTestsEnv: {
        ANTHROPIC_API_KEY: DUMMY_API_KEY,
        // Keeps the SDK's `ant` profile lookup away from the real config dir.
        ANTHROPIC_CONFIG_DIR: anthropicConfigDir,
        [ENV_MOCK_URL]: mock.url,
        [ENV_CONTROL_URL]: control.url,
        [ENV_CONTROL_TOKEN]: control.token,
      },
    });
    return timedOut ? 1 : 0;
  } catch (err) {
    console.error(`Extension tests failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    clearTimeout(watchdog);
    await killOurVsCode(userDataDir);
    await control.close();
    await mock.close();
    await removeDir(tmp);
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err);
    process.exit(1);
  },
);
