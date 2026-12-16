// Translates Messages API stream events into VS Code response parts. Pure: the part constructors are
// injected through `PartFactory`, so this runs under plain Node with fake parts in unit tests.
import type Anthropic from '@anthropic-ai/sdk';
import { API_MODEL, FastOpusError } from './types';

export type StreamEvent = Anthropic.Messages.RawMessageStreamEvent | Anthropic.Beta.Messages.BetaRawMessageStreamEvent;

export interface PartFactory<P> {
  text(value: string): P;
  /** Absent when the runtime has no LanguageModelThinkingPart; thinking is then not shown. */
  thinking?: (value: string, id: string, metadata?: Readonly<Record<string, unknown>>) => P;
  toolCall(callId: string, name: string, input: object): P;
  data(data: Uint8Array, mimeType: string): P;
}

export interface ProgressSink<P> {
  report(part: P): void;
}

/** The JSON Copilot reads from a `usage` data part. Copilot drops the part unless every count is a number. */
export interface CopilotUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  prompt_tokens_details: { cached_tokens: number };
}

export interface TurnResult {
  model: string;
  stopReason: string | null;
  /** usage.speed from message_start: the speed that actually ran. */
  observedSpeed: string | null;
  inputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  outputTokens: number;
  toolCallCount: number;
  /**
   * Model that served the reply after a server-side refusal fallback: from a `fallback` block, or for
   * sticky-routed turns (which carry no block) from message_start naming another model.
   */
  fallbackModel: string | undefined;
  /** First streamed delta (any kind) and stream end, for tokens/sec. */
  firstDeltaAt: number | undefined;
  endedAt: number;
}

interface PendingToolCall {
  id: string;
  name: string;
  json: string;
}

const encoder = new TextEncoder();
/** Copilot's convention for closing a thinking section (see its Anthropic BYOK provider). */
export const THINKING_DONE_METADATA: Readonly<Record<string, unknown>> = { vscode_reasoning_done: true };

export const OUTPUT_LIMIT_NOTICE =
  '\n\n_(Claude reached the output limit and stopped early. Raise "fastOpus.copilot.maxOutputTokens" or ask it to continue.)_';
export const CONTEXT_LIMIT_NOTICE =
  "\n\n_(The conversation filled the model's context window, so Claude stopped early. Start a new chat or attach less context.)_";
export const EMPTY_REPLY_NOTICE = '_(Claude finished without a text answer.)_';

/** Usage counters in message_delta are cumulative but omitted (or null) when they don't apply. */
function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** True when usage.iterations says a fallback model served the message (beta field; covers sticky turns). */
function servedByFallback(usage: unknown): boolean {
  const iterations = (usage as { iterations?: unknown } | null | undefined)?.iterations;
  return Array.isArray(iterations) && iterations.some((e) => (e as { type?: unknown } | null)?.type === 'fallback_message');
}

export class StreamTranslator<P> {
  private reportedAny = false;
  private model = '';
  private messageId = '';
  private stopReason: string | null = null;
  private stopCategory: string | null = null;
  private observedSpeed: string | null = null;
  private inputTokens = 0;
  private cacheReadTokens = 0;
  private cacheCreationTokens = 0;
  private outputTokens = 0;
  private fallbackModel: string | undefined;
  /** A sticky-fallback notice waits for the first content block (a `fallback` block announces itself). */
  private stickyNoticePending = false;
  private fallbackAnnounced = false;
  private textEmitted = false;
  private firstDeltaAt: number | undefined;
  private readonly tools = new Map<number, PendingToolCall>();
  private readonly thinkingShown = new Set<number>();

  constructor(
    private readonly factory: PartFactory<P>,
    private readonly progress: ProgressSink<P>,
    /** API tool name -> caller's original name. */
    private readonly originalNames: ReadonlyMap<string, string>,
    private readonly now: () => number = Date.now,
    /** The model the request asked for; message_start naming another one means a refusal fallback served it. */
    private readonly requestedModel: string = API_MODEL,
  ) {}

  /** True once anything has been reported; after that a retry would duplicate output. */
  get reported(): boolean {
    return this.reportedAny;
  }

  handle(event: StreamEvent): void {
    switch (event.type) {
      case 'message_start': {
        const { message } = event;
        this.model = message.model;
        this.messageId = message.id;
        this.observedSpeed = message.usage.speed ?? null;
        this.inputTokens = count(message.usage.input_tokens) ?? 0;
        this.cacheReadTokens = count(message.usage.cache_read_input_tokens) ?? 0;
        this.cacheCreationTokens = count(message.usage.cache_creation_input_tokens) ?? 0;
        this.outputTokens = count(message.usage.output_tokens) ?? 0;
        // Sticky routing: after a refusal fallback the API serves later turns of the conversation from
        // the fallback model with no `fallback` block; message_start already names that model.
        if ((message.model && !message.model.startsWith(this.requestedModel)) || servedByFallback(message.usage)) {
          this.fallbackModel = message.model;
          this.stickyNoticePending = true;
        }
        break;
      }
      case 'content_block_start': {
        const block = event.content_block;
        if (block.type === 'fallback') {
          // Output before a fallback boundary came from the declined model; its tool calls must not run.
          this.tools.clear();
          this.fallbackModel = block.to.model;
          this.stickyNoticePending = false;
          this.fallbackAnnounced = true;
          this.emit(this.factory.text(`\n\n_(The request was declined and is continuing on ${block.to.model}.)_\n\n`));
          break;
        }
        this.flushStickyNotice();
        if (block.type === 'tool_use') this.tools.set(event.index, { id: block.id, name: block.name, json: '' });
        break;
      }
      case 'content_block_delta': {
        this.firstDeltaAt ??= this.now();
        const { delta } = event;
        if (delta.type === 'text_delta') {
          if (delta.text) {
            this.textEmitted = true;
            this.emit(this.factory.text(delta.text));
          }
        } else if (delta.type === 'thinking_delta') {
          if (delta.thinking && this.factory.thinking) {
            this.emit(this.factory.thinking(delta.thinking, this.thinkingId(event.index)));
            this.thinkingShown.add(event.index);
          }
        } else if (delta.type === 'input_json_delta') {
          const tool = this.tools.get(event.index);
          if (tool) tool.json += delta.partial_json;
        }
        break;
      }
      case 'content_block_stop': {
        if (this.thinkingShown.has(event.index) && this.factory.thinking) {
          this.emit(this.factory.thinking('', this.thinkingId(event.index), THINKING_DONE_METADATA));
        }
        break;
      }
      case 'message_delta': {
        this.stopReason = event.delta.stop_reason ?? this.stopReason;
        this.stopCategory = event.delta.stop_details?.category ?? null;
        const usage = event.usage;
        // Counters the API leaves out (undefined) or nulls keep the message_start value; `!== null`
        // alone would let an omitted counter turn the usage part into NaN.
        this.outputTokens = count(usage.output_tokens) ?? this.outputTokens;
        this.inputTokens = count(usage.input_tokens) ?? this.inputTokens;
        this.cacheReadTokens = count(usage.cache_read_input_tokens) ?? this.cacheReadTokens;
        this.cacheCreationTokens = count(usage.cache_creation_input_tokens) ?? this.cacheCreationTokens;
        if (!this.fallbackModel && servedByFallback(usage)) {
          this.fallbackModel = this.model || undefined;
          this.stickyNoticePending = this.fallbackModel !== undefined;
        }
        break;
      }
      case 'message_stop':
        break;
    }
  }

  /**
   * Called after the stream ended without an error. Emits buffered tool calls only now that the stop
   * reason says their input is complete, then any notice and the usage part.
   */
  finish(): TurnResult {
    // A proxy or a server-side cut can close the SSE stream cleanly before message_delta. The SDK does
    // not raise for that, so the missing stop reason is the only sign the reply is incomplete.
    if (this.stopReason === null) {
      throw new FastOpusError(
        'incomplete',
        'The response stream ended before Claude finished (no stop reason arrived), so nothing from it was run. Try again.',
      );
    }
    const endedAt = this.now();
    let toolCallCount = 0;
    const pending = [...this.tools.entries()].sort((a, b) => a[0] - b[0]).map(([, t]) => t);
    const outputCut = this.stopReason === 'max_tokens' || this.stopReason === 'model_context_window_exceeded';
    this.flushStickyNotice();

    if (this.stopReason === 'refusal') {
      // A refusal can come after partial output; its tool calls must not run.
      const category = this.stopCategory ? ` (category: ${this.stopCategory})` : '';
      this.emit(this.factory.text(`\n\n_Claude declined to continue this request${category}._`));
    } else if (pending.length > 0 && this.stopReason !== 'tool_use' && this.stopReason !== 'end_turn') {
      throw new FastOpusError(
        'truncated',
        outputCut
          ? `The response was truncated (${this.stopReason}) while Claude was writing a tool call, so the call was not run. ` +
              'Raise "fastOpus.copilot.maxOutputTokens" or ask for a smaller step.'
          : `Claude stopped (${this.stopReason}) while a tool call was pending, so the call was not run.`,
      );
    } else {
      const calls = pending.map((t) => ({ id: t.id, name: this.originalNames.get(t.name) ?? t.name, input: parseToolInput(t) }));
      for (const call of calls) {
        this.emit(this.factory.toolCall(call.id, call.name, call.input));
        toolCallCount++;
      }
      if (this.stopReason === 'max_tokens') this.emit(this.factory.text(OUTPUT_LIMIT_NOTICE));
      else if (this.stopReason === 'model_context_window_exceeded') this.emit(this.factory.text(CONTEXT_LIMIT_NOTICE));
      else if (!this.textEmitted && toolCallCount === 0 && !this.fallbackAnnounced) {
        // Copilot counts only text and tool calls; without this a thinking-only reply shows up as the
        // generic "No response from language model".
        this.emit(this.factory.text(EMPTY_REPLY_NOTICE));
      }
    }

    const promptTokens = this.inputTokens + this.cacheCreationTokens + this.cacheReadTokens;
    const usage: CopilotUsage = {
      prompt_tokens: promptTokens,
      completion_tokens: this.outputTokens,
      total_tokens: promptTokens + this.outputTokens,
      prompt_tokens_details: { cached_tokens: this.cacheReadTokens },
    };
    this.emit(this.factory.data(encoder.encode(JSON.stringify(usage)), 'usage'));

    return {
      model: this.model,
      stopReason: this.stopReason,
      observedSpeed: this.observedSpeed,
      inputTokens: this.inputTokens,
      cacheReadTokens: this.cacheReadTokens,
      cacheCreationTokens: this.cacheCreationTokens,
      outputTokens: this.outputTokens,
      toolCallCount,
      fallbackModel: this.fallbackModel,
      firstDeltaAt: this.firstDeltaAt,
      endedAt,
    };
  }

  private flushStickyNotice(): void {
    if (!this.stickyNoticePending || !this.fallbackModel) return;
    this.stickyNoticePending = false;
    this.fallbackAnnounced = true;
    this.emit(
      this.factory.text(
        `_(Answered by ${this.fallbackModel}, the refusal fallback model: after a refusal the API keeps routing this conversation there for a while, at that model's speed and price.)_\n\n`,
      ),
    );
  }

  private thinkingId(index: number): string {
    return `${this.messageId || 'msg'}-thinking-${index}`;
  }

  private emit(part: P): void {
    this.reportedAny = true;
    this.progress.report(part);
  }
}

function parseToolInput(tool: PendingToolCall): object {
  if (!tool.json.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(tool.json);
  } catch {
    throw new FastOpusError('bad-tool-input', `Claude produced invalid JSON input for tool "${tool.name}"; the call was not run.`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new FastOpusError('bad-tool-input', `Claude produced non-object input for tool "${tool.name}"; the call was not run.`);
  }
  return parsed;
}
