// Thin VS Code layer over legacy.ts: a one-time notification and a markdown report.
import * as vscode from 'vscode';
import { describeError, type Logger } from './log';
import {
  defaultClaudeSettingsPath,
  detectLegacy,
  findingsSignature,
  readClaudeSettingsText,
  renderLegacyReport,
  type LegacyFinding,
} from './legacy';

const NOTIFIED_KEY = 'fastOpus.legacyNotifiedSignature';

export async function scanLegacy(log: Logger): Promise<{ findings: LegacyFinding[]; settingsPath: string }> {
  const settingsPath = defaultClaudeSettingsPath();
  let text: string | undefined;
  try {
    text = await readClaudeSettingsText(settingsPath);
  } catch (err) {
    log.warn(`Could not read ${settingsPath}: ${describeError(err)}`);
  }
  const findings = detectLegacy({
    installedExtensionIds: vscode.extensions.all.map((e) => e.id),
    claudeSettingsPath: settingsPath,
    claudeSettingsText: text,
  });
  return { findings, settingsPath };
}

export async function showLegacyReport(log: Logger): Promise<void> {
  const { findings, settingsPath } = await scanLegacy(log);
  const doc = await vscode.workspace.openTextDocument({ language: 'markdown', content: renderLegacyReport(findings, settingsPath) });
  await vscode.commands.executeCommand('markdown.showPreview', doc.uri).then(undefined, async () => {
    // The built-in markdown extension can be disabled; fall back to the plain editor.
    await vscode.window.showTextDocument(doc);
  });
}

/** Shows the notification once per distinct set of findings. */
export async function notifyLegacyOnce(context: vscode.ExtensionContext, log: Logger): Promise<void> {
  const { findings } = await scanLegacy(log);
  const warnings = findings.filter((f) => f.severity === 'warning');
  for (const f of findings) log.info(`Legacy setup check: ${f.title}`);
  if (warnings.length === 0) return;
  const signature = findingsSignature(findings);
  if (context.globalState.get<string>(NOTIFIED_KEY) === signature) return;
  await context.globalState.update(NOTIFIED_KEY, signature);
  const choice = await vscode.window.showWarningMessage(
    `Fast Claude found ${warnings.length} leftover${warnings.length === 1 ? '' : 's'} from earlier fast-mode setups (duplicate models, proxies or global Claude Code settings). Fast Claude never changes them for you.`,
    'Show Details',
  );
  if (choice === 'Show Details') await showLegacyReport(log);
}
