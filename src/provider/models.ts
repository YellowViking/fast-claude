// Model metadata advertised to VS Code. Plain data, no `vscode` import.
import { API_MODEL, EFFORTS, MODEL_IDS, type Effort, type ModelKind, type ProviderConfig } from './types';

const EFFORT_LABELS: Record<Effort, string> = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra High', max: 'Max' };

/**
 * The model-configuration key for effort. VS Code 1.150 uses `reasoningEffort` as its standard key: the
 * agent host's BYOK bridge reads `configurationSchema.properties.reasoningEffort` to offer effort levels
 * and forwards the session's choice as `modelConfiguration.reasoningEffort`, and managed defaults
 * (`vscode.modelConfiguration.defaults`) only recognize that key.
 */
export const EFFORT_CONFIG_KEY = 'reasoningEffort';

/** Structurally a vscode.LanguageModelChatInformation plus the runtime-only `configurationSchema`. */
export interface FastOpusModelInfo {
  readonly id: string;
  readonly name: string;
  readonly family: string;
  readonly version: string;
  readonly detail: string;
  readonly tooltip: string;
  readonly maxInputTokens: number;
  readonly maxOutputTokens: number;
  readonly capabilities: { readonly toolCalling: true; readonly imageInput: true };
  readonly configurationSchema: {
    readonly properties: {
      readonly reasoningEffort: {
        readonly type: 'string';
        readonly title: string;
        readonly enum: readonly Effort[];
        readonly enumItemLabels: string[];
        readonly default: Effort;
        readonly group: string;
      };
    };
  };
}

/**
 * Never add `capabilities.editTools`, `apiType` or `adaptiveThinking`: in VS Code 1.150 each requires an API
 * proposal and throws, which blanks the vendor's whole model list.
 */
export function buildModelInfos(config: ProviderConfig): FastOpusModelInfo[] {
  const common = {
    family: API_MODEL,
    version: API_MODEL,
    maxInputTokens: config.maxInputTokens,
    maxOutputTokens: config.maxOutputTokens,
    capabilities: { toolCalling: true, imageInput: true },
    configurationSchema: {
      properties: {
        [EFFORT_CONFIG_KEY]: {
          type: 'string',
          title: 'Effort',
          enum: EFFORTS,
          enumItemLabels: EFFORTS.map((e) => EFFORT_LABELS[e]),
          default: config.effort,
          group: 'navigation',
        },
      },
    },
  } as const;
  const models: FastOpusModelInfo[] = [
    {
      ...common,
      id: MODEL_IDS.fast,
      name: 'Claude Opus 5.5 (Fast)',
      detail: 'Fast mode · $8/$40 per MTok',
      tooltip:
        'Claude Opus 5.5 with speed: "fast" (up to 2.5x output tokens/sec) at fast-mode pricing, $8 input / $40 output per million tokens. ' +
        'Falls back to standard speed for a while if fast mode is rate-limited.',
    },
  ];
  if (config.showStandardModel) {
    models.push({
      ...common,
      id: MODEL_IDS.standard,
      name: 'Claude Opus 5.5 (Standard)',
      detail: 'Standard speed',
      tooltip: 'Claude Opus 5.5 at standard speed and standard pricing.',
    });
  }
  return models;
}

export function modelKindForId(id: string): ModelKind {
  return id === MODEL_IDS.standard ? 'standard' : 'fast';
}
