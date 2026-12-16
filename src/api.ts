// The API returned from activate(), for other extensions:
//   const api = vscode.extensions.getExtension('local.fast-opus')?.exports as FastOpusApi | undefined;
// VS Code-free so it can be unit-tested.
import { FAST_OPUS_VENDOR, MODEL_IDS, type SpeedState } from './provider/types';
import type { ShimStatus } from './shim';

export interface FastOpusApi {
  readonly apiVersion: 1;
  /** Language model vendor for vscode.lm.selectChatModels({ vendor }). */
  readonly vendor: typeof FAST_OPUS_VENDOR;
  readonly modelIds: typeof MODEL_IDS;
  /**
   * Options to merge into your own Claude Agent SDK query()/startup() options to opt into fast mode
   * (the flag-settings tier `fastMode: true`). Claude Code then sends speed "fast" only for models
   * that support it and handles fast-mode rate limits itself. Returns a fresh object on every call.
   */
  agentSdkFastOptions(): { settings: { fastMode: true } };
  getStatus(): Promise<{ copilot: SpeedState; claudeAgent: ShimStatus }>;
}

export interface FastOpusApiDeps {
  getSpeedState(): SpeedState;
  getShimStatus(): Promise<ShimStatus>;
}

export function createFastOpusApi(deps: FastOpusApiDeps): FastOpusApi {
  return Object.freeze({
    apiVersion: 1 as const,
    vendor: FAST_OPUS_VENDOR,
    modelIds: Object.freeze({ ...MODEL_IDS }),
    agentSdkFastOptions: () => ({ settings: { fastMode: true as const } }),
    getStatus: async () => ({ copilot: deps.getSpeedState(), claudeAgent: await deps.getShimStatus() }),
  });
}
