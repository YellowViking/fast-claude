// Model metadata advertised to VS Code. Plain data, no `vscode` import.
import { API_MODEL, BASE_CONTEXT_TOKENS, EFFORTS, FABLE_API_MODEL, MODEL_IDS, type Effort, type ModelKind, type ProviderConfig } from './types';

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
  const base = buildBaseModelInfos(config);
  if (config.maxInputTokens <= BASE_CONTEXT_TOKENS) return base;
  const label = contextLabel(config.maxInputTokens);
  return base.flatMap((m) => [
    m,
    {
      ...m,
      id: LONG_IDS[m.id],
      name: m.name.replace(/\)$/, `, ${label})`),
      detail: `${label} context · ${m.detail}`,
      tooltip: `${m.tooltip} Advertises a ${label} context window, so long chats send larger, slower and more expensive prompts.`,
      maxInputTokens: config.maxInputTokens,
    },
  ]);
}

const LONG_IDS: Record<string, string> = {
  [MODEL_IDS.fast]: MODEL_IDS.fastLong,
  [MODEL_IDS.standard]: MODEL_IDS.standardLong,
  [MODEL_IDS.fableFast]: MODEL_IDS.fableFastLong,
  [MODEL_IDS.fableStandard]: MODEL_IDS.fableStandardLong,
};

function contextLabel(tokens: number): string {
  return tokens % 1_000_000 === 0 ? `${tokens / 1_000_000}M` : `${Math.round(tokens / 1_000)}K`;
}

function buildBaseModelInfos(config: ProviderConfig): FastOpusModelInfo[] {
  const common = {
    maxInputTokens: Math.min(config.maxInputTokens, BASE_CONTEXT_TOKENS),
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
  const opus = { ...common, family: API_MODEL, version: API_MODEL } as const;
  const fable = { ...common, family: FABLE_API_MODEL, version: FABLE_API_MODEL } as const;
  const models: FastOpusModelInfo[] = [
    {
      ...opus,
      id: MODEL_IDS.fast,
      name: 'Claude Opus 5.5 (Fast)',
      detail: 'Fast mode · $8/$40 per MTok',
      tooltip:
        'Claude Opus 5.5 with speed: "fast" (up to 2.5x output tokens/sec) at fast-mode pricing, $8 input / $40 output per million tokens. ' +
        'Falls back to standard speed for a while if fast mode is rate-limited.',
    },
    {
      ...fable,
      id: MODEL_IDS.fableFast,
      name: 'Claude Fable 5.2 (Fast)',
      detail: 'Fast mode · $16/$80 per MTok',
      tooltip:
        'Claude Fable 5.2 with speed: "fast" at fast-mode pricing, $16 input / $80 output per million tokens. ' +
        'Falls back to standard speed for a while if fast mode is rate-limited.',
    },
  ];
  if (config.showStandardModel) {
    models.push(
      {
        ...opus,
        id: MODEL_IDS.standard,
        name: 'Claude Opus 5.5 (Standard)',
        detail: 'Standard speed',
        tooltip: 'Claude Opus 5.5 at standard speed and standard pricing.',
      },
      {
        ...fable,
        id: MODEL_IDS.fableStandard,
        name: 'Claude Fable 5.2 (Standard)',
        detail: 'Standard speed',
        tooltip: 'Claude Fable 5.2 at standard speed and standard pricing.',
      },
    );
  }
  return models;
}

export interface ModelRoute {
  /** The model id sent to the Messages API. */
  apiModel: string;
  kind: ModelKind;
}

export function modelRouteForId(id: string): ModelRoute {
  switch (id) {
    case MODEL_IDS.standard:
    case MODEL_IDS.standardLong:
      return { apiModel: API_MODEL, kind: 'standard' };
    case MODEL_IDS.fableFast:
    case MODEL_IDS.fableFastLong:
      return { apiModel: FABLE_API_MODEL, kind: 'fast' };
    case MODEL_IDS.fableStandard:
    case MODEL_IDS.fableStandardLong:
      return { apiModel: FABLE_API_MODEL, kind: 'standard' };
    default:
      return { apiModel: API_MODEL, kind: 'fast' };
  }
}
