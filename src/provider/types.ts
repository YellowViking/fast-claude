// VS Code-free types and constants shared by the provider modules.

export const FAST_OPUS_VENDOR = 'fast-opus';
export const MODEL_IDS: { fast: 'claude-opus-5-5-fast'; standard: 'claude-opus-5-5-standard' } = {
  fast: 'claude-opus-5-5-fast',
  standard: 'claude-opus-5-5-standard',
};
/** The model id sent to the Messages API for both picker entries. */
export const API_MODEL = 'claude-opus-5-5';
export const DEFAULT_BASE_URL = 'https://api.anthropic.com';
export const REFUSAL_FALLBACK_BETA = 'server-side-fallback-2026-07-01';
export const SET_KEY_HINT = 'Run "Fast Opus: Set Anthropic API Key"';

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];
export type Speed = 'fast' | 'standard';
export type ModelKind = keyof typeof MODEL_IDS;

export function isEffort(value: unknown): value is Effort {
  return typeof value === 'string' && (EFFORTS as readonly string[]).includes(value);
}

export interface ProviderConfig {
  effort: Effort;
  /** Advertised to VS Code; Copilot fills prompts up to this budget, so it doubles as a cost guard. */
  maxInputTokens: number;
  /** max_tokens per request. Requests always stream. */
  maxOutputTokens: number;
  /** thinking.display 'summarized' (true) or 'omitted' (false). */
  showThinking: boolean;
  /** Also register "Claude Opus 5.5 (Standard)". */
  showStandardModel: boolean;
  /** Retry once at standard speed on a fast-mode 429/529 or speed-unsupported 400, before any output. */
  fallbackToStandard: boolean;
  /** Server-side `fallbacks: "default"` (beta server-side-fallback-2026-07-01). */
  refusalFallback: boolean;
  /** Explicit API base URL; '' means https://api.anthropic.com. ANTHROPIC_BASE_URL is never inherited. */
  baseUrl: string;
}

export const DEFAULT_PROVIDER_CONFIG: ProviderConfig = {
  effort: 'high',
  maxInputTokens: 200_000,
  maxOutputTokens: 64_000,
  showThinking: true,
  showStandardModel: false,
  fallbackToStandard: true,
  refusalFallback: true,
  baseUrl: '',
};

export interface CredentialSource {
  /** API key from SecretStorage, or undefined. */
  getStoredApiKey(): Promise<string | undefined>;
}

export type SpeedState =
  | { kind: 'fast' }
  /** Sticky standard-speed fallback window after a fast-mode 429/529. */
  | { kind: 'cooldown'; until: number; reason: string }
  /**
   * The account or model rejected `speed`; lasts until a Copilot setting or the API key changes, a
   * Test Fast Mode run is served fast, or VS Code reloads.
   */
  | { kind: 'standard-only'; reason: string };

export interface LastRequestInfo {
  at: number;
  /** The model that produced the reply (differs from claude-opus-5-5 after a refusal fallback). */
  model: string;
  requestedSpeed: Speed;
  observedSpeed: string | null;
  outputTokens?: number;
  tokensPerSecond?: number;
}

/** Errors the provider raises on purpose. `code` lets the VS Code adapter pick a LanguageModelError kind. */
export type FastOpusErrorCode =
  | 'no-credentials'
  | 'auth'
  /** 403: the organization, workspace or region may not do this; the API's message says what to do. */
  | 'forbidden'
  | 'truncated'
  | 'bad-tool-input'
  | 'tool-required'
  /** The stream ended before a stop reason arrived (proxy or connection cut); nothing from it was run. */
  | 'incomplete'
  | 'api';

export class FastOpusError extends Error {
  constructor(
    readonly code: FastOpusErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'FastOpusError';
  }
}
