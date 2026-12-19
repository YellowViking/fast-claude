// VS Code-free integrator modules: settings validation, log redaction, the exported API, status
// wording and host path derivation.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { createFastOpusApi } from '../../src/api';
import { PROVIDER_SETTING_KEYS, baseUrlProblem, normalizeBaseUrl, readClaudeAgentFastMode, readClaudeAgentSdkVersion, readProviderConfig, type ConfigReader } from '../../src/config';
import { CostTracker, dayKey, parseCostState, type CostStore } from '../../src/costTracker';
import { userDataPathFromGlobalStorage } from '../../src/hostPaths';
import { describeOnboardingPlan, describeSdkChoice, hasOnboardingWork, planOnboarding, type OnboardingState } from '../../src/onboarding';
import { estimateCostUsd } from '../../src/provider/pricing';
import { DEFAULT_PROVIDER_CONFIG } from '../../src/provider/types';
import { redactSecrets } from '../../src/redact';
import type { ShimStatus } from '../../src/shim';
import {
  buildCostTooltipMarkdown,
  buildTooltipMarkdown,
  describeCostBucket,
  describeKeyEnv,
  describeLastRequest,
  describeSdkVersions,
  describeShimActivity,
  describeShimState,
  describeSourceCost,
  describeSpeedState,
  formatUsd,
  sdkWaitingForAgentHost,
  statusSeverity,
} from '../../src/statusText';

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
    assert.equal(readClaudeAgentSdkVersion(reader({})), 'latest', 'Fast Claude keeps the SDK up to date unless told otherwise');
    assert.equal(readClaudeAgentSdkVersion(reader({ 'claudeAgent.sdkVersion': ' latest ' })), 'latest');
    assert.equal(readClaudeAgentSdkVersion(reader({ 'claudeAgent.sdkVersion': '0.3.352' })), '0.3.352');
    for (const shipped of ['vscode', '', '  ', '../../x', 7]) {
      assert.equal(readClaudeAgentSdkVersion(reader({ 'claudeAgent.sdkVersion': shipped })), '', `${JSON.stringify(shipped)}: the SDK version VS Code ships`);
    }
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
    assert.match(describeShimState(shimStatus({ state: 'pending-restart' }), 'darwin'), /Quit VS Code completely/);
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
    const versions = { shimSdkVersion: '0.3.352', expectedSdkVersion: '0.3.304' };
    assert.equal(describeSdkVersions(shimStatus({ ...versions, sdkChosen: true, wantedSdkVersion: 'latest' })), 'shim 0.3.352 (setting fastOpus.claudeAgent.sdkVersion = latest), VS Code ships 0.3.304');
    assert.equal(describeSdkVersions(shimStatus({ shimSdkVersion: '0.3.304', expectedSdkVersion: '0.3.304' })), 'shim 0.3.304, VS Code expects 0.3.304');
    assert.match(describeSdkVersions(shimStatus({ shimSdkVersion: '0.3.304', expectedSdkVersion: '0.3.304', wantedSdkVersion: '0.3.300' })) ?? '', /nothing newer in use/);
    assert.equal(describeSdkVersions(shimStatus()), undefined);
    // One agent host serves every window and keeps the copy it started with.
    assert.equal(
      describeSdkVersions(shimStatus({ ...versions, sdkChosen: true, wantedSdkVersion: 'latest', loadedSdkVersion: '0.3.304' })),
      'shim 0.3.352 (setting fastOpus.claudeAgent.sdkVersion = latest), VS Code ships 0.3.304; this VS Code has 0.3.304 loaded until its agent host restarts',
    );
    assert.doesNotMatch(describeSdkVersions(shimStatus({ ...versions, sdkChosen: true, loadedSdkVersion: '0.3.352' })) ?? '', /loaded/);
    // When npm was last asked is shown for "latest" only: an exact version is not looked up again.
    const checkedAt = '2026-12-18T11:55:50Z';
    const checked = describeSdkVersions(shimStatus({ ...versions, sdkChosen: true, wantedSdkVersion: 'latest', sdkCheckedAt: checkedAt })) ?? '';
    assert.ok(checked.includes(`= latest, npm checked ${new Date(checkedAt).toLocaleString()})`), checked);
    assert.doesNotMatch(describeSdkVersions(shimStatus({ ...versions, sdkChosen: true, wantedSdkVersion: '0.3.352', sdkCheckedAt: checkedAt })) ?? '', /npm checked/);
    assert.doesNotMatch(describeSdkVersions(shimStatus({ ...versions, sdkChosen: true, wantedSdkVersion: 'latest', sdkCheckedAt: 'garbage' })) ?? '', /npm checked/);
  });

  it('an agent host restart is offered only when a running agent host has another SDK version loaded', () => {
    const ready = { state: 'active', shimSdkVersion: '0.3.352' } as const;
    assert.equal(sdkWaitingForAgentHost(shimStatus({ ...ready, loadedSdkVersion: '0.3.304' })), '0.3.352');
    assert.equal(sdkWaitingForAgentHost(shimStatus({ ...ready, loadedSdkVersion: '0.3.352' })), undefined, 'already loaded');
    assert.equal(sdkWaitingForAgentHost(shimStatus(ready)), undefined, 'no agent host is running: the next one loads it anyway');
    assert.equal(sdkWaitingForAgentHost(shimStatus({ ...ready, state: 'pending-restart', loadedSdkVersion: '0.3.304' })), undefined, 'VS Code has to be quit first');
    assert.equal(sdkWaitingForAgentHost(shimStatus({ ...ready, state: 'disabled-pending-restart', loadedSdkVersion: '0.3.304' })), undefined);
    assert.match(describeLastRequest({ at: 0, model: 'claude-opus-4-8', requestedSpeed: 'fast', observedSpeed: 'standard' }) ?? '', /answered by claude-opus-4-8/);
    assert.doesNotMatch(describeLastRequest({ at: 0, model: 'claude-opus-5-5', requestedSpeed: 'fast', observedSpeed: 'fast' }) ?? '', /answered by/);
    const fable = { at: 0, model: 'claude-fable-5-2', requestedModel: 'claude-fable-5-2', requestedSpeed: 'fast', observedSpeed: 'fast' } as const;
    assert.doesNotMatch(describeLastRequest(fable) ?? '', /answered by/);
    assert.match(describeLastRequest({ ...fable, model: 'claude-opus-5-5' }) ?? '', /answered by claude-opus-5-5/);
  });

  it('builds a tooltip with problems and escapes markdown', () => {
    const md = buildTooltipMarkdown({ kind: 'fast' }, undefined, shimStatus({ state: 'error', problems: ['Run *Repair*'] }));
    assert.match(md, /\*\*Copilot Chat:\*\* Fast mode/);
    assert.match(md, /Run \\\*Repair\\\*/);
    assert.doesNotMatch(md, /Estimated cost/);
  });
});

describe('one-step setup plan', () => {
  const state = (over: Partial<OnboardingState> = {}): OnboardingState => ({
    hasStoredKey: false,
    keyEnv: { user: 'absent', inProcess: false },
    shim: { state: 'not-installed', sdkTarget: 'win32-x64' },
    claudeCode: { state: 'on', file: 'C:\\Users\\me\\.claude\\settings.json' },
    ...over,
  });

  it('a fresh install asks for the key, shares it, enables the shim and needs a restart', () => {
    const s = state();
    const plan = planOnboarding(s);
    assert.deepEqual(plan, { askForKey: true, shareKey: true, enableShim: true, claudeCode: false, claudeCodeSignIn: false, needsRestart: true });
    const text = describeOnboardingPlan(plan, s);
    assert.match(text, /ANTHROPIC_API_KEY/);
    assert.match(text, /unencrypted/, 'the confirmation says where the key ends up');
    assert.match(text, /VSCODE_AGENT_HOST_CLAUDE_SDK_ROOT/);
    assert.doesNotMatch(text, /npm/);
  });

  it('the confirmation says which Claude Agent SDK the agent gets and what that costs', () => {
    const latest = state({ sdkVersion: 'latest' });
    const text = describeOnboardingPlan(planOnboarding(latest), latest);
    assert.match(text, /newest release from npm.*170 MB.*every 6 hours/);
    assert.match(text, /Fable 5\.2 fast mode too \(\$16\/\$80 per MTok\)/);
    assert.match(text, /fastOpus\.claudeAgent\.sdkVersion to "vscode"/);
    assert.match(describeSdkChoice('0.3.352'), /Claude Agent SDK 0\.3\.352 from npm/);
    assert.deepEqual([describeSdkChoice(''), describeSdkChoice(undefined)], ['', ''], 'the version VS Code ships needs no words');
    // Not mentioned when the shim is not what Set Up turns on.
    const active = state({ sdkVersion: 'latest', shim: { state: 'active', sdkTarget: 'win32-x64' } });
    assert.doesNotMatch(describeOnboardingPlan(planOnboarding(active), active), /npm/);
  });

  it('a stored key with the shim waiting for a restart only shares the key', () => {
    const plan = planOnboarding(state({ hasStoredKey: true, shim: { state: 'pending-restart', sdkTarget: 'win32-x64' } }));
    assert.deepEqual(plan, { askForKey: false, shareKey: true, enableShim: false, claudeCode: false, claudeCodeSignIn: false, needsRestart: true });
  });

  it('adds the fast models to Claude Code only when its settings file can be changed safely', () => {
    const file = 'C:\\Users\\me\\.claude\\settings.json';
    const ready = { hasStoredKey: true, keyEnv: { user: 'owned', inProcess: true }, shim: { state: 'active', sdkTarget: 'win32-x64' } } as const;
    const off = state({ ...ready, claudeCode: { state: 'off', file } });
    const plan = planOnboarding(off);
    assert.deepEqual([plan.claudeCode, plan.claudeCodeSignIn, plan.needsRestart, hasOnboardingWork(plan)], [true, true, false, true]);
    const text = describeOnboardingPlan(plan, off);
    assert.ok(text.includes(file), 'the confirmation names the file it edits');
    assert.match(text, /ANTHROPIC_BASE_URL.*local proxy/);
    assert.match(text, /apiKeyHelper.*not written to the file/);
    assert.match(text, /only while a VS Code window with Fast Claude enabled is open/);
    assert.match(text, /whatever Claude Code's own fast-mode setting/);

    for (const blocked of ['blocked', 'unreadable', 'on'] as const) {
      const p = planOnboarding(state({ ...ready, claudeCode: { state: blocked, file } }));
      assert.deepEqual([p.claudeCode, hasOnboardingWork(p)], [false, false], blocked);
    }
    // No key in the user environment and none on its way: the rows are added, the sign-in entry is not.
    const noKey = state({ ...ready, keyEnv: { user: 'absent', inProcess: true }, claudeCode: { state: 'off', file } });
    assert.deepEqual([planOnboarding(noKey).claudeCode, planOnboarding(noKey).claudeCodeSignIn], [true, false]);
    assert.doesNotMatch(describeOnboardingPlan(planOnboarding(noKey), noKey), /apiKeyHelper/);
    // A fresh install shares the key in the same run, so the sign-in entry comes with it.
    assert.equal(planOnboarding(state({ claudeCode: { state: 'off', file } })).claudeCodeSignIn, true);
  });

  it('a key that is already in the environment is neither asked for nor replaced', () => {
    const userSet = planOnboarding(state({ keyEnv: { user: 'foreign', inProcess: false } }));
    assert.deepEqual([userSet.askForKey, userSet.shareKey, userSet.needsRestart], [false, false, true]);
    const loaded = planOnboarding(state({ keyEnv: { user: 'absent', inProcess: true }, shim: { state: 'active', sdkTarget: 'win32-x64' } }));
    assert.equal(hasOnboardingWork(loaded), false);
    assert.equal(loaded.needsRestart, false);
  });

  it('leaves a broken or foreign shim alone', () => {
    for (const shimState of ['error', 'foreign-override'] as const) {
      assert.equal(planOnboarding(state({ hasStoredKey: true, shim: { state: shimState, sdkTarget: 'win32-x64' } })).enableShim, false, shimState);
    }
  });

  it('plans the same steps on every OS; only the restart wording differs', () => {
    const plans = (['win32-x64', 'darwin-arm64', 'linux-x64'] as const).map((sdkTarget) => {
      const s = state({ shim: { state: 'not-installed', sdkTarget }, claudeCode: { state: 'off', file: '/home/me/.claude/settings.json' } });
      return { s, plan: planOnboarding(s) };
    });
    for (const { plan } of plans) {
      assert.deepEqual(plan, { askForKey: true, shareKey: true, enableShim: true, claudeCode: true, claudeCodeSignIn: true, needsRestart: true });
    }
    const [{ s, plan }] = plans;
    const text = (platform: NodeJS.Platform): string => describeOnboardingPlan(plan, s, platform);
    assert.match(text('win32'), /apply after you quit VS Code completely and start it again\.$/);
    assert.equal(text('darwin'), text('win32'));
    assert.match(text('linux'), /apply after you log out and back in and start VS Code again\.$/);
    assert.doesNotMatch(text('darwin') + text('linux'), /yourself/, 'no manual step on any OS');
  });

  it('words the key row of the status view', () => {
    assert.match(describeKeyEnv({ user: 'owned', inProcess: false }, 'win32'), /set by Fast Claude.*Quit VS Code completely/);
    assert.match(describeKeyEnv({ user: 'owned', inProcess: false }, 'linux'), /set by Fast Claude.*Log out and back in/);
    assert.doesNotMatch(describeKeyEnv({ user: 'owned', inProcess: true }), /Quit VS Code/);
    assert.match(describeKeyEnv({ user: 'absent', inProcess: false }), /Set Up/);
  });
});

describe('estimated cost', () => {
  const usage = { inputTokens: 1_000_000, cacheReadTokens: 0, cacheCreationTokens: 0, outputTokens: 0 };
  const near = (actual: number | undefined, expected: number): void => assert.ok(Math.abs((actual ?? NaN) - expected) < 1e-9, `${actual} != ${expected}`);

  it('prices by answering model and served speed, with cache multipliers on top', () => {
    near(estimateCostUsd({ ...usage, model: 'claude-opus-5-5', speed: 'fast' }), 8);
    near(estimateCostUsd({ ...usage, model: 'claude-opus-5-5', speed: 'standard' }), 4);
    near(estimateCostUsd({ ...usage, model: 'claude-fable-5-2', speed: 'fast' }), 16);
    near(estimateCostUsd({ ...usage, model: 'claude-fable-5-2', speed: null }), 8);
    near(estimateCostUsd({ ...usage, model: 'claude-opus-5-20260301', speed: 'fast' }), 10);
    near(estimateCostUsd({ ...usage, model: 'claude-opus-4-8', speed: 'fast' }), 5);
    const mixed = { inputTokens: 0, cacheReadTokens: 1_000_000, cacheCreationTokens: 1_000_000, outputTokens: 1_000_000 };
    near(estimateCostUsd({ ...mixed, model: 'claude-opus-5-5', speed: 'fast' }), 8 * 0.05 + 8 * 1.25 + 40);
    near(estimateCostUsd({ ...mixed, model: 'claude-fable-5-2', speed: 'fast' }), 16 * 0.025 + 16 * 1.25 + 80);
    near(estimateCostUsd({ ...mixed, model: 'claude-opus-5-5', speed: 'fast', cacheCreation1hTokens: 250_000 }), 8 * 0.05 + 8 * 1.25 * 0.75 + 8 * 2 * 0.25 + 40);
    assert.equal(estimateCostUsd({ ...usage, model: 'claude-unknown-9', speed: 'fast' }), undefined);
  });

  /** A store as two VS Code windows share it. */
  function memoryStore(raw?: unknown): CostStore & { raw: unknown; writes: number } {
    const store = {
      raw,
      writes: 0,
      update: async (change: Parameters<CostStore['update']>[0]) => {
        const { state, write } = await change(store.raw);
        if (write) {
          store.raw = JSON.parse(JSON.stringify(state));
          store.writes++;
        }
        return state;
      },
    };
    return store;
  }

  it('tracks sources, day, month and total across windows, and resets', async () => {
    const store = memoryStore();
    let changes = 0;
    const at = (day: number, month = 11): number => new Date(2026, month, day, 12).getTime();
    const a = new CostTracker(store, () => changes++);
    await a.record('copilot', { costUsd: 1.5, inputTokens: 1000, outputTokens: 10 }, at(30, 10));
    await a.record('copilot', { costUsd: 0.25, inputTokens: 2000, outputTokens: 20 }, at(16));
    await a.record('claudeCode', { costUsd: 0.5, inputTokens: 3000, cacheReadTokens: 2500, cacheWriteTokens: 400, outputTokens: 30 }, at(17));
    await a.record('claudeAgent', { inputTokens: 4000, cacheReadTokens: 500, outputTokens: 40 }, at(17));
    assert.equal(changes, 4);
    const s = a.summary(at(17));
    assert.deepEqual(s.today, { usd: 0.5, requests: 2, unpriced: 1, inputTokens: 7000, cacheReadTokens: 3000, cacheWriteTokens: 400, outputTokens: 70 });
    assert.equal(s.month.usd, 0.75);
    assert.equal(s.month.requests, 3);
    assert.equal(s.total.usd, 2.25);
    assert.equal(s.session.requests, 4);
    assert.equal(s.since, at(30, 10));
    assert.deepEqual(s.sources.map((x) => [x.source, x.total.requests, x.today.requests]), [['copilot', 2, 0], ['claudeAgent', 1, 1], ['claudeCode', 1, 1]]);

    const b = new CostTracker(store);
    assert.equal(b.summary(at(17)).total.requests, 0, 'a new window has loaded nothing yet');
    const writes = store.writes;
    await b.update(() => false, at(17));
    assert.equal(store.writes, writes, 'a look that changes nothing does not write');
    assert.equal(b.summary(at(17)).total.usd, 2.25);
    assert.equal(b.summary(at(17)).session.requests, 0, 'earlier usage is not part of this window');
    await b.record('test', { costUsd: 0.01 }, at(17));
    assert.equal(b.summary(at(17)).session.requests, 1);
    await a.update(() => false, at(17));
    assert.equal(a.summary(at(17)).session.requests, 5, 'usage from another window shows up after a look');

    await b.reset(at(18));
    assert.equal(b.summary(at(18)).total.requests, 0);
    assert.equal(b.summary(at(18)).session.requests, 0);
    assert.equal(b.summary(at(18)).since, at(18));
    await b.record('copilot', { costUsd: 1 }, at(18));
    assert.equal(b.summary(at(18)).session.requests, 1);
    await a.update(() => false, at(18));
    assert.equal(a.summary(at(18)).session.requests, 1, 'a reset in another window restarts the count here too');
  });

  it('ignores damaged or outdated stored values, keeps about two months of days and reports store errors', async () => {
    const damaged = {
      version: 2,
      total: { copilot: { usd: 'x', requests: -3 }, bogus: { usd: 9 } },
      days: { nonsense: { copilot: { usd: 5 } }, '2026-12-01': null },
      logs: { files: { a: { offset: -1 }, b: { offset: 5, recent: ['m', 7] } } },
    };
    const parsed = parseCostState(damaged, 5);
    assert.deepEqual(parsed.total, { copilot: { usd: 0, requests: 0, unpriced: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 } });
    assert.deepEqual(parsed.days, { '2026-12-01': {} });
    assert.deepEqual(parsed.logs, { scannedAt: 5, files: { b: { offset: 5, recent: ['m'] } } });
    assert.deepEqual(parseCostState({ version: 1, total: { usd: 3 } }, 9), { version: 2, since: 9, total: {}, days: {}, logs: { scannedAt: 9, files: {} } });

    const store = memoryStore(damaged);
    const tracker = new CostTracker(store);
    const start = new Date(2026, 0, 1, 12).getTime();
    for (let i = 0; i < 100; i++) await tracker.record('copilot', { costUsd: 1 }, start + i * 86_400_000);
    const state = store.raw as { days: Record<string, unknown>; total: { copilot: { usd: number } } };
    assert.equal(Object.keys(state.days).length, 62);
    assert.equal(state.total.copilot.usd, 100);
    assert.equal(dayKey(new Date(2026, 0, 5, 23, 59).getTime()), '2026-01-05');

    const errors: unknown[] = [];
    const failing = new CostTracker({ update: async () => Promise.reject(new Error('disk full')) }, undefined, (err) => errors.push(err));
    await failing.record('copilot', { costUsd: 1 });
    assert.match(String(errors[0]), /disk full/);
    assert.equal(failing.summary().total.requests, 0);
  });

  it('words costs for the status view and the tooltip', () => {
    assert.equal(formatUsd(0), '$0.00');
    assert.equal(formatUsd(0.004), '<$0.01');
    assert.equal(formatUsd(12.345), '$12.35');
    const empty = { usd: 0, requests: 0, unpriced: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };
    assert.equal(describeCostBucket(empty), 'no requests yet');
    assert.equal(
      describeCostBucket({ ...empty, usd: 3.2, requests: 2, unpriced: 1, inputTokens: 1_250_000, cacheReadTokens: 900_000, outputTokens: 4_600 }),
      '$3.20, 2 requests, 1,250,000 input (900,000 cached) / 4,600 output tokens, 1 not priced (unknown model)',
    );
    assert.equal(describeCostBucket({ ...empty, usd: 1, requests: 1, inputTokens: 500, outputTokens: 20 }), '$1.00, 1 request, 500 input / 20 output tokens');
    const last = { at: 0, model: 'claude-opus-5-5', requestedSpeed: 'fast', observedSpeed: 'fast', inputTokens: 12_345, cacheReadTokens: 12_000, cacheWriteTokens: 300, outputTokens: 678, costUsd: 0.123 } as const;
    assert.match(describeLastRequest(last) ?? '', /12,345 input \/ 678 output tokens, about \$0\.12$/);
    const bucket = (usd: number) => ({ ...empty, usd, requests: 1, inputTokens: 1_000 * usd, outputTokens: 10 * usd });
    const claudeCode = { source: 'claudeCode', today: bucket(2), month: bucket(3), total: bucket(4) } as const;
    const idle = { source: 'test', today: empty, month: empty, total: bucket(1) } as const;
    assert.equal(describeSourceCost(claudeCode), 'today $2.00, this month $3.00, total $4.00 (1 request)');
    const summary = { session: bucket(1), today: bucket(2), month: bucket(3), total: { ...bucket(4), cacheReadTokens: 1_234, unpriced: 1 }, since: 0, sources: [claudeCode, idle] };
    const md = buildTooltipMarkdown({ kind: 'fast' }, undefined, undefined, summary);
    assert.match(md, /\*\*Estimated cost:\*\* today \$2\\\.00, this month \$3\\\.00, this session \$1\\\.00/);

    const table = buildCostTooltipMarkdown(summary, last);
    assert.match(table, /\| \| Cost \| Requests \| Input \| Cache read \| Cache write \| Output \|/);
    assert.match(table, /\| Last Copilot Chat request \| \$0\\\.12 \| 1 \| 12,345 \| 12,000 \| 300 \| 678 \|/);
    assert.match(table, /\| Since this window opened \| \$1\\\.00 \| 1 \| 1,000 \| 0 \| 0 \| 10 \|/);
    assert.match(table, /\| Today \| \$2\\\.00 \| 1 \| 2,000 \| 0 \| 0 \| 20 \|/);
    assert.match(table, /\| Today: Claude Code \| \$2\\\.00 \| 1 \| 2,000 \| 0 \| 0 \| 20 \|/);
    assert.doesNotMatch(table, /Today: Test and benchmark/, 'sources without requests today get no row');
    assert.match(table, /\| Since .* \| \$4\\\.00 \| 1 \| 4,000 \| 1,234 \| 0 \| 40 \|/);
    assert.match(table, /1 request\(s\) from a model without a known price/);
    assert.match(buildCostTooltipMarkdown({ session: empty, today: empty, month: empty, total: empty, since: 0, sources: [] }, undefined), /No requests counted yet/);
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
