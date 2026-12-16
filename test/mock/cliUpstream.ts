// Minimal Anthropic-compatible upstream for running the real Claude Code CLI in tests.
// Answers /v1/messages with a tiny valid response (SSE when stream:true), count_tokens, and
// /v1/models, and records every request. Never forwards anything anywhere.
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface RecordedRequest {
  method: string;
  path: string;
  /** Header names are lowercase; credential values are redacted. */
  headers: Record<string, string>;
  body: unknown;
}

export interface CliUpstream {
  url: string;
  requests: RecordedRequest[];
  /** POST /v1/messages bodies (parsed). */
  messageBodies(): Record<string, unknown>[];
  clear(): void;
  close(): Promise<void>;
}

const SECRET_HEADERS = new Set(['authorization', 'x-api-key', 'proxy-authorization', 'cookie']);

export async function startCliUpstream(replyText = 'Hello from the mock upstream.'): Promise<CliUpstream> {
  const requests: RecordedRequest[] = [];
  let counter = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: unknown = raw;
      try {
        body = raw ? JSON.parse(raw) : undefined;
      } catch {
        // keep raw text
      }
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined) continue;
        headers[k] = SECRET_HEADERS.has(k) ? '<redacted>' : Array.isArray(v) ? v.join(', ') : v;
      }
      const urlPath = (req.url ?? '/').split('?')[0];
      requests.push({ method: req.method ?? 'GET', path: urlPath, headers, body });
      const json = (status: number, payload: unknown): void => {
        res.writeHead(status, { 'content-type': 'application/json', 'request-id': `req_mock_${++counter}` });
        res.end(JSON.stringify(payload));
      };

      if (req.method === 'POST' && urlPath === '/v1/messages/count_tokens') return json(200, { input_tokens: 42 });
      if (req.method === 'GET' && urlPath.startsWith('/v1/models')) {
        return json(200, { data: [], has_more: false, first_id: null, last_id: null });
      }
      if (req.method === 'POST' && urlPath === '/v1/messages') {
        const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
        const model = typeof b.model === 'string' ? b.model : 'claude-opus-5-5';
        const speed = b.speed === 'fast' ? 'fast' : 'standard';
        const id = `msg_mock_${++counter}`;
        const usage = { input_tokens: 12, output_tokens: 6, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, speed };
        if (b.stream !== true) {
          return json(200, {
            id, type: 'message', role: 'assistant', model,
            content: [{ type: 'text', text: replyText }],
            stop_reason: 'end_turn', stop_sequence: null, usage,
          });
        }
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'request-id': `req_mock_${counter}` });
        const send = (event: string, data: unknown): void => {
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        };
        send('message_start', {
          type: 'message_start',
          message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 1 } },
        });
        send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
        send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: replyText } });
        send('content_block_stop', { type: 'content_block_stop', index: 0 });
        send('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 6 } });
        send('message_stop', { type: 'message_stop' });
        res.end();
        return;
      }
      json(404, { type: 'error', error: { type: 'not_found_error', message: `No mock route for ${req.method} ${urlPath}` } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    messageBodies: () =>
      requests
        .filter((r) => r.method === 'POST' && r.path === '/v1/messages' && r.body && typeof r.body === 'object')
        .map((r) => r.body as Record<string, unknown>),
    clear: () => {
      requests.length = 0;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
