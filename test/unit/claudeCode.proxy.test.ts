// The local proxy behind the Claude Code fast rows, against a scripted upstream on 127.0.0.1.
import assert from 'node:assert/strict';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, it } from 'node:test';
import { FastProxy, isFastClaudeProxy } from '../../src/claudeCode/proxy';
import { FAST_ROWS, resolveFastModel } from '../../src/claudeCode/rows';
import { createMemoryLogger } from '../../src/log';

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  raw: string;
  json(): Record<string, unknown>;
}
type Responder = (req: http.IncomingMessage, res: http.ServerResponse, seen: Seen) => void;

const KEY = 'sk-ant-api03-proxytestkey';
const PROMPT = 'the-secret-prompt-text';
const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function startUpstream(respond?: Responder): Promise<{ url: string; port: number; seen: Seen[]; next: Responder[]; closed: Promise<void> }> {
  const seen: Seen[] = [];
  const next: Responder[] = [];
  let markClosed = (): void => undefined;
  const closed = new Promise<void>((resolve) => (markClosed = resolve));
  const fallback: Responder =
    respond ??
    ((_req, res, s) => {
      let model: unknown;
      try {
        model = s.json().model;
      } catch {
        // not a JSON body
      }
      res.writeHead(200, { 'content-type': 'application/json', 'request-id': 'req_1' });
      res.end(JSON.stringify({ ok: true, model }));
    });
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('close', () => {
      if (!res.writableEnded) markClosed();
    });
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const s: Seen = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, raw, json: () => JSON.parse(raw) as Record<string, unknown> };
      seen.push(s);
      (next.shift() ?? fallback)(req, res, s);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, port, seen, next, closed };
}

async function startProxy(upstream: string, now?: () => number): Promise<{ proxy: FastProxy; url: string; log: ReturnType<typeof createMemoryLogger> }> {
  const log = createMemoryLogger();
  const proxy = new FastProxy({ getUpstream: () => upstream, log, version: 'test', ...(now ? { now } : {}) });
  cleanup.push(() => proxy.stop());
  const state = await proxy.start(0);
  assert.equal(state.kind, 'listening');
  return { proxy, url: (state as { url: string }).url, log };
}

const post = (url: string, body: string | object, headers: Record<string, string> = {}): Promise<Response> =>
  fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': KEY, authorization: `Bearer ${KEY}`, 'anthropic-version': '2023-06-01', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

const message = (model: string): object => ({ model, max_tokens: 64, stream: false, messages: [{ role: 'user', content: PROMPT }] });

describe('fast rows of Claude Code', () => {
  it('every row id resolves to the model it behaves as, and none is an id VS Code would rewrite', () => {
    for (const row of FAST_ROWS) {
      assert.equal(resolveFastModel(row.model), row.behavesAs, row.model);
      assert.match(row.model, /^fast-/);
      assert.doesNotMatch(row.model, /\[/, 'a [1m] suffix would make Claude Code add the context-1m beta');
    }
    assert.equal(new Set(FAST_ROWS.map((r) => r.model)).size, 4);
    assert.equal(resolveFastModel('claude-opus-5-5-fast'), 'claude-opus-5-5');
    assert.equal(resolveFastModel('claude-opus-5-5-fast[1m]'), 'claude-opus-5-5[1m]');
    for (const plain of ['claude-opus-5-5', 'claude-fable-5-2', 'claude-haiku-5-5', 'breakfast-model', 'claude-faster-1']) {
      assert.equal(resolveFastModel(plain), undefined, plain);
    }
  });
});

describe('Claude Code proxy', () => {
  it('sends a fast row as the real model with speed "fast" and changes nothing else', async () => {
    const up = await startUpstream();
    const { proxy, url, log } = await startProxy(up.url);
    for (const row of FAST_ROWS) {
      const res = await post(`${url}/v1/messages?beta=true`, message(row.model), { 'anthropic-beta': 'claude-code-20250219' });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('request-id'), 'req_1', 'response headers pass through');
      assert.deepEqual(await res.json(), { ok: true, model: row.behavesAs });
      const sent = up.seen.at(-1)!;
      assert.deepEqual(sent.json(), { ...message(row.behavesAs), speed: 'fast' });
      assert.equal(sent.url, '/v1/messages?beta=true');
      assert.equal(sent.headers['x-api-key'], KEY);
      assert.equal(sent.headers.authorization, `Bearer ${KEY}`);
      assert.equal(sent.headers['anthropic-beta'], 'claude-code-20250219', 'no beta is added or removed');
      assert.equal(sent.headers.host, `127.0.0.1:${up.port}`);
      assert.equal(sent.headers['content-length'], String(Buffer.byteLength(sent.raw)));
    }
    assert.deepEqual(
      [proxy.lastRequest?.model, proxy.lastRequest?.speed, proxy.lastRequest?.status],
      ['claude-fable-5-2', 'fast', 200],
    );
    const logged = log.lines.join('\n');
    assert.match(logged, /POST \/v1\/messages model=claude-opus-5-5 speed=fast -> 200/);
    assert.ok(!logged.includes(KEY) && !logged.includes(PROMPT) && !logged.includes('beta=true'), 'no key, content or query string in the log');
  });

  it('passes any other model through byte for byte', async () => {
    const up = await startUpstream();
    const { proxy, url } = await startProxy(up.url);
    const odd = `{ "model":"claude-opus-5-5",\n  "speed" : "fast", "messages":[ {"role":"user","content":"h\u00e9llo"} ] }`;
    for (const raw of [odd, 'not json at all', '[1,2]', '{"model":7}', '']) {
      await post(`${url}/v1/messages`, raw);
      assert.equal(up.seen.at(-1)!.raw, raw);
    }
    assert.equal(proxy.lastRequest, undefined, 'only fast rows are counted');
  });

  it('rewrites the model for token counting but adds no speed there', async () => {
    const up = await startUpstream();
    const { url } = await startProxy(up.url);
    await post(`${url}/v1/messages/count_tokens?beta=true`, { model: 'fast-1m-fable-5-2', speed: 'fast', messages: [] });
    assert.deepEqual(up.seen[0].json(), { model: 'claude-fable-5-2', messages: [] });
  });

  it('streams GET requests and keeps a base path of the upstream', async () => {
    const up = await startUpstream();
    const { url } = await startProxy(`${up.url}/gateway/`);
    const res = await fetch(`${url}/v1/models?limit=5`, { headers: { 'x-api-key': KEY } });
    assert.equal(res.status, 200);
    await res.arrayBuffer();
    assert.deepEqual([up.seen[0].method, up.seen[0].url, up.seen[0].headers['x-api-key']], ['GET', '/gateway/v1/models?limit=5', KEY]);
  });

  for (const status of [429, 529]) {
    it(`retries a fast ${status} once at standard speed and stays there for the cooldown`, async () => {
      let clock = 1_000_000;
      const up = await startUpstream();
      const { proxy, url, log } = await startProxy(up.url, () => clock);
      up.next.push((_req, res) => {
        res.writeHead(status, { 'content-type': 'application/json', 'retry-after': '120' });
        res.end(JSON.stringify({ type: 'error', error: { type: status === 429 ? 'rate_limit_error' : 'overloaded_error', message: 'slow down' } }));
      });
      const first = await post(`${url}/v1/messages`, message('fast-claude-opus-5-5'));
      assert.equal(first.status, 200, 'the client never sees the fast-mode failure');
      assert.deepEqual(up.seen.map((s) => s.json().speed), ['fast', undefined]);
      assert.deepEqual(up.seen[1].json(), message('claude-opus-5-5'));
      assert.equal(proxy.lastRequest?.speed, 'standard (fallback)');

      clock += 119_000;
      await (await post(`${url}/v1/messages`, message('fast-1m-fable-5-2'))).arrayBuffer();
      assert.equal(up.seen.length, 3, 'no fast attempt during the cooldown');
      assert.deepEqual(up.seen[2].json(), message('claude-fable-5-2'));
      assert.equal(proxy.lastRequest?.speed, 'standard (cooldown)');

      clock += 2_000;
      await (await post(`${url}/v1/messages`, message('fast-claude-opus-5-5'))).arrayBuffer();
      assert.equal(up.seen[3].json().speed, 'fast', 'fast again after the cooldown');
      assert.match(log.lines.join('\n'), new RegExp(`speed=fast -> ${status}; retrying at standard speed, and staying there for 120 s`));
    });
  }

  it('does not retry when the standard-speed retry fails too, or when another model is rate-limited', async () => {
    const up = await startUpstream();
    const { url } = await startProxy(up.url);
    const limited: Responder = (_req, res) => {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '7' });
      res.end('{"type":"error"}');
    };
    up.next.push(limited, limited);
    const res = await post(`${url}/v1/messages`, message('fast-claude-opus-5-5'));
    assert.deepEqual([res.status, res.headers.get('retry-after'), await res.text()], [429, '7', '{"type":"error"}']);
    assert.equal(up.seen.length, 2);

    up.next.push(limited);
    assert.equal((await post(`${url}/v1/messages`, message('claude-opus-5-5'))).status, 429);
    assert.equal(up.seen.length, 3);
  });

  it('delivers a streamed response as it arrives', async () => {
    let finish = (): void => undefined;
    const up = await startUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: message_start\ndata: {}\n\n');
      finish = () => res.end('event: message_stop\ndata: {}\n\n');
    });
    const { url } = await startProxy(up.url);
    const res = await post(`${url}/v1/messages`, { ...message('fast-claude-opus-5-5'), stream: true });
    assert.equal(res.headers.get('content-type'), 'text/event-stream');
    const reader = res.body!.getReader();
    const first = await reader.read();
    assert.match(Buffer.from(first.value!).toString(), /message_start/, 'the first event arrives while the upstream is still open');
    finish();
    let rest = '';
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) rest += Buffer.from(chunk.value).toString();
    assert.match(rest, /message_stop/);
  });

  it('cancels the upstream request when the client goes away', async () => {
    const up = await startUpstream(() => undefined); // never answers
    const { url } = await startProxy(up.url);
    const abort = new AbortController();
    const pending = fetch(`${url}/v1/messages`, { method: 'POST', body: JSON.stringify(message('fast-claude-opus-5-5')), signal: abort.signal }).catch((err: Error) => err.name);
    while (up.seen.length === 0) await new Promise((r) => setTimeout(r, 10));
    abort.abort();
    assert.equal(await pending, 'AbortError');
    await up.closed; // the test times out here if the upstream request is left running
  });

  it('answers 502 in the API error shape when the upstream cannot be reached', async () => {
    const dead = await startUpstream();
    const { url, log } = await startProxy(dead.url);
    await cleanup.splice(0, 1)[0](); // close the upstream
    const res = await post(`${url}/v1/messages`, message('fast-claude-opus-5-5'));
    assert.equal(res.status, 502);
    const body = (await res.json()) as { type: string; error: { type: string; message: string } };
    assert.deepEqual([body.type, body.error.type], ['error', 'api_error']);
    assert.match(body.error.message, /^Fast Claude proxy: /);
    assert.ok(log.lines.some((l) => l.startsWith('info [proxy] POST /v1/messages') && l.includes('-> 502')));
  });

  it('tells its own proxy from another program on the port, and takes the port over when it is free', async () => {
    const up = await startUpstream();
    const first = await startProxy(up.url);
    const port = Number(new URL(first.url).port);
    assert.equal(await isFastClaudeProxy(first.url), true);
    assert.equal(await isFastClaudeProxy(up.url), false);

    const second = new FastProxy({ getUpstream: () => up.url, log: createMemoryLogger(), version: 'test' });
    cleanup.push(() => second.stop());
    // Two calls at once must not make the second one mistake the first for another window.
    const [a, b] = await Promise.all([second.start(port), second.start(port)]);
    assert.deepEqual([a, b], [{ kind: 'elsewhere', url: first.url }, { kind: 'elsewhere', url: first.url }]);
    assert.deepEqual(await second.start(up.port), { kind: 'port-busy', url: up.url });

    await first.proxy.stop();
    assert.deepEqual(first.proxy.state, { kind: 'stopped' });
    assert.deepEqual(await second.start(port), { kind: 'listening', url: first.url });
    assert.equal((await post(`${first.url}/v1/messages`, message('fast-claude-opus-5-5'))).status, 200);

    second.dispose();
    await second.stop();
    assert.deepEqual(await second.start(port), { kind: 'stopped' }, 'a disposed proxy does not start again');
  });
});
