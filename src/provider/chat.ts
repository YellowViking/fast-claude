// One chat turn: build the request, stream it, apply the fast-mode fallback policy. No `vscode` import.
import Anthropic from '@anthropic-ai/sdk';
import type { Logger } from '../log';
import type { PreparedRequest } from './convert';
import {
  DEFAULT_COOLDOWN_MS,
  classifyFastFailure,
  isRefusalFallbackRejection,
  isTransientFailure,
  parseRetryAfterMs,
  type FastFailure,
  type FastSpeedState,
} from './fastState';
import { estimateCostUsd } from './pricing';
import { buildRequest } from './request';
import { StreamTranslator, type PartFactory, type ProgressSink, type TurnResult } from './stream';
import {
  API_MODEL,
  FastOpusError,
  REFUSAL_FALLBACK_BETA,
  SET_KEY_HINT,
  type Effort,
  type LastRequestInfo,
  type ModelKind,
  type ProviderConfig,
  type Speed,
} from './types';

/** SDK retries for standard-speed attempts. The fast attempt with fallback enabled uses 0. */
export const STANDARD_MAX_RETRIES = 2;
/** A fast-mode 429 asking to wait at most this long is waited out once and retried fast (keeps the fast cache). */
export const MAX_FAST_RETRY_WAIT_MS = 3_000;
const TRANSIENT_BASE_DELAY_MS = 500;
const TRANSIENT_MAX_DELAY_MS = 8_000;
const MAX_HONOURED_RETRY_AFTER_MS = 60_000;

export interface ChatTurnRequest<P> {
  model: ModelKind;
  /** Messages API model id; claude-opus-5-5 when absent. */
  apiModel?: string;
  prepared: PreparedRequest;
  config: ProviderConfig;
  effort: Effort;
  factory: PartFactory<P>;
  progress: ProgressSink<P>;
  signal?: AbortSignal;
}

/**
 * Session memory that the server-side refusal fallback beta is not accepted at this endpoint (a gateway
 * or an organization without the beta). Reset when the base URL or the API key changes.
 */
export class RefusalFallbackSupport {
  private reason: string | undefined;
  get unavailable(): string | undefined {
    return this.reason;
  }
  markUnavailable(reason: string): void {
    this.reason = reason;
  }
  reset(): void {
    this.reason = undefined;
  }
}

export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

export interface ChatTurnDeps {
  client: Anthropic;
  speedState: FastSpeedState;
  log: Logger;
  now?: () => number;
  /** Waits between fast retries; resolves early when the signal aborts. Injected by tests. */
  sleep?: Sleep;
  refusalFallback?: RefusalFallbackSupport;
}

export type ChatTurnOutcome =
  | { kind: 'cancelled' }
  | { kind: 'done'; turn: TurnResult; requestedSpeed: Speed; fellBack: boolean; info: LastRequestInfo };

export const abortableSleep: Sleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted || ms <= 0) return resolve();
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });

function transientDelayMs(err: unknown, retry: number, now: number): number {
  const headers = err instanceof Anthropic.APIError ? err.headers : undefined;
  const asked = parseRetryAfterMs(headers, now);
  if (asked !== undefined && asked <= MAX_HONOURED_RETRY_AFTER_MS) return asked;
  const backoff = Math.min(TRANSIENT_MAX_DELAY_MS, TRANSIENT_BASE_DELAY_MS * 2 ** (retry - 1));
  return Math.round(backoff * (1 - 0.25 * Math.random()));
}

function describeFailure(err: unknown): string {
  if (err instanceof Anthropic.APIError) return `${err.status ?? err.type ?? 'stream error'}: ${err.apiMessage ?? err.message}`;
  return err instanceof Error ? err.message : String(err);
}

export async function runChatTurn<P>(deps: ChatTurnDeps, req: ChatTurnRequest<P>): Promise<ChatTurnOutcome> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? abortableSleep;
  const startedAt = now();
  const speed: Speed = req.model === 'fast' ? deps.speedState.speedForFastModel() : 'standard';
  const canFallBack = speed === 'fast' && req.config.fallbackToStandard;
  const apiModel = req.apiModel ?? API_MODEL;
  const translator = (): StreamTranslator<P> =>
    new StreamTranslator(req.factory, req.progress, req.prepared.tools.originalNames, now, apiModel);

  const stream = async (attemptSpeed: Speed, maxRetries: number, t: StreamTranslator<P>, refusalFallback: boolean): Promise<TurnResult> => {
    const built = buildRequest(req.prepared, {
      model: apiModel,
      speed: attemptSpeed,
      effort: req.effort,
      maxOutputTokens: req.config.maxOutputTokens,
      showThinking: req.config.showThinking,
      refusalFallback,
    });
    const options = { signal: req.signal, maxRetries };
    const events =
      built.endpoint === 'beta' ? deps.client.beta.messages.stream(built.params, options) : deps.client.messages.stream(built.params, options);
    for await (const event of events) t.handle(event);
    return t.finish();
  };

  const attempt = async (attemptSpeed: Speed, maxRetries: number, t: StreamTranslator<P>): Promise<TurnResult> => {
    const refusalFallback = req.config.refusalFallback && !deps.refusalFallback?.unavailable;
    try {
      return await stream(attemptSpeed, maxRetries, t, refusalFallback);
    } catch (err) {
      // A gateway or organization that rejects the refusal-fallback beta would otherwise fail every request.
      if (!refusalFallback || t.reported || req.signal?.aborted || !isRefusalFallbackRejection(err)) throw err;
      const reason = describeFailure(err);
      deps.refusalFallback?.markUnavailable(reason);
      deps.log.warn(
        `The API rejected the server-side refusal fallback (beta ${REFUSAL_FALLBACK_BETA}): ${reason}. ` +
          'Continuing without it for this session; turn off "fastOpus.refusalFallback" to stop trying it.',
      );
      return stream(attemptSpeed, maxRetries, t, false);
    }
  };

  let requestedSpeed = speed;
  let fellBack = false;
  let turn: TurnResult | undefined;
  let fallback: FastFailure | undefined;
  let waitedForRateLimit = false;
  let transientRetries = 0;

  while (!turn && !fallback) {
    const t = translator();
    try {
      turn = await attempt(speed, canFallBack ? 0 : STANDARD_MAX_RETRIES, t);
    } catch (err) {
      if (req.signal?.aborted) return { kind: 'cancelled' };
      // Only the fast attempt runs without SDK retries; once anything reached the user a retry would
      // duplicate output, so mid-stream errors surface as-is.
      if (!canFallBack || t.reported) throw err;
      const failure = classifyFastFailure(err, now());
      if (failure?.kind === 'rate-limit' && !waitedForRateLimit && failure.retryAfterMs !== undefined && failure.retryAfterMs <= MAX_FAST_RETRY_WAIT_MS) {
        // A short rate-limit blip: waiting it out keeps the fast prompt cache, which a switch would discard.
        waitedForRateLimit = true;
        deps.log.info(`Fast attempt rate-limited (retry after ${failure.retryAfterMs} ms); waiting once and retrying fast.`);
        await sleep(failure.retryAfterMs, req.signal);
        if (req.signal?.aborted) return { kind: 'cancelled' };
        continue;
      }
      if (failure) {
        // Rate-limited again right after waiting: the short retry-after was not enough, so back off for
        // at least the default cooldown instead of flipping back to fast within seconds.
        fallback =
          failure.kind === 'rate-limit' && waitedForRateLimit
            ? { ...failure, retryAfterMs: Math.max(failure.retryAfterMs ?? 0, DEFAULT_COOLDOWN_MS) }
            : failure;
        break;
      }
      if (transientRetries < STANDARD_MAX_RETRIES && isTransientFailure(err)) {
        transientRetries++;
        const delay = transientDelayMs(err, transientRetries, now());
        deps.log.warn(`Fast attempt failed (${describeFailure(err)}); retrying at fast speed in ${delay} ms (${transientRetries}/${STANDARD_MAX_RETRIES}).`);
        await sleep(delay, req.signal);
        if (req.signal?.aborted) return { kind: 'cancelled' };
        continue;
      }
      throw err;
    }
  }

  if (!turn) {
    const failure = fallback!;
    // A speed rejection is matched on message text, so it only sticks once standard speed has worked
    // for the same request; a 400 caused by something else then fails the retry too and changes nothing.
    const state = failure.kind === 'speed-unsupported' ? deps.speedState.get() : deps.speedState.recordFailure(failure);
    deps.log.warn(
      `Fast attempt failed (${failure.kind}: ${failure.message}); retrying at standard speed. ` +
        (failure.kind === 'speed-unsupported' ? 'Fast mode stays off if that works.' : `Speed state: ${state.kind}.`),
    );
    requestedSpeed = 'standard';
    fellBack = true;
    try {
      turn = await attempt('standard', STANDARD_MAX_RETRIES, translator());
    } catch (retryErr) {
      if (req.signal?.aborted) return { kind: 'cancelled' };
      throw retryErr;
    }
    if (failure.kind === 'speed-unsupported') deps.speedState.recordFailure(failure);
  }

  if (req.prepared.toolRequired && turn.toolCallCount === 0 && turn.stopReason !== 'refusal') {
    throw new FastOpusError('tool-required', 'The caller required a tool call, but Claude answered without calling a tool.');
  }

  const generationMs = turn.endedAt - (turn.firstDeltaAt ?? startedAt);
  const costUsd = estimateCostUsd({
    model: turn.fallbackModel ?? turn.model,
    speed: turn.observedSpeed ?? requestedSpeed,
    inputTokens: turn.inputTokens,
    cacheReadTokens: turn.cacheReadTokens,
    cacheCreationTokens: turn.cacheCreationTokens,
    outputTokens: turn.outputTokens,
  });
  const info: LastRequestInfo = {
    at: turn.endedAt,
    model: turn.model,
    requestedModel: apiModel,
    requestedSpeed,
    observedSpeed: turn.observedSpeed,
    inputTokens: turn.inputTokens + turn.cacheReadTokens + turn.cacheCreationTokens,
    cacheReadTokens: turn.cacheReadTokens,
    cacheWriteTokens: turn.cacheCreationTokens,
    outputTokens: turn.outputTokens,
    ...(generationMs > 0 ? { tokensPerSecond: (turn.outputTokens * 1000) / generationMs } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
  return { kind: 'done', turn, requestedSpeed, fellBack, info };
}

/** Maps SDK and provider errors to a message a VS Code user can act on. */
export function describeChatError(err: unknown): { code: FastOpusError['code']; message: string } {
  if (err instanceof FastOpusError) return { code: err.code, message: err.message };
  if (err instanceof Anthropic.CredentialsError) {
    return {
      code: 'no-credentials',
      message: `No Anthropic API key found. ${SET_KEY_HINT}, or set ANTHROPIC_API_KEY before starting VS Code.`,
    };
  }
  if (err instanceof Anthropic.AuthenticationError) {
    return { code: 'auth', message: `Anthropic rejected the API key (${err.status}). ${SET_KEY_HINT}.` };
  }
  if (err instanceof Anthropic.PermissionDeniedError) {
    // 403s are organization, workspace, region or verification blocks, not bad keys; the message says what to do.
    return { code: 'forbidden', message: `Anthropic denied the request (403): ${err.apiMessage ?? err.message}` };
  }
  if (err instanceof Anthropic.APIError) {
    const status = err.status === undefined ? 'stream error' : String(err.status);
    return { code: 'api', message: `Anthropic API error (${status}): ${err.apiMessage ?? err.message}` };
  }
  if (err instanceof Anthropic.AnthropicError) return { code: 'api', message: err.message };
  return { code: 'api', message: err instanceof Error ? err.message : String(err) };
}
