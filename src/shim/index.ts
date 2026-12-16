// Public surface of the Claude Agent SDK shim (docs/ARCHITECTURE.md, Part B). VS Code-free.
export { ClaudeAgentShimManager } from './shimManager';
export type { ShimState, ShimStatus, ClaudeAgentShimManagerOptions } from './shimManager';
export {
  SDK_ROOT_ENV_VAR,
  ManualEnvVarSetupError,
  createDefaultUserEnvVar,
  createWindowsUserEnvVar,
  createManualUserEnvVar,
} from './envVar';
export type { UserEnvVar } from './envVar';
export { defaultFastOpusHome } from './paths';
export { computeSdkTarget } from './sdkTarget';
export type { ShimActivity } from './shimFiles';
