// Detects setups from earlier fast-mode experiments that conflict with or duplicate Fast Claude.
// VS Code-free core (unit-tested); the notification/report UI lives in legacyUi.ts.
// Read-only: nothing here ever writes the files it inspects. Findings name settings keys and
// non-secret facts only; values that could be credentials are never copied into a finding.
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export const LEGACY_EXTENSION_IDS = ['local.opus-fast-lm', 'local.claude-fast-mode'] as const;

export type LegacySeverity = 'warning' | 'info';

export interface LegacyFinding {
  /** Stable id, used in the one-time notification signature. */
  id: string;
  severity: LegacySeverity;
  title: string;
  /** Why it matters. Never contains secret values. */
  detail: string;
  /** Manual cleanup steps. Fast Claude never applies them itself. */
  remedy: string;
}

export interface LegacyInputs {
  /** Ids of the extensions VS Code reports as installed and enabled. */
  installedExtensionIds: readonly string[];
  /** Path shown in the report. */
  claudeSettingsPath: string;
  /** Raw text of Claude Code's user settings.json, or undefined when it does not exist. */
  claudeSettingsText: string | undefined;
}

/** Claude Code's user settings: $CLAUDE_CONFIG_DIR/settings.json when that is set, else ~/.claude/settings.json. */
export function defaultClaudeSettingsPath(homeDir: string = os.homedir(), env: NodeJS.ProcessEnv = process.env): string {
  const configDir = env.CLAUDE_CONFIG_DIR?.trim();
  return path.join(configDir ? configDir : path.join(homeDir, '.claude'), 'settings.json');
}

/** Reads the file if it exists. Any other read error propagates. */
export async function readClaudeSettingsText(file: string): Promise<string | undefined> {
  try {
    return await fsp.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

/**
 * Removes // and /* *\/ comments and trailing commas outside strings, so JSON.parse accepts
 * the JSONC that Claude Code tolerates. String contents are copied verbatim.
 */
export function stripJsonc(text: string): string {
  let out = '';
  let i = 0;
  const n = text.length;
  // Index in `out` of the last comma that is only followed by whitespace/comments so far.
  let pendingComma = -1;
  while (i < n) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === '"') {
      const start = i;
      i++;
      while (i < n && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
      i++;
      out += text.slice(start, i);
      pendingComma = -1;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < n && text[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? n : end + 2;
      continue;
    }
    if (ch === '}' || ch === ']') {
      if (pendingComma !== -1) out = out.slice(0, pendingComma) + out.slice(pendingComma + 1);
      pendingComma = -1;
    } else if (ch === ',') {
      pendingComma = out.length;
    } else if (!/\s/.test(ch)) {
      pendingComma = -1;
    }
    out += ch;
    i++;
  }
  return out;
}

export function parseJsonc(text: string): unknown {
  // A UTF-8 BOM is common in files edited with Windows tools.
  return JSON.parse(stripJsonc(text.replace(/^﻿/, '')));
}

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Model ids are not secrets, but anything that does not look like one is withheld. */
function safeModelLabel(value: string): string {
  return /^[\w.\-/:@[\]]{1,80}$/.test(value) && !/^sk-/i.test(value) ? `\`${value}\`` : '(a custom value)';
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

function loopbackOrigin(value: string): string | undefined {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    const loopback = LOOPBACK_HOSTS.has(host) || /^127(\.\d{1,3}){3}$/.test(host) || host.endsWith('.localhost');
    // Only scheme, host and port: never user info, path or query, which could carry a token.
    return loopback ? `${url.protocol}//${url.host}` : undefined;
  } catch {
    return undefined;
  }
}

function extraBodySetsSpeed(value: unknown): boolean {
  if (isObject(value)) return 'speed' in value;
  if (typeof value !== 'string') return false;
  try {
    const parsed: unknown = JSON.parse(value);
    return isObject(parsed) && 'speed' in parsed;
  } catch {
    return /"speed"\s*:/.test(value);
  }
}

function modelPickerRows(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (isObject(value) && Array.isArray(value.options)) return value.options;
  return [];
}

function rowModel(row: unknown): string | undefined {
  if (typeof row === 'string') return row;
  if (isObject(row) && typeof row.model === 'string') return row.model;
  return undefined;
}

export function detectExtensionFindings(installedExtensionIds: readonly string[]): LegacyFinding[] {
  const installed = new Set(installedExtensionIds.map((id) => id.toLowerCase()));
  const findings: LegacyFinding[] = [];
  if (installed.has('local.opus-fast-lm')) {
    findings.push({
      id: 'ext:opus-fast-lm',
      severity: 'warning',
      title: 'The older "opus-fast-lm" extension is installed',
      detail:
        'It registers its own "Claude Opus 5.5 (Fast)" model with the same id, so the model picker shows duplicates, and it rewrites ANTHROPIC_BASE_URL in the shared extension host so other extensions route through its in-window proxy.',
      remedy: 'Uninstall the extension `local.opus-fast-lm` from the Extensions view, then reload VS Code.',
    });
  }
  if (installed.has('local.claude-fast-mode')) {
    findings.push({
      id: 'ext:claude-fast-mode',
      severity: 'warning',
      title: 'The older "claude-fast-mode" extension is installed',
      detail:
        'It registers duplicate "(Fast)" models, can run a proxy daemon on a fixed local port that is started from the Windows Startup folder, and writes routing entries into ~/.claude/settings.json.',
      remedy:
        'Run its "Remove Proxy Daemon and Claude Code Routing" command first (if it has one), then uninstall `local.claude-fast-mode` and reload VS Code. Check the Startup folder and %LOCALAPPDATA%\\claude-fast-mode for leftovers and remove them yourself once no Claude Code session depends on the proxy.',
    });
  }
  return findings;
}

export function detectClaudeSettingsFindings(file: string, text: string | undefined): LegacyFinding[] {
  if (text === undefined) return [];
  let settings: unknown;
  try {
    settings = parseJsonc(text);
  } catch {
    return [
      {
        id: 'claude-settings:unparsable',
        severity: 'info',
        title: `${file} could not be parsed`,
        detail: 'Fast Claude could not check it for earlier fast-mode hacks. Claude Code may also be ignoring it.',
        remedy: 'Open the file and fix the JSON syntax.',
      },
    ];
  }
  if (!isObject(settings)) return [];
  const findings: LegacyFinding[] = [];
  const env = isObject(settings.env) ? settings.env : {};

  if (extraBodySetsSpeed(env.CLAUDE_CODE_EXTRA_BODY)) {
    findings.push({
      id: 'claude-settings:extra-body-speed',
      severity: 'warning',
      title: '`env.CLAUDE_CODE_EXTRA_BODY` sets `speed`',
      detail:
        'Claude Code merges this into every request body for every model and every session (terminal, Claude Code extension, VS Code\'s Claude agent). Models without fast mode reject it, every request is billed at fast-mode prices, and in Copilot-routed agent sessions it is forwarded to GitHub.',
      remedy: `Remove \`CLAUDE_CODE_EXTRA_BODY\` (or just its \`speed\` field) from the \`env\` block of ${file}. Use "Fast Claude: Enable Fast Mode for Claude Agent" instead, which lets Claude Code decide per model.`,
    });
  }

  const remapped: string[] = [];
  for (const key of ['ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL']) {
    const value = env[key];
    if (typeof value === 'string' && /opus/i.test(value)) remapped.push(`\`${key}\` = ${safeModelLabel(value)}`);
  }
  if (remapped.length > 0) {
    findings.push({
      id: 'claude-settings:model-remap',
      severity: 'warning',
      title: 'Smaller Claude Code models are remapped to Opus',
      detail: `${remapped.join(', ')}. Background, title and subagent calls that normally use Sonnet or Haiku then run on Opus, which costs more (and much more with a speed override).`,
      remedy: `Remove these keys from the \`env\` block of ${file} unless you want that on purpose.`,
    });
  }

  if (typeof env.ANTHROPIC_BASE_URL === 'string') {
    const origin = loopbackOrigin(env.ANTHROPIC_BASE_URL);
    if (origin) {
      findings.push({
        id: 'claude-settings:loopback-base-url',
        severity: 'warning',
        title: '`env.ANTHROPIC_BASE_URL` points at a local proxy',
        detail: `It is set to ${origin}. Every Claude Code request (including native-mode Claude agent sessions in VS Code) fails whenever nothing is listening there, and any local process that grabs the port receives your API key.`,
        remedy: `Once no running session depends on the proxy, remove \`ANTHROPIC_BASE_URL\` from the \`env\` block of ${file}, then stop and remove the proxy.`,
      });
    }
  }

  const skipKeys = Object.keys(env).filter((k) => /^CLAUDE_CODE_SKIP_FAST_MODE/.test(k));
  if (skipKeys.length > 0) {
    findings.push({
      id: 'claude-settings:skip-fast-mode-checks',
      severity: 'info',
      title: 'Claude Code fast-mode checks are switched off',
      detail: `${skipKeys.map((k) => `\`env.${k}\``).join(', ')} ${skipKeys.length === 1 ? 'skips' : 'skip'} Claude Code's own fast-mode availability checks in every session that reads these settings (terminal, Claude Code extension, VS Code's Claude agent). Fast Claude does not need them: the agent shim's opt-in is enough.`,
      remedy: `Remove ${skipKeys.map((k) => `\`${k}\``).join(', ')} from the \`env\` block of ${file} unless you need it for something else.`,
    });
  }

  const fastRows = modelPickerRows(settings.modelPicker)
    .map(rowModel)
    .filter((m): m is string => typeof m === 'string' && /^fast\//i.test(m));
  if (fastRows.length > 0) {
    findings.push({
      id: 'claude-settings:fast-model-picker',
      severity: 'info',
      title: '`modelPicker` has `fast/` model rows',
      detail: `${fastRows.length} row(s): ${fastRows.map(safeModelLabel).join(', ')}. These ids only work through a proxy that strips the \`fast/\` prefix; without it, requests for them fail.`,
      remedy: `Remove the \`fast/\` rows from \`modelPicker\` in ${file} after the proxy is retired.`,
    });
  }
  return findings;
}

export function detectLegacy(inputs: LegacyInputs): LegacyFinding[] {
  return [
    ...detectExtensionFindings(inputs.installedExtensionIds),
    ...detectClaudeSettingsFindings(inputs.claudeSettingsPath, inputs.claudeSettingsText),
  ];
}

/** Changes when the set of findings changes, so the one-time notification can reappear for new ones. */
export function findingsSignature(findings: readonly LegacyFinding[]): string {
  return findings
    .map((f) => f.id)
    .sort()
    .join('|');
}

export function renderLegacyReport(findings: readonly LegacyFinding[], claudeSettingsPath: string): string {
  const lines: string[] = ['# Fast Claude: earlier fast-mode setups', ''];
  if (findings.length === 0) {
    lines.push('Nothing found. No conflicting extensions are installed and no fast-mode hacks were found in', `\`${claudeSettingsPath}\`.`);
    return lines.join('\n') + '\n';
  }
  lines.push(
    'Fast Claude found settings or extensions from earlier fast-mode experiments. **Fast Claude never changes these for you.**',
    'Review each item and clean it up by hand. Back up a file before editing it, and keep the backup somewhere private if it contains an API key.',
    '',
  );
  for (const f of findings) {
    lines.push(`## ${f.severity === 'warning' ? 'Warning' : 'Note'}: ${f.title}`, '', f.detail, '', `**What to do:** ${f.remedy}`, '');
  }
  lines.push('---', '', 'Turn these checks off with the setting `fastOpus.legacyWarnings`.');
  return lines.join('\n') + '\n';
}
