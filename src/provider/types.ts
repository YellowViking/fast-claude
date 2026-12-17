// VS Code-free types and constants shared by the provider modules.

export const FAST_OPUS_VENDOR = 'fast-opus';
export const MODEL_IDS: {
  fast: 'claude-opus-5-5-fast';
  standard: 'claude-opus-5-5-standard';
  fableFast: 'claude-fable-5-2-fast';
  fableStandard: 'claude-fable-5-2-standard';
  fastLong: 'claude-opus-5-5-fast-long';
  standardLong: 'claude-opus-5-5-standard-long';
  fableFastLong: 'claude-fable-5-2-fast-long';
  fableStandardLong: 'claude-fable-5-2-standard-long';
} = {
  fast: 'claude-opus-5-5-fast',
  standard: 'claude-opus-5-5-standard',
  fableFast: 'claude-fable-5-2-fast',
  fableStandard: 'claude-fable-5-2-standard',
  fastLong: 'claude-opus-5-5-fast-long',
  standardLong: 'claude-opus-5-5-standard-long',
  fableFastLong: 'claude-fable-5-2-fast-long',
  fableStandardLong: 'claude-fable-5-2-standard-long',
};
/** Context budget of the regular picker entries; the "-long" entries advertise maxInputTokens instead. */
export const BASE_CONTEXT_TOKENS = 400_000;
/** The model id sent to the Messages API for the Opus picker entries. */
export const API_MODEL = 'claude-opus-5-5';
/** The model id sent to the Messages API for the Fable picker entries. */
export const FABLE_API_MODEL = 'claude-fable-5-2';
export const DEFAULT_BASE_URL = 'https://api.anthropic.com';
export const REFUSAL_FALLBACK_BETA = 'server-side-fallback-2026-07-01';
export const SET_KEY_HINT = 'Run "Fast Claude: Set Anthropic API Key"';

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];
export type Speed = 'fast' | 'standard';
export type ModelKind = 'fast' | 'standard';

export function isEffort(value: unknown): value is Effort {
  return typeof value === 'string' && (EFFORTS as readonly string[]).includes(value);
}

export interface ProviderConfig {
  effort: Effort;
  /** Advertised by the "-long" models (regular ones cap at BASE_CONTEXT_TOKENS); doubles as a cost guard. */
  maxInputTokens: number;
  /** max_tokens per request. Requests always stream. */
  maxOutputTokens: number;
  /** thinking.display 'summarized' (true) or 'omitted' (false). */
  showThinking: boolean;
  /** Also register "Claude Opus 5.5 (Standard)" and "Claude Fable 5.2 (Standard)". */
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
  maxInputTokens: 1_000_000,
  maxOutputTokens: 128_000,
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
  /** The model that produced the reply (differs from requestedModel after a refusal fallback). */
  model: string;
  /** The API model the request asked for; claude-opus-5-5 when absent. */
  requestedModel?: string;
  requestedSpeed: Speed;
  observedSpeed: string | null;
  /** All prompt tokens: uncached, cache writes and cache reads. */
  inputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  outputTokens?: number;
  tokensPerSecond?: number;
  /** Estimated cost in USD; absent when the answering model's price is unknown. */
  costUsd?: number;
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
