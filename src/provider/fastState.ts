// Fast-mode fallback state machine. Pure: no `vscode` import, injectable clock.
//
// Fast and standard requests do not share the prompt cache, so after a fast-mode failure we stay on
// standard for a while (cooldown) or until something changes (standard-only) instead of flapping per request.
import Anthropic, { APIError } from '@anthropic-ai/sdk';
import { FastOpusError, REFUSAL_FALLBACK_BETA, type Speed, type SpeedState } from './types';

export const DEFAULT_COOLDOWN_MS = 60_000;
export const MAX_COOLDOWN_MS = 15 * 60_000;
const MIN_COOLDOWN_MS = 1_000;

export type FastFailure =
  | { kind: 'rate-limit'; retryAfterMs: number | undefined; message: string }
  | { kind: 'overloaded'; retryAfterMs: number | undefined; message: string }
  | { kind: 'speed-unsupported'; message: string };

/**
 * There is no documented error code for "this account/model can't use `speed`", so the message is the
 * only signal. Because matching text is fragile, a match only becomes sticky (standard-only) after the
 * standard-speed retry of the same request succeeds; see runChatTurn.
 */
const SPEED_REJECTION = /\bspeed\b|fast[ -]mode/i;
const SPEND_LIMIT_CODE = /spend_limit/;

/** Parses `retry-after-ms` / `retry-after` (seconds or HTTP date). */
export function parseRetryAfterMs(headers: Headers | undefined, now: number = Date.now()): number | undefined {
  if (!headers) return undefined;
  const ms = Number(headers.get('retry-after-ms') ?? NaN);
  if (Number.isFinite(ms) && ms >= 0) return ms;
  const raw = headers.get('retry-after');
  if (raw === null || raw.trim() === '') return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(raw);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

function isSpendLimit(err: APIError): boolean {
  return (
    err instanceof Anthropic.EnforcedSpendLimitReachedError ||
    err instanceof Anthropic.ContractSpendLimitReachedError ||
    (typeof err.errorCode === 'string' && SPEND_LIMIT_CODE.test(err.errorCode))
  );
}

/**
 * Decides whether an error from a fast attempt warrants a standard-speed retry.
 * Spend-limit 429s are excluded: standard speed would hit the same cap.
 * Errors without an HTTP status come from inside the stream; they qualify only by their error type,
 * and the caller must still check that nothing was reported to the user yet.
 */
export function classifyFastFailure(err: unknown, now: number = Date.now()): FastFailure | undefined {
  if (!(err instanceof Anthropic.APIError) || err instanceof Anthropic.APIUserAbortError) return undefined;
  if (err instanceof Anthropic.APIConnectionError) return undefined;
  const message = err.apiMessage ?? err.message;
  const status = err.status ?? (err.type === 'rate_limit_error' ? 429 : err.type === 'overloaded_error' ? 529 : undefined);
  if (status === 429) {
    if (isSpendLimit(err)) return undefined;
    return { kind: 'rate-limit', retryAfterMs: parseRetryAfterMs(err.headers, now), message };
  }
  if (status === 529) return { kind: 'overloaded', retryAfterMs: parseRetryAfterMs(err.headers, now), message };
  // A rejected beta header is handled separately (retry without refusal fallback), never as a speed problem.
  if (isRefusalFallbackRejection(err)) return undefined;
  if (status === 400 && (err.type == null || err.type === 'invalid_request_error') && SPEED_REJECTION.test(message)) {
    return { kind: 'speed-unsupported', message };
  }
  // An organization without fast-mode access may also be refused with a permission error.
  if (status === 403 && (err.type == null || err.type === 'permission_error') && SPEED_REJECTION.test(message)) {
    return { kind: 'speed-unsupported', message };
  }
  return undefined;
}

/**
 * Failures worth retrying at the same speed before any output: what the SDK itself would retry
 * (connection errors and timeouts, 408, 409, 5xx except 529, which falls back instead) plus errors
 * inside the stream (`api_error`, `timeout_error`) and a stream that ended without a stop reason.
 * Only used for the fast attempt, which runs with SDK retries off so a 429 can fall back at once.
 */
export function isTransientFailure(err: unknown): boolean {
  if (err instanceof FastOpusError) return err.code === 'incomplete';
  if (!(err instanceof Anthropic.APIError) || err instanceof Anthropic.APIUserAbortError) return false;
  if (err instanceof Anthropic.APIConnectionError) return true;
  const status = err.status;
  if (status === undefined) return err.type === 'api_error' || err.type === 'timeout_error';
  return status === 408 || status === 409 || (status >= 500 && status !== 529);
}

/** 400 rejecting the server-side refusal fallback (e.g. a gateway or org without the beta). */
export function isRefusalFallbackRejection(err: unknown): boolean {
  if (!(err instanceof Anthropic.APIError) || err.status !== 400) return false;
  const message = err.apiMessage ?? err.message;
  return message.includes(REFUSAL_FALLBACK_BETA) || /\bfallbacks\b/i.test(message);
}

export function cooldownMs(retryAfterMs: number | undefined): number {
  if (retryAfterMs === undefined) return DEFAULT_COOLDOWN_MS;
  return Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, retryAfterMs));
}

export type SpeedStateListener = (state: SpeedState) => void;

export class FastSpeedState {
  private state: SpeedState = { kind: 'fast' };
  private readonly listeners = new Set<SpeedStateListener>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Current state; an expired cooldown flips back to fast (and notifies) on read. */
  get(): SpeedState {
    if (this.state.kind === 'cooldown' && this.now() >= this.state.until) this.set({ kind: 'fast' });
    return this.state;
  }

  /** Speed to request for the fast model right now. */
  speedForFastModel(): Speed {
    return this.get().kind === 'fast' ? 'fast' : 'standard';
  }

  recordFailure(failure: FastFailure): SpeedState {
    if (failure.kind === 'speed-unsupported') {
      this.set({ kind: 'standard-only', reason: failure.message });
    } else {
      const label = failure.kind === 'rate-limit' ? 'Fast-mode rate limit (429)' : 'Fast mode overloaded (529)';
      this.set({ kind: 'cooldown', until: this.now() + cooldownMs(failure.retryAfterMs), reason: label });
    }
    return this.state;
  }

  /** Back to fast, e.g. after a new API key or base URL, or a probe that was served fast. */
  reset(): void {
    if (this.state.kind !== 'fast') this.set({ kind: 'fast' });
  }

  /** Clears standard-only but keeps a running cooldown (a 429 cooldown is not fixed by, say, a new effort level). */
  resetStandardOnly(): void {
    if (this.state.kind === 'standard-only') this.set({ kind: 'fast' });
  }

  onDidChange(listener: SpeedStateListener): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  private set(state: SpeedState): void {
    this.state = state;
    for (const listener of [...this.listeners]) listener(state);
  }
}
