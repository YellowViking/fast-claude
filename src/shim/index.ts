// Public surface of the Claude Agent SDK shim (docs/ARCHITECTURE.md, Part B). VS Code-free.
export { ClaudeAgentShimManager } from './shimManager';
export type { ShimState, ShimStatus, ClaudeAgentShimManagerOptions } from './shimManager';
export {
  SDK_ROOT_ENV_VAR,
  createDefaultUserEnvVar,
  createWindowsUserEnvVar,
  createMacUserEnvVar,
  createLinuxUserEnvVar,
  restartHint,
  restartStep,
} from './envVar';
export type { UserEnvVar } from './envVar';
export { API_KEY_ENV_VAR, ApiKeyEnv } from './apiKeyEnv';
export type { ApiKeyEnvStatus, ShareResult, UnshareResult } from './apiKeyEnv';
export { claimOnce, releaseClaim } from './claim';
export { defaultFastOpusHome } from './paths';
export { computeSdkTarget } from './sdkTarget';
export { normalizeSdkSpec } from './npmRegistry';
export type { ShimActivity } from './shimFiles';
