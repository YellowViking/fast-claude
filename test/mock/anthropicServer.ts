// Scripted mock of the Anthropic Messages API (streaming SSE) for provider tests.
// Records every request's method, path, headers and JSON body. Replies come from a FIFO queue;
// when the queue is empty it answers with a short text stream whose usage.speed echoes the request.
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface RecordedRequest {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
}

export interface SseEvent {
  event: string;
  data: unknown;
}

export type MockReply =
  | {
      type: 'sse';
      events: SseEvent[];
      /** Delay between events, to make cancellation observable. */
      delayMs?: number;
      /** Keep the connection open after the last event until the client goes away. */
      hang?: boolean;
    }
  | { type: 'error'; status: number; body: unknown; headers?: Record<string, string> }
  /** Destroys the connection without a response (the SDK raises APIConnectionError). */
  | { type: 'reset' };

export type MockReplySource = MockReply | ((req: RecordedRequest) => MockReply);

export type MockBlock =
  | { type: 'text'; text: string; chunks?: number }
  | { type: 'thinking'; thinking: string }
  | { type: 'tool_use'; id: string; name: string; inputJson: string }
  | { type: 'fallback'; from: string; to: string };

export interface StreamSpec {
  model?: string;
  /** 'echo' reports 'fast' when the request asked for it, else 'standard'. */
  speed?: 'fast' | 'standard' | null | 'echo';
  blocks: MockBlock[];
  stopReason?: string;
  stopDetails?: { type: 'refusal'; category: string | null; explanation: string | null } | null;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  /** message_delta usage carries only output_tokens, as the API documents (counters omitted when they don't apply). */
  omitUsageCounters?: boolean;
  /** Ends the stream cleanly after the content blocks, without message_delta and message_stop (a cut proxy). */
  endAfterContent?: boolean;
  /** usage.iterations on message_start (e.g. a fallback_message entry for a sticky-routed turn). */
  iterations?: Array<{ type: string }>;
}

function splitText(text: string, chunks: number): string[] {
  if (chunks <= 1 || text.length <= 1) return [text];
  const size = Math.ceil(text.length / chunks);
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

/** Builds a complete, valid event sequence for one message. */
export function buildStream(spec: StreamSpec, req?: RecordedRequest): SseEvent[] {
  const requested = req?.body.speed === 'fast' ? 'fast' : 'standard';
  const speed = spec.speed === undefined || spec.speed === 'echo' ? requested : spec.speed;
  const model = spec.model ?? 'claude-opus-5-5';
  const events: SseEvent[] = [
    {
      event: 'message_start',
      data: {
        type: 'message_start',
        message: {
          id: 'msg_mock_1',
          type: 'message',
          role: 'assistant',
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          stop_details: null,
          usage: {
            input_tokens: spec.inputTokens ?? 100,
            output_tokens: 1,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: spec.cacheReadTokens ?? 0,
            service_tier: 'standard',
            speed,
            ...(spec.iterations ? { iterations: spec.iterations } : {}),
          },
        },
      },
    },
  ];
  spec.blocks.forEach((block, index) => {
    const delta = (d: Record<string, unknown>): void => {
      events.push({ event: 'content_block_delta', data: { type: 'content_block_delta', index, delta: d } });
    };
    switch (block.type) {
      case 'text':
        events.push({ event: 'content_block_start', data: { type: 'content_block_start', index, content_block: { type: 'text', text: '', citations: null } } });
        for (const chunk of splitText(block.text, block.chunks ?? 2)) delta({ type: 'text_delta', text: chunk });
        break;
      case 'thinking':
        events.push({ event: 'content_block_start', data: { type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '', signature: '' } } });
        delta({ type: 'thinking_delta', thinking: block.thinking });
        delta({ type: 'signature_delta', signature: 'c2lnbmF0dXJl' });
        break;
      case 'tool_use':
        events.push({
          event: 'content_block_start',
          data: { type: 'content_block_start', index, content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} } },
        });
        for (const chunk of splitText(block.inputJson, 3)) delta({ type: 'input_json_delta', partial_json: chunk });
        break;
      case 'fallback':
        events.push({
          event: 'content_block_start',
          data: {
            type: 'content_block_start',
            index,
            content_block: { type: 'fallback', from: { model: block.from }, to: { model: block.to }, trigger: { type: 'refusal' } },
          },
        });
        break;
    }
    events.push({ event: 'content_block_stop', data: { type: 'content_block_stop', index } });
  });
  if (spec.endAfterContent) return events;
  const stopReason = spec.stopReason ?? (spec.blocks.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn');
  const outputTokens = spec.outputTokens ?? 42;
  events.push({
    event: 'message_delta',
    data: {
      type: 'message_delta',
      delta: { stop_reason: stopReason, stop_sequence: null, stop_details: spec.stopDetails ?? null, container: null },
      usage: spec.omitUsageCounters
        ? { output_tokens: outputTokens }
        : { output_tokens: outputTokens, input_tokens: null, cache_creation_input_tokens: null, cache_read_input_tokens: null, server_tool_use: null },
    },
  });
  events.push({ event: 'message_stop', data: { type: 'message_stop' } });
  return events;
}

export function sse(spec: StreamSpec, extra: Omit<Extract<MockReply, { type: 'sse' }>, 'type' | 'events'> = {}): MockReplySource {
  return (req) => ({ type: 'sse', events: buildStream(spec, req), ...extra });
}

/** An HTTP error in the API's error envelope. `errorCode` lands in error.details.error_code. */
export function apiError(
  status: number,
  type: string,
  message: string,
  options: { headers?: Record<string, string>; errorCode?: string } = {},
): MockReply {
  const error: Record<string, unknown> = { type, message };
  if (options.errorCode) error.details = { error_code: options.errorCode };
  return { type: 'error', status, body: { type: 'error', error, request_id: 'req_mock' }, headers: options.headers };
}

/** An `error` SSE event after some events, as the API sends for failures inside a stream. */
export function midStreamError(before: StreamSpec, errorType: string, message: string): MockReplySource {
  return (req) => {
    const events = buildStream(before, req).filter((e) => e.event !== 'message_delta' && e.event !== 'message_stop');
    events.push({ event: 'error', data: { type: 'error', error: { type: errorType, message } } });
    return { type: 'sse', events };
  };
}

export interface MockAnthropicServer {
  readonly url: string;
  readonly requests: RecordedRequest[];
  enqueue(...replies: MockReplySource[]): void;
  /** Resolves when the client closes a connection the server is still writing to. */
  waitForClientAbort(): Promise<void>;
  close(): Promise<void>;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function startMockAnthropic(): Promise<MockAnthropicServer> {
  const requests: RecordedRequest[] = [];
  const queue: MockReplySource[] = [];
  const abortWaiters: Array<() => void> = [];
  const sockets = new Set<import('node:net').Socket>();

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      void (async () => {
        let body: Record<string, unknown> = {};
        try {
          const text = Buffer.concat(chunks).toString('utf8');
          body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
        } catch {
          body = {};
        }
        const recorded: RecordedRequest = { method: req.method ?? '', path: req.url ?? '', headers: req.headers, body };
        requests.push(recorded);
        const source = queue.shift() ?? sse({ blocks: [{ type: 'text', text: 'Hello from mock' }] });
        const reply = typeof source === 'function' ? source(recorded) : source;
        if (reply.type === 'reset') {
          req.socket.destroy();
          return;
        }
        if (reply.type === 'error') {
          res.writeHead(reply.status, { 'content-type': 'application/json', 'request-id': 'req_mock', ...reply.headers });
          res.end(JSON.stringify(reply.body));
          return;
        }
        let clientGone = false;
        res.on('close', () => {
          if (!res.writableFinished) {
            clientGone = true;
            for (const w of abortWaiters.splice(0)) w();
          }
        });
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'request-id': 'req_mock' });
        for (const ev of reply.events) {
          if (clientGone) return;
          res.write(`event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`);
          if (reply.delayMs) await sleep(reply.delayMs);
        }
        if (reply.hang) return; // left open until the client disconnects or the server closes
        res.end();
      })();
    });
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    enqueue: (...replies) => queue.push(...replies),
    waitForClientAbort: () => new Promise<void>((resolve) => abortWaiters.push(resolve)),
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
