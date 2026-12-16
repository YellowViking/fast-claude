import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Anthropic from '@anthropic-ai/sdk';
import {
  DEFAULT_COOLDOWN_MS,
  FastSpeedState,
  MAX_COOLDOWN_MS,
  classifyFastFailure,
  isRefusalFallbackRejection,
  isTransientFailure,
  parseRetryAfterMs,
} from '../../src/provider/fastState';
import { FastOpusError, type SpeedState } from '../../src/provider/types';

const headers = (h: Record<string, string> = {}) => new Headers(h);
const body = (type: string, message: string, errorCode?: string) => ({
  type: 'error',
  error: { type, message, ...(errorCode ? { details: { error_code: errorCode } } : {}) },
});

describe('fast fallback state machine', () => {
  it('classifies 429, 529 and speed-400 as fallback triggers', () => {
    const rl = new Anthropic.RateLimitError(429, body('rate_limit_error', 'slow down'), undefined, headers({ 'retry-after': '30' }));
    assert.deepEqual(classifyFastFailure(rl), { kind: 'rate-limit', retryAfterMs: 30_000, message: 'slow down' });
    const ov = new Anthropic.OverloadedError(529, body('overloaded_error', 'busy'), undefined, headers());
    assert.equal(classifyFastFailure(ov)?.kind, 'overloaded');
    const bad = new Anthropic.BadRequestError(400, body('invalid_request_error', 'This model does not support the `speed` parameter.'), undefined, headers());
    assert.equal(classifyFastFailure(bad)?.kind, 'speed-unsupported');
  });

  it('does not fall back on spend limits, other 400s, auth errors, connection errors or aborts', () => {
    const spend = new Anthropic.EnforcedSpendLimitReachedError(429, body('rate_limit_error', 'cap', 'enforced_spend_limit_reached'), undefined, headers());
    assert.equal(classifyFastFailure(spend), undefined);
    const otherSpend = new Anthropic.RateLimitError(429, body('rate_limit_error', 'cap', 'contract_spend_limit_reached'), undefined, headers());
    assert.equal(classifyFastFailure(otherSpend), undefined);
    const prefill = new Anthropic.BadRequestError(400, body('invalid_request_error', 'The conversation must end with a user message.'), undefined, headers());
    assert.equal(classifyFastFailure(prefill), undefined);
    assert.equal(classifyFastFailure(new Anthropic.AuthenticationError(401, body('authentication_error', 'bad key'), undefined, headers())), undefined);
    assert.equal(classifyFastFailure(new Anthropic.APIConnectionError({ message: 'down' })), undefined);
    assert.equal(classifyFastFailure(new Anthropic.APIUserAbortError()), undefined);
    assert.equal(classifyFastFailure(new Error('x')), undefined);
  });

  it('treats 5xx (not 529), 408, 409, connection errors and stream api_errors as transient', () => {
    const h = headers();
    assert.equal(isTransientFailure(new Anthropic.InternalServerError(500, body('api_error', 'x'), undefined, h)), true);
    assert.equal(isTransientFailure(new Anthropic.InternalServerError(503, body('api_error', 'x'), undefined, h)), true);
    assert.equal(isTransientFailure(new Anthropic.OverloadedError(529, body('overloaded_error', 'x'), undefined, h)), false, '529 falls back instead');
    assert.equal(isTransientFailure(new Anthropic.APIError(408, body('timeout_error', 'x'), undefined, h)), true);
    assert.equal(isTransientFailure(new Anthropic.ConflictError(409, body('conflict_error', 'x'), undefined, h)), true);
    assert.equal(isTransientFailure(new Anthropic.APIConnectionError({ message: 'reset' })), true);
    assert.equal(isTransientFailure(new Anthropic.APIConnectionTimeoutError()), true);
    assert.equal(isTransientFailure(new Anthropic.APIError(undefined, body('api_error', 'x'), undefined, h, 'api_error')), true);
    assert.equal(isTransientFailure(new Anthropic.APIUserAbortError()), false);
    assert.equal(isTransientFailure(new Anthropic.BadRequestError(400, body('invalid_request_error', 'x'), undefined, h)), false);
    assert.equal(isTransientFailure(new Anthropic.RateLimitError(429, body('rate_limit_error', 'x'), undefined, h)), false);
    assert.equal(isTransientFailure(new FastOpusError('incomplete', 'cut')), true);
    assert.equal(isTransientFailure(new FastOpusError('truncated', 'x')), false);
  });

  it('speed rejections must be invalid_request (400) or permission (403) errors; a beta-header rejection is not one', () => {
    const typed = (status: number, type: string, message: string) => new Anthropic.APIError(status, body(type, message), undefined, headers(), type as never);
    assert.equal(classifyFastFailure(typed(400, 'invalid_request_error', 'speed: Extra inputs are not permitted'))?.kind, 'speed-unsupported');
    assert.equal(classifyFastFailure(typed(400, 'billing_error', 'speed tier billing problem')), undefined);
    assert.equal(classifyFastFailure(typed(403, 'permission_error', 'Fast mode is not enabled for this organization'))?.kind, 'speed-unsupported');
    assert.equal(classifyFastFailure(typed(403, 'permission_error', 'Region not allowed')), undefined);
    const beta = typed(400, 'invalid_request_error', 'Unexpected value(s) `server-side-fallback-2026-07-01` for the `anthropic-beta` header');
    assert.equal(isRefusalFallbackRejection(beta), true);
    assert.equal(classifyFastFailure(beta), undefined);
    assert.equal(isRefusalFallbackRejection(typed(400, 'invalid_request_error', 'messages: bad')), false);
  });

  it('parses retry-after seconds, HTTP dates and retry-after-ms', () => {
    assert.equal(parseRetryAfterMs(headers({ 'retry-after': '12' })), 12_000);
    assert.equal(parseRetryAfterMs(headers({ 'retry-after-ms': '1500', 'retry-after': '9' })), 1500);
    assert.equal(parseRetryAfterMs(headers({ 'retry-after': new Date(10_000 + 5_000).toUTCString() }), 10_000), 5_000);
    assert.equal(parseRetryAfterMs(headers()), undefined);
  });

  it('enters cooldown for retry-after (default 60 s, capped at 15 min) and returns to fast after it', () => {
    let now = 1_000_000;
    const state = new FastSpeedState(() => now);
    const seen: SpeedState[] = [];
    state.onDidChange((s) => seen.push(s));

    state.recordFailure({ kind: 'rate-limit', retryAfterMs: 20_000, message: 'x' });
    assert.deepEqual(state.get(), { kind: 'cooldown', until: now + 20_000, reason: 'Fast-mode rate limit (429)' });
    assert.equal(state.speedForFastModel(), 'standard');
    now += 19_999;
    assert.equal(state.speedForFastModel(), 'standard');
    now += 1;
    assert.equal(state.speedForFastModel(), 'fast');
    assert.deepEqual(seen.map((s) => s.kind), ['cooldown', 'fast']);

    state.recordFailure({ kind: 'overloaded', retryAfterMs: undefined, message: 'x' });
    assert.equal((state.get() as { until: number }).until, now + DEFAULT_COOLDOWN_MS);
    state.recordFailure({ kind: 'rate-limit', retryAfterMs: 3_600_000, message: 'x' });
    assert.equal((state.get() as { until: number }).until, now + MAX_COOLDOWN_MS);
  });

  it('speed-unsupported is sticky until reset', () => {
    let now = 0;
    const state = new FastSpeedState(() => now);
    state.recordFailure({ kind: 'speed-unsupported', message: 'no speed for you' });
    now += 24 * 3_600_000;
    assert.equal(state.get().kind, 'standard-only');
    assert.equal((state.get() as { reason: string }).reason, 'no speed for you');
    state.reset();
    assert.deepEqual(state.get(), { kind: 'fast' });
  });

  it('resetStandardOnly clears standard-only but keeps a running cooldown', () => {
    const now = 0;
    const state = new FastSpeedState(() => now);
    state.recordFailure({ kind: 'rate-limit', retryAfterMs: 30_000, message: 'x' });
    state.resetStandardOnly();
    assert.equal(state.get().kind, 'cooldown');
    state.recordFailure({ kind: 'speed-unsupported', message: 'no' });
    state.resetStandardOnly();
    assert.equal(state.get().kind, 'fast');
  });
});
