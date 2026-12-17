// Builds Messages API request bodies. Pure: no `vscode` import.
import type Anthropic from '@anthropic-ai/sdk';
import type { PreparedRequest } from './convert';
import { API_MODEL, REFUSAL_FALLBACK_BETA, isEffort, type Effort, type Speed } from './types';

export interface RequestSettings {
  /** Messages API model id; claude-opus-5-5 when absent. */
  model?: string;
  speed: Speed;
  effort: Effort;
  maxOutputTokens: number;
  showThinking: boolean;
  refusalFallback: boolean;
}

export type BuiltRequest =
  | { endpoint: 'beta'; params: Anthropic.Beta.Messages.MessageCreateParamsStreaming }
  | { endpoint: 'messages'; params: Anthropic.Messages.MessageCreateParamsStreaming };

/**
 * The SDK sets `stream: true` itself in `.stream()`; we set it too so the body types are the streaming
 * variants and a non-streaming call can never be built from them by mistake.
 */
export function buildRequest(prepared: PreparedRequest, settings: RequestSettings): BuiltRequest {
  const common = {
    model: settings.model ?? API_MODEL,
    max_tokens: settings.maxOutputTokens,
    messages: prepared.messages,
    stream: true as const,
    // Opus 5.5 rejects `disabled` and `budget_tokens`; adaptive is the only valid form.
    thinking: { type: 'adaptive' as const, display: settings.showThinking ? ('summarized' as const) : ('omitted' as const) },
    output_config: { effort: settings.effort },
    // Top-level automatic caching: the API puts the breakpoint on the last cacheable block.
    cache_control: { type: 'ephemeral' as const },
    ...(prepared.system !== undefined ? { system: prepared.system } : {}),
    // Opus 5.5 returns 400 on tool_choice any/tool; a required call is steered by a system message instead.
    ...(prepared.tools.tools.length > 0 ? { tools: prepared.tools.tools, tool_choice: { type: 'auto' as const } } : {}),
    // The standard path omits `speed` entirely rather than sending 'standard'.
    ...(settings.speed === 'fast' ? { speed: 'fast' as const } : {}),
  };
  if (settings.refusalFallback) {
    // With `fallbacks: "default"` no entry may set `speed`; per the refusal/fallback docs each fallback
    // attempt runs fast only where fast mode is available on that model and at standard speed otherwise,
    // so `speed: "fast"` is never forced onto a fallback model that cannot take it.
    return { endpoint: 'beta', params: { ...common, betas: [REFUSAL_FALLBACK_BETA], fallbacks: 'default' } };
  }
  return { endpoint: 'messages', params: common };
}

export interface ModelOptionsReading {
  effort: Effort | undefined;
  /** Keys present but not used (never includes `_`-prefixed Copilot-internal keys). */
  ignored: string[];
}

/**
 * Reads the few `modelOptions` we honour. Nothing from modelOptions is ever spread into the request body:
 * Copilot passes internal `_`-prefixed keys there, and temperature/top_p/top_k are a 400 on this API version.
 */
export function readModelOptions(modelOptions: { readonly [name: string]: unknown } | undefined): ModelOptionsReading {
  const ignored: string[] = [];
  let effort: Effort | undefined;
  for (const [key, value] of Object.entries(modelOptions ?? {})) {
    if (key.startsWith('_')) continue;
    if ((key === 'effort' || key === 'reasoningEffort') && isEffort(value)) effort = value;
    else ignored.push(key);
  }
  return { effort, ignored };
}

/**
 * Effort precedence: picker or session choice (modelConfiguration.reasoningEffort, VS Code's standard key;
 * `effort` is still read for older callers) > modelOptions > extension setting.
 */
export function resolveEffort(
  modelConfiguration: { readonly [key: string]: unknown } | undefined,
  modelOptions: { readonly [name: string]: unknown } | undefined,
  configured: Effort,
): Effort {
  for (const picked of [modelConfiguration?.reasoningEffort, modelConfiguration?.effort]) {
    if (isEffort(picked)) return picked;
  }
  return readModelOptions(modelOptions).effort ?? configured;
}
