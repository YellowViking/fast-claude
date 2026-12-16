// Converts VS Code chat messages into an Anthropic Messages request.
// No `vscode` import: parts are classified by shape (plus an injected thinking-part test),
// so this module runs under plain Node in unit tests.
import type Anthropic from '@anthropic-ai/sdk';

type MessageParam = Anthropic.Messages.MessageParam;
type ContentBlockParam = Anthropic.Messages.ContentBlockParam;
type TextBlockParam = Anthropic.Messages.TextBlockParam;
type ImageBlockParam = Anthropic.Messages.ImageBlockParam;
type DocumentBlockParam = Anthropic.Messages.DocumentBlockParam;
type ToolResultBlockParam = Anthropic.Messages.ToolResultBlockParam;
type ToolUseBlockParam = Anthropic.Messages.ToolUseBlockParam;
type ToolParam = Anthropic.Messages.Tool;
type ImageMediaType = Anthropic.Messages.Base64ImageSource['media_type'];
type ToolResultContent = TextBlockParam | ImageBlockParam | DocumentBlockParam;

/** Mirrors vscode.LanguageModelChatMessageRole. System (3) exists at runtime but not in the stable enum. */
export const Role = { User: 1, Assistant: 2, System: 3 } as const;
/** Mirrors vscode.LanguageModelChatToolMode. */
export const ToolMode = { Auto: 1, Required: 2 } as const;

export const TOOL_REQUIRED_NUDGE = 'You must respond by calling one of the provided tools.';
export const CANCELLED_TOOL_RESULT = 'Tool call was cancelled.';
/** Appended when history ends with an assistant turn, because Opus 5.5 rejects assistant prefill. */
export const CONTINUE_PROMPT = 'Continue.';
/** Prepended when history starts with an assistant turn: the first message must be from the user. */
export const LEADING_USER_PROMPT = '(conversation continues)';

export interface MessageLike {
  readonly role: number;
  readonly content: ReadonlyArray<unknown>;
}
export interface ToolLike {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: object | undefined;
}

export type ClassifiedPart =
  | { kind: 'text'; value: string }
  | { kind: 'thinking' }
  | { kind: 'toolCall'; callId: string; name: string; input: unknown }
  | { kind: 'toolResult'; callId: string; content: ReadonlyArray<unknown>; isError: boolean }
  | { kind: 'data'; mimeType: string; data: Uint8Array }
  | { kind: 'other'; value: unknown };

/**
 * Thinking parts and text parts share the `value: string` shape, so the caller supplies an exact test
 * (instanceof the runtime class in VS Code). The default only recognizes parts that carry thinking-only fields.
 */
export type ThinkingPartTest = (part: unknown) => boolean;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

export function classifyPart(part: unknown, isThinking: ThinkingPartTest = () => false): ClassifiedPart {
  if (isThinking(part)) return { kind: 'thinking' };
  if (!isRecord(part)) return typeof part === 'string' ? { kind: 'text', value: part } : { kind: 'other', value: part };
  if (typeof part.callId === 'string' && typeof part.name === 'string' && 'input' in part) {
    return { kind: 'toolCall', callId: part.callId, name: part.name, input: part.input };
  }
  if (typeof part.callId === 'string' && Array.isArray(part.content)) {
    return { kind: 'toolResult', callId: part.callId, content: part.content, isError: part.isError === true };
  }
  if (typeof part.mimeType === 'string' && part.data instanceof Uint8Array) {
    return { kind: 'data', mimeType: part.mimeType, data: part.data };
  }
  if (typeof part.value === 'string') return { kind: 'text', value: part.value };
  return { kind: 'other', value: 'value' in part ? part.value : part };
}

const TOOL_NAME_MAX = 64;
export const IMAGE_TYPES: ReadonlySet<string> = new Set<ImageMediaType>(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
/** Copilot-internal data parts (cache breakpoints, markers, usage) that carry no prompt content. */
export const IGNORED_DATA_MIMES: ReadonlySet<string> = new Set(['cache_control', 'stateful_marker', 'usage', 'context_management', 'thinking', 'phase_data']);
const decoder = new TextDecoder();

/** Lowercases a data part's mime type and maps common aliases (VS Code itself uses image/jpg). */
export function normalizeMime(mimeType: string): string {
  const mime = mimeType.toLowerCase().split(';')[0].trim();
  return mime === 'image/jpg' || mime === 'image/pjpeg' ? 'image/jpeg' : mime;
}

/** Text that replaces an image the API cannot take, so the model knows one was attached. */
export function unsupportedImageText(mime: string): string {
  return `[An image (${mime}) was attached but omitted: only PNG, JPEG, GIF and WebP images are supported.]`;
}

/** Anthropic tool names must match ^[a-zA-Z0-9_-]{1,64}$ and tool_use ids ^[a-zA-Z0-9_-]+$. */
export function sanitizeIdentifier(value: string, max = Number.MAX_SAFE_INTEGER): string {
  const cleaned = value.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, max);
  return cleaned.length > 0 ? cleaned : '_';
}

/**
 * Pulls readable text out of structured tool output (prompt-tsx JSON trees, nested parts).
 * Never falls back to dumping JSON: structure without text yields ''.
 */
export function extractText(value: unknown): string {
  if (typeof value === 'string') return value;
  let out = '';
  const walk = (v: unknown, depth: number): void => {
    if (depth > 64 || v === null || typeof v !== 'object') return;
    if (Array.isArray(v)) {
      for (const item of v) walk(item, depth + 1);
      return;
    }
    const rec = v as Record<string, unknown>;
    const text = typeof rec.text === 'string' ? rec.text : typeof rec.value === 'string' ? rec.value : undefined;
    if (text !== undefined) {
      if (rec.lineBreakBefore === true && out.length > 0 && !out.endsWith('\n')) out += '\n';
      out += text;
      return;
    }
    for (const [key, child] of Object.entries(rec)) {
      if (key !== 'ctor' && key !== 'priority' && key !== 'props') walk(child, depth + 1);
    }
  };
  walk(value, 0);
  return out;
}

function decodeText(data: Uint8Array): string {
  return decoder.decode(data);
}

export function isTextualMime(mime: string): boolean {
  return mime.startsWith('text/') || mime === 'application/json' || mime.endsWith('+json') || mime.endsWith('+xml');
}

/** Converts a data part to a prompt block. Returns undefined for mime types with no prompt content. */
function dataToBlock(mimeType: string, data: Uint8Array): ToolResultContent | undefined {
  const mime = normalizeMime(mimeType);
  if (IGNORED_DATA_MIMES.has(mime)) return undefined;
  const base64 = (): string => Buffer.from(data).toString('base64');
  if (IMAGE_TYPES.has(mime)) {
    return { type: 'image', source: { type: 'base64', media_type: mime as ImageMediaType, data: base64() } };
  }
  if (mime.startsWith('image/')) return { type: 'text', text: unsupportedImageText(mime) };
  if (mime === 'application/pdf') {
    return { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: base64() } };
  }
  if (isTextualMime(mime)) {
    const text = decodeText(data);
    return text.trim() ? { type: 'text', text } : undefined;
  }
  return undefined;
}

function toolResultContent(content: ReadonlyArray<unknown>, isThinking: ThinkingPartTest): ToolResultContent[] {
  const blocks: ToolResultContent[] = [];
  for (const raw of content) {
    const part = classifyPart(raw, isThinking);
    if (part.kind === 'data') {
      const block = dataToBlock(part.mimeType, part.data);
      if (block) blocks.push(block);
    } else if (part.kind === 'text') {
      if (part.value.trim()) blocks.push({ type: 'text', text: part.value });
    } else if (part.kind === 'other') {
      const text = extractText(part.value);
      if (text.trim()) blocks.push({ type: 'text', text });
    }
  }
  return blocks.length > 0 ? blocks : [{ type: 'text', text: '(no output)' }];
}

export interface PreparedTools {
  tools: ToolParam[];
  /** API tool name -> name the caller registered. */
  originalNames: Map<string, string>;
  /** Name the caller registered -> API tool name. */
  apiNames: Map<string, string>;
}

function toInputSchema(schema: object | undefined): ToolParam['input_schema'] {
  const base: Record<string, unknown> = isRecord(schema) ? { ...schema } : {};
  // `$schema` is metadata some MCP servers include; the API does not need it.
  delete base.$schema;
  return { ...base, type: 'object', properties: base.properties ?? {} };
}

export function prepareTools(tools: ReadonlyArray<ToolLike>): PreparedTools {
  const originalNames = new Map<string, string>();
  const apiNames = new Map<string, string>();
  const out: ToolParam[] = [];
  for (const tool of tools) {
    if (apiNames.has(tool.name)) continue;
    let apiName = sanitizeIdentifier(tool.name, TOOL_NAME_MAX);
    for (let i = 2; originalNames.has(apiName); i++) {
      const suffix = `_${i}`;
      apiName = sanitizeIdentifier(tool.name, TOOL_NAME_MAX - suffix.length) + suffix;
    }
    originalNames.set(apiName, tool.name);
    apiNames.set(tool.name, apiName);
    out.push({
      name: apiName,
      description: tool.description || tool.name,
      input_schema: toInputSchema(tool.inputSchema),
    });
  }
  return { tools: out, originalNames, apiNames };
}

export interface PreparedRequest {
  system: string | undefined;
  messages: MessageParam[];
  tools: PreparedTools;
  /** True when the caller required a tool call and the nudge was appended. */
  toolRequired: boolean;
}

export interface PrepareOptions {
  tools?: ReadonlyArray<ToolLike>;
  toolMode?: number;
  isThinkingPart?: ThinkingPartTest;
}

type Turn = { role: 'user' | 'assistant'; content: ContentBlockParam[] };

/**
 * Builds system, messages and tools from VS Code messages.
 * - System-role messages (role 3) are joined in order into top-level `system` (text parts only).
 * - Thinking parts are always stripped: dropping all prior thinking is valid under the preserved-thinking rules,
 *   and VS Code cannot carry signatures reliably. Block order is otherwise preserved.
 * - Consecutive same-role messages are merged, tool pairing is repaired, and the history is made to start and
 *   end with a user turn.
 */
export function prepareRequest(messages: ReadonlyArray<MessageLike>, options: PrepareOptions = {}): PreparedRequest {
  const isThinking = options.isThinkingPart ?? (() => false);
  const tools = prepareTools(options.tools ?? []);
  const apiToolName = (name: string): string => tools.apiNames.get(name) ?? sanitizeIdentifier(name, TOOL_NAME_MAX);
  // One API id per caller id for the whole request, assigned in history order (stable across requests,
  // so the replayed prefix stays byte-identical). Ids that differ only in invalid characters get a
  // suffix instead of colliding, and tool_use / tool_result share the map so pairing stays exact.
  const callIds = new Map<string, string>();
  const usedCallIds = new Set<string>();
  const apiCallId = (callId: string): string => {
    const known = callIds.get(callId);
    if (known !== undefined) return known;
    const base = sanitizeIdentifier(callId);
    let id = base;
    for (let i = 2; usedCallIds.has(id); i++) id = `${base}_${i}`;
    callIds.set(callId, id);
    usedCallIds.add(id);
    return id;
  };

  const system: string[] = [];
  const turns: Turn[] = [];

  for (const message of messages) {
    if (message.role !== Role.User && message.role !== Role.Assistant) {
      for (const raw of message.content) {
        const part = classifyPart(raw, isThinking);
        if (part.kind === 'text' && part.value.trim()) system.push(part.value);
      }
      continue;
    }
    const role = message.role === Role.User ? 'user' : 'assistant';
    const content: ContentBlockParam[] = [];
    for (const raw of message.content) {
      const part = classifyPart(raw, isThinking);
      switch (part.kind) {
        case 'text':
          if (part.value.trim()) content.push({ type: 'text', text: part.value });
          break;
        case 'toolCall':
          if (role === 'assistant') {
            const input = isRecord(part.input) && !Array.isArray(part.input) ? part.input : {};
            content.push({ type: 'tool_use', id: apiCallId(part.callId), name: apiToolName(part.name), input });
          }
          break;
        case 'toolResult':
          if (role === 'user') {
            const block: ToolResultBlockParam = {
              type: 'tool_result',
              tool_use_id: apiCallId(part.callId),
              content: toolResultContent(part.content, isThinking),
            };
            if (part.isError) block.is_error = true;
            content.push(block);
          }
          break;
        case 'data':
          if (role === 'user') {
            const block = dataToBlock(part.mimeType, part.data);
            if (block) content.push(block);
          }
          break;
        case 'thinking':
        case 'other':
          break;
      }
    }
    if (content.length === 0) continue;
    const prev = turns[turns.length - 1];
    if (prev && prev.role === role) prev.content.push(...content);
    else turns.push({ role, content });
  }

  repairToolPairs(turns);
  // Without tool definitions the API may reject tool_use/tool_result blocks ("must define tools"), e.g.
  // in a summarization request that replays an agent conversation. Text keeps the information.
  if (tools.tools.length === 0) toolBlocksToText(turns);
  if (turns.length === 0 || turns[0].role !== 'user') {
    turns.unshift({ role: 'user', content: [{ type: 'text', text: turns.length === 0 ? CONTINUE_PROMPT : LEADING_USER_PROMPT }] });
  }
  // Prefill guard: append a user turn rather than dropping assistant output, so the replayed history stays
  // byte-identical (cache-friendly) and nothing the user saw is silently removed.
  if (turns[turns.length - 1].role === 'assistant') {
    turns.push({ role: 'user', content: [{ type: 'text', text: CONTINUE_PROMPT }] });
  }

  const out: MessageParam[] = turns.map((t) => ({ role: t.role, content: t.content }));
  const toolRequired = options.toolMode === ToolMode.Required && tools.tools.length > 0;
  if (toolRequired) {
    // Opus 5.5 rejects forced tool_choice; a trailing system message is the documented replacement.
    // VS Code does not carry the nudge into the next request, so mark the last user block as a cache
    // breakpoint: the reusable entry then ends before the nudge instead of on it.
    const lastUser = turns[turns.length - 1].content;
    const lastBlock = lastUser[lastUser.length - 1] as ContentBlockParam & { cache_control?: { type: 'ephemeral' } };
    lastBlock.cache_control = { type: 'ephemeral' };
    out.push({ role: 'system', content: TOOL_REQUIRED_NUDGE });
  }
  return { system: system.length > 0 ? system.join('\n\n') : undefined, messages: out, tools, toolRequired };
}

const isToolUse = (b: ContentBlockParam): b is ToolUseBlockParam => b.type === 'tool_use';
const isToolResult = (b: ContentBlockParam): b is ToolResultBlockParam => b.type === 'tool_result';

/**
 * Every assistant tool_use needs a tool_result at the start of the next user turn, and every tool_result
 * needs a tool_use in the turn right before it.
 */
function repairToolPairs(turns: Turn[]): void {
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i];
    if (turn.role === 'assistant') {
      const ids = turn.content.filter(isToolUse).map((b) => b.id);
      if (ids.length === 0) continue;
      let next = turns[i + 1];
      if (!next || next.role !== 'user') {
        next = { role: 'user', content: [] };
        turns.splice(i + 1, 0, next);
      }
      const have = new Set(next.content.filter(isToolResult).map((b) => b.tool_use_id));
      const missing: ToolResultBlockParam[] = ids
        .filter((id) => !have.has(id))
        .map((id) => ({ type: 'tool_result', tool_use_id: id, content: CANCELLED_TOOL_RESULT, is_error: true }));
      next.content.unshift(...missing);
      continue;
    }
    const prev = turns[i - 1];
    const validIds = new Set(prev && prev.role === 'assistant' ? prev.content.filter(isToolUse).map((b) => b.id) : []);
    const results: ContentBlockParam[] = [];
    const rest: ContentBlockParam[] = [];
    for (const block of turn.content) {
      if (!isToolResult(block)) rest.push(block);
      else if (validIds.has(block.tool_use_id)) results.push(block);
      else rest.push({ type: 'text', text: `Tool result (${block.tool_use_id}): ${toolResultText(block)}` });
    }
    // tool_result blocks must lead the user turn.
    turn.content = [...results, ...rest];
  }
}

/** Rewrites tool_use / tool_result blocks as text, for requests that define no tools. */
function toolBlocksToText(turns: Turn[]): void {
  for (const turn of turns) {
    turn.content = turn.content.map((block): ContentBlockParam => {
      if (isToolUse(block)) return { type: 'text', text: `(Called tool "${block.name}" with input ${JSON.stringify(block.input ?? {})})` };
      if (isToolResult(block)) return { type: 'text', text: `Tool result (${block.tool_use_id}): ${toolResultText(block)}` };
      return block;
    });
  }
}

function toolResultText(block: ToolResultBlockParam): string {
  if (typeof block.content === 'string') return block.content;
  const text = (block.content ?? [])
    .map((b) => (b.type === 'text' ? b.text : `[${b.type}]`))
    .join('\n');
  return text || '(no output)';
}
