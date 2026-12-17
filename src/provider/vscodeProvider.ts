// The only provider module that imports `vscode`: binds the VS Code-free core to the LM provider API.
import * as vscode from 'vscode';
import { describeError, type Logger } from '../log';
import { RefusalFallbackSupport, describeChatError, runChatTurn } from './chat';
import { ClientCache, resolveBaseUrl } from './client';
import { prepareRequest, ToolMode, type ThinkingPartTest } from './convert';
import { FastSpeedState } from './fastState';
import { buildModelInfos, modelRouteForId, type FastOpusModelInfo } from './models';
import { runFastProbe, runSpeedBenchmark, type BenchmarkResult, type ProbeResult } from './probe';
import { readModelOptions, resolveEffort } from './request';
import type { PartFactory } from './stream';
import { estimateTokens } from './tokenCount';
import {
  FAST_OPUS_VENDOR,
  type CredentialSource,
  type FastOpusErrorCode,
  type LastRequestInfo,
  type ProviderConfig,
  type SpeedState,
} from './types';

export type RefreshReason = 'config' | 'credentials';

export interface ProviderHandle extends vscode.Disposable {
  readonly onDidChangeSpeedState: vscode.Event<SpeedState>;
  getSpeedState(): SpeedState;
  /** Last request's observed info, for status UI. */
  getLastRequestInfo(): LastRequestInfo | undefined;
  /**
   * Re-read config and fire onDidChangeLanguageModelChatInformation. 'credentials' (a new or removed API
   * key) also clears the sticky speed state, since another account may have fast mode or capacity.
   */
  refresh(reason?: RefreshReason): void;
  /**
   * Billed! Sends a tiny request (max_tokens ~64) and reports usage.speed and tokens/sec. Caller must
   * confirm with the user first. Resolves undefined when cancelled. A run served fast clears the sticky
   * speed state.
   */
  testFastMode(token?: vscode.CancellationToken): Promise<ProbeResult | undefined>;
  /** Billed! Two requests (fast, then standard) to measure the speedup. Resolves undefined when cancelled. */
  benchmark(token?: vscode.CancellationToken): Promise<BenchmarkResult | undefined>;
}

export interface ProviderDeps {
  log: Logger;
  credentials: CredentialSource;
  getConfig: () => ProviderConfig;
  /** Called after each completed chat request (not for Test Fast Mode or the benchmark). */
  onRequest?: (info: LastRequestInfo) => void;
}

/** Proposal-only part class (languageModelThinkingPart); present on the API object in 1.150 but not in stable typings. */
type ThinkingPartCtor = new (value: string | string[], id?: string, metadata?: { readonly [key: string]: unknown }) => object;

function runtimeThinkingPart(): ThinkingPartCtor | undefined {
  const ctor = (vscode as unknown as { LanguageModelThinkingPart?: unknown }).LanguageModelThinkingPart;
  return typeof ctor === 'function' ? (ctor as ThinkingPartCtor) : undefined;
}

function createPartFactory(thinkingCtor: ThinkingPartCtor | undefined): PartFactory<vscode.LanguageModelResponsePart> {
  return {
    text: (value) => new vscode.LanguageModelTextPart(value),
    toolCall: (callId, name, input) => new vscode.LanguageModelToolCallPart(callId, name, input),
    data: (data, mimeType) => new vscode.LanguageModelDataPart(data, mimeType),
    // VS Code 1.150 accepts thinking parts through progress even though the stable union type omits them.
    ...(thinkingCtor
      ? { thinking: (value, id, metadata) => new thinkingCtor(value, id, metadata) as vscode.LanguageModelResponsePart }
      : {}),
  };
}

function toLanguageModelError(code: FastOpusErrorCode, message: string): Error {
  return code === 'no-credentials' || code === 'auth' ? vscode.LanguageModelError.NoPermissions(message) : new Error(message);
}

class FastOpusChatProvider implements vscode.LanguageModelChatProvider<FastOpusModelInfo> {
  private readonly infoChanged = new vscode.EventEmitter<void>();
  readonly onDidChangeLanguageModelChatInformation = this.infoChanged.event;
  private readonly speedChanged = new vscode.EventEmitter<SpeedState>();
  readonly onDidChangeSpeedState = this.speedChanged.event;

  private readonly speedState = new FastSpeedState();
  private readonly refusalFallback = new RefusalFallbackSupport();
  private readonly clients = new ClientCache();
  private readonly thinkingCtor = runtimeThinkingPart();
  private readonly isThinkingPart: ThinkingPartTest;
  private readonly factory: PartFactory<vscode.LanguageModelResponsePart>;
  private readonly disposables: vscode.Disposable[] = [];
  private lastInfo: LastRequestInfo | undefined;
  private lastConfig: ProviderConfig;

  constructor(private readonly deps: ProviderDeps) {
    const ctor = this.thinkingCtor;
    this.isThinkingPart = ctor ? (part) => part instanceof ctor : () => false;
    this.factory = createPartFactory(ctor);
    this.lastConfig = deps.getConfig();
    const sub = this.speedState.onDidChange((state) => {
      deps.log.info(`Copilot fast-mode state: ${state.kind}${state.kind === 'fast' ? '' : ` (${state.reason})`}`);
      this.speedChanged.fire(state);
    });
    this.disposables.push(this.infoChanged, this.speedChanged, { dispose: () => sub.dispose() });
  }

  provideLanguageModelChatInformation(): FastOpusModelInfo[] {
    // Always list the models, even without credentials; a missing key fails at request time with a hint.
    return buildModelInfos(this.deps.getConfig());
  }

  async provideLanguageModelChatResponse(
    model: FastOpusModelInfo,
    messages: readonly vscode.LanguageModelChatRequestMessage[],
    options: vscode.ProvideLanguageModelChatResponseOptions,
    progress: vscode.Progress<vscode.LanguageModelResponsePart>,
    token: vscode.CancellationToken,
  ): Promise<void> {
    const config = this.deps.getConfig();
    const { kind, apiModel } = modelRouteForId(model.id);
    const effort = resolveEffort(options.modelConfiguration, options.modelOptions, config.effort);
    const ignored = readModelOptions(options.modelOptions).ignored;
    if (ignored.length > 0) this.deps.log.trace(`Ignoring modelOptions keys: ${ignored.join(', ')}`);

    const prepared = prepareRequest(messages, {
      tools: options.tools ?? [],
      toolMode: options.toolMode === vscode.LanguageModelChatToolMode.Required ? ToolMode.Required : ToolMode.Auto,
      isThinkingPart: this.isThinkingPart,
    });

    const controller = new AbortController();
    const cancel = token.onCancellationRequested(() => controller.abort());
    try {
      if (token.isCancellationRequested) return;
      const apiKey = await this.deps.credentials.getStoredApiKey();
      const client = this.clients.get({ apiKey, baseUrl: config.baseUrl });
      const outcome = await runChatTurn(
        { client, speedState: this.speedState, log: this.deps.log, refusalFallback: this.refusalFallback },
        { model: kind, apiModel, prepared, config, effort, factory: this.factory, progress, signal: controller.signal },
      );
      if (outcome.kind === 'cancelled') return;
      this.lastInfo = outcome.info;
      this.deps.onRequest?.(outcome.info);
      const { turn } = outcome;
      this.deps.log.info(
        `${model.id} via ${options.requestInitiator ?? 'unknown'}: effort=${effort} requested=${outcome.requestedSpeed}` +
          `${outcome.fellBack ? ' (fell back)' : ''} observed=${turn.observedSpeed ?? 'unknown'} stop=${turn.stopReason} ` +
          `in=${turn.inputTokens} cacheRead=${turn.cacheReadTokens} cacheWrite=${turn.cacheCreationTokens} out=${turn.outputTokens}` +
          (outcome.info.tokensPerSecond !== undefined ? ` tps=${outcome.info.tokensPerSecond.toFixed(1)}` : '') +
          (turn.fallbackModel ? ` refusalFallback=${turn.fallbackModel}` : turn.model && turn.model !== apiModel ? ` model=${turn.model}` : ''),
      );
    } catch (err) {
      if (token.isCancellationRequested) return;
      const { code, message } = describeChatError(err);
      this.deps.log.error(`${model.id} request failed: ${message}`, code === 'api' ? err : undefined);
      throw toLanguageModelError(code, message);
    } finally {
      cancel.dispose();
    }
  }

  async provideTokenCount(
    _model: FastOpusModelInfo,
    text: string | vscode.LanguageModelChatRequestMessage,
  ): Promise<number> {
    return estimateTokens(text, this.isThinkingPart);
  }

  getSpeedState(): SpeedState {
    return this.speedState.get();
  }

  getLastRequestInfo(): LastRequestInfo | undefined {
    return this.lastInfo;
  }

  refresh(reason: RefreshReason = 'config'): void {
    const previous = this.lastConfig;
    const config = this.deps.getConfig();
    this.lastConfig = config;
    if (reason === 'credentials' || previous.baseUrl !== config.baseUrl) {
      // Another account or endpoint: its fast-mode access, rate limits and beta support are unknown.
      this.speedState.reset();
      this.refusalFallback.reset();
      this.clients.clear();
    } else if (previous.fallbackToStandard !== config.fallbackToStandard) {
      this.speedState.reset();
    } else if (JSON.stringify(previous) !== JSON.stringify(config)) {
      // Any other Copilot setting change is the documented way to try fast again after a speed
      // rejection. It does not end a 429/529 cooldown: a new effort level does not add capacity.
      this.speedState.resetStandardOnly();
    }
    this.infoChanged.fire();
  }

  async testFastMode(token?: vscode.CancellationToken): Promise<ProbeResult | undefined> {
    return this.billedCall('Fast-mode test', token, async (client, signal, config) => {
      const result = await runFastProbe(client, signal);
      this.deps.log.info(
        `Fast-mode test against ${resolveBaseUrl(config.baseUrl)}: observed speed=${result.observedSpeed ?? 'unknown'} ` +
          `out=${result.outputTokens} in ${result.ms}ms`,
      );
      // Served fast: whatever made requests fall back no longer applies.
      if (result.observedSpeed === 'fast') this.speedState.reset();
      return result;
    });
  }

  async benchmark(token?: vscode.CancellationToken): Promise<BenchmarkResult | undefined> {
    return this.billedCall('Speed benchmark', token, async (client, signal, config) => {
      const result = await runSpeedBenchmark(client, signal);
      const run = (r: BenchmarkResult['fast']): string =>
        `${r.requestedSpeed}->${r.observedSpeed ?? 'unknown'} out=${r.outputTokens} ttft=${r.timeToFirstTokenMs}ms ` +
        `gen=${r.generationMs}ms tps=${r.tokensPerSecond?.toFixed(1) ?? '-'}`;
      this.deps.log.info(
        `Speed benchmark against ${resolveBaseUrl(config.baseUrl)}: ${run(result.fast)}; ${run(result.standard)}; ` +
          `speedup=${result.speedup?.toFixed(2) ?? '-'}`,
      );
      return result;
    });
  }

  private async billedCall<T>(
    label: string,
    token: vscode.CancellationToken | undefined,
    fn: (client: ReturnType<ClientCache['get']>, signal: AbortSignal, config: ProviderConfig) => Promise<T>,
  ): Promise<T | undefined> {
    const config = this.deps.getConfig();
    const controller = new AbortController();
    const cancel = token?.onCancellationRequested(() => controller.abort());
    try {
      if (token?.isCancellationRequested) return undefined;
      const apiKey = await this.deps.credentials.getStoredApiKey();
      const client = this.clients.get({ apiKey, baseUrl: config.baseUrl });
      return await fn(client, controller.signal, config);
    } catch (err) {
      // Cancelling is not a failure: no error toast, no error log.
      if (token?.isCancellationRequested || controller.signal.aborted) return undefined;
      const { code, message } = describeChatError(err);
      this.deps.log.error(`${label} failed: ${message}`);
      throw toLanguageModelError(code, message);
    } finally {
      cancel?.dispose();
    }
  }

  dispose(): void {
    for (const d of this.disposables.splice(0)) {
      try {
        d.dispose();
      } catch (err) {
        this.deps.log.warn(`Dispose failed: ${describeError(err)}`);
      }
    }
  }
}

export function registerFastOpusProvider(deps: ProviderDeps): ProviderHandle {
  const provider = new FastOpusChatProvider(deps);
  const registration = vscode.lm.registerLanguageModelChatProvider(FAST_OPUS_VENDOR, provider);
  return {
    onDidChangeSpeedState: provider.onDidChangeSpeedState,
    getSpeedState: () => provider.getSpeedState(),
    getLastRequestInfo: () => provider.getLastRequestInfo(),
    refresh: (reason) => provider.refresh(reason),
    testFastMode: (token) => provider.testFastMode(token),
    benchmark: (token) => provider.benchmark(token),
    dispose: () => {
      registration.dispose();
      provider.dispose();
    },
  };
}
