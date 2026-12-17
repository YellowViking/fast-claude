// "Test fast mode" and "Benchmark fast vs standard": tiny billed requests that report usage.speed.
// No `vscode` import.
import type Anthropic from '@anthropic-ai/sdk';
import { priceUsage, type PricedUsage } from './pricing';
import { API_MODEL, type Speed } from './types';

export const PROBE_PROMPT = 'Reply with the single word: OK';
export const PROBE_MAX_TOKENS = 64;

export interface ProbeResult {
  observedSpeed: string | null;
  outputTokens: number;
  ms: number;
  text: string;
  /** Token usage and estimated cost, for the cost tracker. */
  cost: PricedUsage;
}

function messageCost(message: Anthropic.Messages.Message, requested: Speed): PricedUsage {
  const usage = message.usage;
  return priceUsage({
    model: message.model,
    speed: usage.speed ?? requested,
    inputTokens: usage.input_tokens,
    cacheReadTokens: usage.cache_read_input_tokens ?? 0,
    cacheCreationTokens: usage.cache_creation_input_tokens ?? 0,
    outputTokens: usage.output_tokens,
  });
}

/** Always asks for fast with no retries and no fallback, so the result reflects fast mode itself. */
export async function runFastProbe(client: Anthropic, signal?: AbortSignal, now: () => number = Date.now): Promise<ProbeResult> {
  const started = now();
  const stream = client.messages.stream(
    {
      model: API_MODEL,
      max_tokens: PROBE_MAX_TOKENS,
      speed: 'fast',
      thinking: { type: 'adaptive', display: 'omitted' },
      output_config: { effort: 'low' },
      messages: [{ role: 'user', content: PROBE_PROMPT }],
    },
    { signal, maxRetries: 0 },
  );
  const message = await stream.finalMessage();
  const text = message.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
  return {
    observedSpeed: message.usage.speed ?? null,
    outputTokens: message.usage.output_tokens,
    ms: now() - started,
    text,
    cost: messageCost(message, 'fast'),
  };
}

/** Long enough that generation, not time to first token, dominates (~800 output tokens). */
export const BENCHMARK_PROMPT =
  'Explain in about 600 words how a hash table works: hashing, buckets, collisions (chaining and open addressing), ' +
  'load factor and resizing, and typical time complexity. Plain prose, no headings, no lists, no code.';
export const BENCHMARK_MAX_TOKENS = 2_000;

export interface BenchmarkRun {
  requestedSpeed: Speed;
  observedSpeed: string | null;
  outputTokens: number;
  /** Request start to the first streamed delta. */
  timeToFirstTokenMs: number;
  /** First streamed delta to the end of the stream. */
  generationMs: number;
  /** Output tokens over generationMs; excludes time to first token. */
  tokensPerSecond: number | undefined;
  /** Token usage and estimated cost, for the cost tracker. */
  cost: PricedUsage;
}

export interface BenchmarkResult {
  fast: BenchmarkRun;
  standard: BenchmarkRun;
  /** fast / standard tokens per second, when both are known. */
  speedup: number | undefined;
}

async function benchmarkRun(client: Anthropic, speed: Speed, signal: AbortSignal | undefined, now: () => number): Promise<BenchmarkRun> {
  const started = now();
  let firstDeltaAt: number | undefined;
  const stream = client.messages.stream(
    {
      model: API_MODEL,
      max_tokens: BENCHMARK_MAX_TOKENS,
      ...(speed === 'fast' ? { speed: 'fast' as const } : {}),
      thinking: { type: 'adaptive', display: 'omitted' },
      output_config: { effort: 'low' },
      messages: [{ role: 'user', content: BENCHMARK_PROMPT }],
    },
    // No retries and no fallback: each run measures exactly the speed it asked for.
    { signal, maxRetries: 0 },
  );
  for await (const event of stream) {
    if (event.type === 'content_block_delta') firstDeltaAt ??= now();
  }
  const message = await stream.finalMessage();
  const endedAt = now();
  const first = firstDeltaAt ?? endedAt;
  const generationMs = endedAt - first;
  const outputTokens = message.usage.output_tokens;
  return {
    requestedSpeed: speed,
    observedSpeed: message.usage.speed ?? null,
    outputTokens,
    timeToFirstTokenMs: first - started,
    generationMs,
    tokensPerSecond: generationMs > 0 ? (outputTokens * 1000) / generationMs : undefined,
    cost: messageCost(message, speed),
  };
}

/** Billed: two requests (fast, then standard) with the same prompt. Callers must confirm with the user. */
export async function runSpeedBenchmark(client: Anthropic, signal?: AbortSignal, now: () => number = Date.now): Promise<BenchmarkResult> {
  const fast = await benchmarkRun(client, 'fast', signal, now);
  const standard = await benchmarkRun(client, 'standard', signal, now);
  const speedup = fast.tokensPerSecond !== undefined && standard.tokensPerSecond ? fast.tokensPerSecond / standard.tokensPerSecond : undefined;
  return { fast, standard, speedup };
}
