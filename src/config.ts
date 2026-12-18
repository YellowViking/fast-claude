// Reads and validates `fastOpus.*` settings. VS Code-free: callers pass a configuration reader, so
// the validation can be unit-tested and a bad settings.json value can never reach the API.
import { DEFAULT_PROVIDER_CONFIG, EFFORTS, type Effort, type ProviderConfig } from './provider/types';
import { normalizeSdkSpec } from './shim/npmRegistry';

export const CONFIG_SECTION = 'fastOpus';

/** Setting keys relative to the `fastOpus` section. Must match package.json contributes.configuration. */
export const SETTINGS = {
  effort: 'copilot.effort',
  maxInputTokens: 'copilot.maxInputTokens',
  maxOutputTokens: 'copilot.maxOutputTokens',
  showThinking: 'copilot.showThinking',
  showStandardModel: 'copilot.showStandardModel',
  fallbackToStandard: 'fallbackToStandard',
  refusalFallback: 'refusalFallback',
  baseUrl: 'baseUrl',
  claudeAgentFastMode: 'claudeAgent.fastMode',
  claudeAgentSdkVersion: 'claudeAgent.sdkVersion',
} as const;

/** Settings that change what the provider sends; a change must trigger `ProviderHandle.refresh()`. */
export const PROVIDER_SETTING_KEYS: readonly string[] = [
  SETTINGS.effort,
  SETTINGS.maxInputTokens,
  SETTINGS.maxOutputTokens,
  SETTINGS.showThinking,
  SETTINGS.showStandardModel,
  SETTINGS.fallbackToStandard,
  SETTINGS.refusalFallback,
  SETTINGS.baseUrl,
];

// Opus 5.5: 1M context, 128K output.
export const LIMITS = {
  maxInputTokens: { min: 8_000, max: 1_000_000 },
  maxOutputTokens: { min: 1_024, max: 128_000 },
} as const;

/** The subset of vscode.WorkspaceConfiguration this module needs. */
export interface ConfigReader {
  get<T>(key: string): T | undefined;
}

function readBoolean(reader: ConfigReader, key: string, fallback: boolean): boolean {
  const value = reader.get<unknown>(key);
  return typeof value === 'boolean' ? value : fallback;
}

function readInteger(reader: ConfigReader, key: string, fallback: number, limits: { min: number; max: number }): number {
  const value = reader.get<unknown>(key);
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(limits.max, Math.max(limits.min, Math.floor(value)));
}

function readEffort(reader: ConfigReader, fallback: Effort): Effort {
  const value = reader.get<unknown>(SETTINGS.effort);
  return typeof value === 'string' && (EFFORTS as readonly string[]).includes(value) ? (value as Effort) : fallback;
}

/**
 * '' (the public API) unless the value is an absolute http(s) URL without user info, query or
 * fragment (the SDK appends paths after the whole base URL, so a query string could not work, and
 * it could carry a token into logs and the status view). A malformed value falls back to the public
 * API instead of failing every request; `baseUrlProblem` reports it for the status UI.
 */
export function normalizeBaseUrl(value: unknown): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (trimmed === '') return '';
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    if (url.username || url.password || url.search || url.hash) return '';
    return trimmed.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

export function baseUrlProblem(reader: ConfigReader): string | undefined {
  const raw = reader.get<unknown>(SETTINGS.baseUrl);
  if (typeof raw !== 'string' || raw.trim() === '') return undefined;
  return normalizeBaseUrl(raw) === ''
    ? `The setting fastOpus.baseUrl is not an absolute http(s) URL without credentials, query or fragment, so the public API (https://api.anthropic.com) is used.`
    : undefined;
}

export function readProviderConfig(reader: ConfigReader): ProviderConfig {
  const d = DEFAULT_PROVIDER_CONFIG;
  return {
    effort: readEffort(reader, d.effort),
    maxInputTokens: readInteger(reader, SETTINGS.maxInputTokens, d.maxInputTokens, LIMITS.maxInputTokens),
    maxOutputTokens: readInteger(reader, SETTINGS.maxOutputTokens, d.maxOutputTokens, LIMITS.maxOutputTokens),
    showThinking: readBoolean(reader, SETTINGS.showThinking, d.showThinking),
    showStandardModel: readBoolean(reader, SETTINGS.showStandardModel, d.showStandardModel),
    fallbackToStandard: readBoolean(reader, SETTINGS.fallbackToStandard, d.fallbackToStandard),
    refusalFallback: readBoolean(reader, SETTINGS.refusalFallback, d.refusalFallback),
    baseUrl: normalizeBaseUrl(reader.get<unknown>(SETTINGS.baseUrl)),
  };
}

export function readClaudeAgentFastMode(reader: ConfigReader): boolean {
  return readBoolean(reader, SETTINGS.claudeAgentFastMode, true);
}

/**
 * "latest" (the default: Fast Claude keeps the Claude Agent SDK up to date), a release version like
 * 0.3.352, or '' for the version VS Code ships, which the setting spells "vscode" or empty. Any
 * other value counts as '' too: a typo must not start a download.
 */
export function readClaudeAgentSdkVersion(reader: ConfigReader): string {
  const value = reader.get<unknown>(SETTINGS.claudeAgentSdkVersion);
  return value === undefined || value === null ? 'latest' : normalizeSdkSpec(value);
}
