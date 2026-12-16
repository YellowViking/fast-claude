// VS Code-free integrator modules: settings validation, log redaction, the exported API, status
// wording and host path derivation.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { createFastOpusApi } from '../../src/api';
import { PROVIDER_SETTING_KEYS, baseUrlProblem, normalizeBaseUrl, readClaudeAgentFastMode, readLegacyWarnings, readProviderConfig, type ConfigReader } from '../../src/config';
import { userDataPathFromGlobalStorage } from '../../src/hostPaths';
import { DEFAULT_PROVIDER_CONFIG } from '../../src/provider/types';
import { redactSecrets } from '../../src/redact';
import type { ShimStatus } from '../../src/shim';
import { buildTooltipMarkdown, describeLastRequest, describeShimActivity, describeShimState, describeSpeedState, statusSeverity } from '../../src/statusText';

function reader(values: Record<string, unknown>): ConfigReader {
  return { get: <T>(key: string) => values[key] as T | undefined };
}

const shimStatus = (over: Partial<ShimStatus> = {}): ShimStatus => ({
  state: 'not-installed',
  platformSupported: true,
  fastMode: false,
  shimRoot: 'C:/x/claude-sdk-shim',
  problems: [],
  ...over,
});

describe('config', () => {
  it('returns the provider defaults for empty settings', () => {
    assert.deepEqual(readProviderConfig(reader({})), DEFAULT_PROVIDER_CONFIG);
    assert.equal(readClaudeAgentFastMode(reader({})), true);
    assert.equal(readLegacyWarnings(reader({})), true);
  });

  it('reads valid values and rejects or clamps invalid ones', () => {
    const config = readProviderConfig(
      reader({
        'copilot.effort': 'max',
        'copilot.maxInputTokens': 5_000_000,
        'copilot.maxOutputTokens': 10,
        'copilot.showThinking': false,
        'copilot.showStandardModel': true,
        fallbackToStandard: 'yes',
        refusalFallback: false,
        baseUrl: ' http://127.0.0.1:1234/ ',
      }),
    );
    assert.deepEqual(config, {
      effort: 'max',
      maxInputTokens: 1_000_000,
      maxOutputTokens: 1_024,
      showThinking: false,
      showStandardModel: true,
      fallbackToStandard: true,
      refusalFallback: false,
      baseUrl: 'http://127.0.0.1:1234',
    });
    assert.equal(readProviderConfig(reader({ 'copilot.effort': 'turbo' })).effort, 'high');
  });

  it('only accepts absolute http(s) base URLs without credentials', () => {
    assert.equal(normalizeBaseUrl('https://gateway.example.com/anthropic'), 'https://gateway.example.com/anthropic');
    assert.equal(normalizeBaseUrl('ftp://example.com'), '');
    assert.equal(normalizeBaseUrl('not a url'), '');
    assert.equal(normalizeBaseUrl('https://user:pw@example.com'), '');
    assert.equal(normalizeBaseUrl('https://gw.example.com/v1?api-key=gw-SECRET'), '', 'a query string could carry a token and cannot work with the SDK');
    assert.equal(normalizeBaseUrl('https://gw.example.com/v1#frag'), '');
    assert.match(baseUrlProblem(reader({ baseUrl: 'https://gw.example.com/v1?token=x' })) ?? '', /query/);
    assert.equal(normalizeBaseUrl(42), '');
    assert.match(baseUrlProblem(reader({ baseUrl: 'example.com' })) ?? '', /not an absolute/);
    assert.equal(baseUrlProblem(reader({ baseUrl: '' })), undefined);
  });

  it('lists every provider-relevant setting key', () => {
    assert.equal(PROVIDER_SETTING_KEYS.length, 8);
    assert.ok(PROVIDER_SETTING_KEYS.includes('copilot.maxOutputTokens'));
    assert.ok(PROVIDER_SETTING_KEYS.includes('baseUrl'));
  });
});

describe('redaction', () => {
  it('masks API keys, auth headers and bearer tokens', () => {
    const line = 'key sk-ant-api03-abcDEF_123-xyz x-api-key: secretvalue Authorization: Bearer abcdefghijkl {"ANTHROPIC_API_KEY":"zzz"}';
    const out = redactSecrets(line);
    for (const secret of ['abcDEF_123', 'secretvalue', 'abcdefghijkl', 'zzz']) assert.ok(!out.includes(secret), out);
    assert.match(out, /sk-ant-\*\*\*/);
    assert.equal(redactSecrets('nothing secret here: speed=fast'), 'nothing secret here: speed=fast');
  });

  it('masks Basic credentials, gateway keys, query tokens and URL user info, and leaves ordinary log lines alone', () => {
    const cases: Array<[string, string]> = [
      ['Authorization: Basic dXNlcjpwYXNzd29yZA==', 'dXNlcjpwYXNzd29yZA=='],
      ['https://gw.example.com/v1?api-key=gw-SECRET&x=1', 'gw-SECRET'],
      ['GET /v1?token=abc123def&b=2', 'abc123def'],
      ["apiKey: 'gw-abc123'", 'gw-abc123'],
      ['{"api_key": "gw-key-999"}', 'gw-key-999'],
      ['proxy at http://user:hunter2@10.0.0.1:8080/', 'hunter2'],
      ['access_token=tok-777', 'tok-777'],
    ];
    for (const [line, secret] of cases) assert.ok(!redactSecrets(line).includes(secret), `${line} -> ${redactSecrets(line)}`);
    const logLine =
      'claude-opus-5-5-fast via core: effort=high requested=fast observed=fast stop=end_turn in=10 cacheRead=90 cacheWrite=0 out=12 tps=55.0 max_tokens=64000';
    assert.equal(redactSecrets(logLine), logLine);
  });
});

describe('exported API', () => {
  it('reports constants, fresh fast options and both halves of the status', async () => {
    const api = createFastOpusApi({
      getSpeedState: () => ({ kind: 'cooldown', until: 5, reason: 'rate limited' }),
      getShimStatus: async () => shimStatus({ state: 'active', fastMode: true }),
    });
    assert.equal(api.apiVersion, 1);
    assert.equal(api.vendor, 'fast-opus');
    assert.equal(api.modelIds.fast, 'claude-opus-5-5-fast');
    const a = api.agentSdkFastOptions();
    assert.deepEqual(a, { settings: { fastMode: true } });
    assert.notEqual(a, api.agentSdkFastOptions());
    const status = await api.getStatus();
    assert.equal(status.copilot.kind, 'cooldown');
    assert.equal(status.claudeAgent.state, 'active');
    assert.ok(Object.isFrozen(api));
  });
});

describe('status wording', () => {
  it('describes speed and shim states and picks the warning background', () => {
    assert.equal(describeSpeedState({ kind: 'fast' }), 'Fast mode');
    const standardOnly = describeSpeedState({ kind: 'standard-only', reason: 'This model does not support the `speed` parameter.' });
    assert.match(standardOnly, /^Standard speed only \(the API rejected fast mode: This model does not support/);
    assert.equal(standardOnly.match(/reject/gi)?.length, 1, 'no "rejected: Fast mode was rejected" repetition');
    assert.match(standardOnly, /new API key/);
    assert.match(describeShimState(shimStatus({ state: 'pending-restart' })), /Quit VS Code completely/);
    assert.match(describeShimState(shimStatus({ state: 'active', fastMode: false })), /fast mode off/);
    assert.equal(statusSeverity({ kind: 'fast' }, shimStatus()), 'ok');
    assert.equal(statusSeverity({ kind: 'fast' }, shimStatus({ state: 'error' })), 'warning');
    assert.equal(statusSeverity({ kind: 'fast' }, shimStatus({ state: 'pending-restart' })), 'warning');
    assert.equal(statusSeverity({ kind: 'cooldown', until: 1, reason: 'x' }, undefined), 'warning');
  });

  it('describes Copilot-routed skips, SDK mismatches and fallback-model replies', () => {
    const skipped = describeShimActivity(shimStatus({ state: 'active', lastActivity: { at: '2026-12-15T10:00:00Z', fn: 'startup', fastMode: false, skipped: 'copilot-routed' } }));
    assert.match(skipped ?? '', /routed through GitHub Copilot/);
    const mismatch = describeShimActivity(shimStatus({ lastActivity: { at: 'x', fn: 'query', fastMode: true, sdk: '0.3.304', expectedSdk: '0.3.310' } }));
    assert.match(mismatch ?? '', /SDK 0\.3\.304 although VS Code expects 0\.3\.310/);
    assert.match(describeLastRequest({ at: 0, model: 'claude-opus-4-8', requestedSpeed: 'fast', observedSpeed: 'standard' }) ?? '', /answered by claude-opus-4-8/);
    assert.doesNotMatch(describeLastRequest({ at: 0, model: 'claude-opus-5-5', requestedSpeed: 'fast', observedSpeed: 'fast' }) ?? '', /answered by/);
  });

  it('builds a tooltip with problems and escapes markdown', () => {
    const md = buildTooltipMarkdown({ kind: 'fast' }, undefined, shimStatus({ state: 'error', problems: ['Run *Repair*'] }));
    assert.match(md, /\*\*Copilot Chat:\*\* Fast mode/);
    assert.match(md, /Run \\\*Repair\\\*/);
  });
});

describe('host paths', () => {
  it('derives the user data dir for default and profile global storage', () => {
    const w = path.win32;
    assert.equal(userDataPathFromGlobalStorage('C:\\Users\\u\\AppData\\Roaming\\Code\\User\\globalStorage\\local.fast-opus', w), 'C:\\Users\\u\\AppData\\Roaming\\Code');
    assert.equal(
      userDataPathFromGlobalStorage('C:\\Users\\u\\AppData\\Roaming\\Code\\User\\profiles\\abc123\\globalStorage\\local.fast-opus', w),
      'C:\\Users\\u\\AppData\\Roaming\\Code',
    );
    assert.equal(userDataPathFromGlobalStorage('/tmp/ud/user/globalStorage/local.fast-opus', path.posix), '/tmp/ud');
  });
});
