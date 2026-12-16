// Public surface of the Copilot language model provider (docs/ARCHITECTURE.md, Part A).
export { registerFastOpusProvider, type ProviderHandle, type RefreshReason } from './vscodeProvider';
export type { BenchmarkResult, BenchmarkRun, ProbeResult } from './probe';
export {
  FAST_OPUS_VENDOR,
  MODEL_IDS,
  DEFAULT_PROVIDER_CONFIG,
  EFFORTS,
  type Effort,
  type ProviderConfig,
  type CredentialSource,
  type SpeedState,
  type LastRequestInfo,
} from './types';
