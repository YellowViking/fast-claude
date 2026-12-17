// Estimated request cost from the token usage the API reports. No `vscode` import.

interface ModelPrice {
  model: string;
  /** USD per million tokens: [input, output]. */
  standard: readonly [number, number];
  fast?: readonly [number, number];
  /** Cache-read price as a fraction of the input price. */
  cacheRead: number;
}

// From https://platform.claude.com/docs/en/about-claude/pricing (December 2026).
// Matched by prefix in order, so 'claude-opus-5-5' must come before 'claude-opus-5'.
const PRICES: readonly ModelPrice[] = [
  { model: 'claude-fable-5-2', standard: [8, 40], fast: [16, 80], cacheRead: 0.025 },
  { model: 'claude-opus-5-5', standard: [4, 20], fast: [8, 40], cacheRead: 0.05 },
  // Possible refusal-fallback models.
  { model: 'claude-opus-5', standard: [5, 25], fast: [10, 50], cacheRead: 0.1 },
  { model: 'claude-opus-4-8', standard: [5, 25], cacheRead: 0.1 },
];

const CACHE_WRITE_5M_MULTIPLIER = 1.25;
const CACHE_WRITE_1H_MULTIPLIER = 2;

export interface RequestUsage {
  /** The model that answered. */
  model: string;
  /** The speed that ran (usage.speed), or the requested one when the API did not say. */
  speed: string | null;
  /** Uncached input tokens. */
  inputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  /** The part of cacheCreationTokens written to the 1-hour cache (Claude Code uses it); the rest is 5-minute. */
  cacheCreation1hTokens?: number;
  outputTokens: number;
}

/** USD, or undefined when the model's price is not known. Cache multipliers apply on top of fast-mode prices. */
export function estimateCostUsd(usage: RequestUsage): number | undefined {
  const price = PRICES.find((p) => usage.model.startsWith(p.model));
  if (!price) return undefined;
  const [input, output] = usage.speed === 'fast' && price.fast ? price.fast : price.standard;
  const write1h = Math.min(usage.cacheCreation1hTokens ?? 0, usage.cacheCreationTokens);
  return (
    (usage.inputTokens * input +
      (usage.cacheCreationTokens - write1h) * input * CACHE_WRITE_5M_MULTIPLIER +
      write1h * input * CACHE_WRITE_1H_MULTIPLIER +
      usage.cacheReadTokens * input * price.cacheRead +
      usage.outputTokens * output) /
    1_000_000
  );
}

/** One request as the cost tracker counts it. */
export interface PricedUsage {
  /** Absent when the answering model's price is unknown. */
  costUsd?: number;
  /** All prompt tokens: uncached, cache writes and cache reads. */
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
}

export function priceUsage(usage: RequestUsage): PricedUsage {
  const costUsd = estimateCostUsd(usage);
  return {
    ...(costUsd !== undefined ? { costUsd } : {}),
    inputTokens: usage.inputTokens + usage.cacheReadTokens + usage.cacheCreationTokens,
    cacheReadTokens: usage.cacheReadTokens,
    cacheWriteTokens: usage.cacheCreationTokens,
    outputTokens: usage.outputTokens,
  };
}
