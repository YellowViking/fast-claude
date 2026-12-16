// Control channel between the test runner process (which owns the mock Anthropic server) and the
// mocha suite running inside the isolated VS Code extension host. Plain HTTP on 127.0.0.1 with a
// random token, so the suite can script replies and read what the mock received.
import * as crypto from 'node:crypto';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { apiError, sse, type MockAnthropicServer, type StreamSpec } from '../mock/anthropicServer';

export const ENV_MOCK_URL = 'FAST_OPUS_TEST_MOCK_URL';
export const ENV_CONTROL_URL = 'FAST_OPUS_TEST_CONTROL_URL';
export const ENV_CONTROL_TOKEN = 'FAST_OPUS_TEST_CONTROL_TOKEN';
export const DUMMY_API_KEY = 'sk-ant-test-dummy';
const TOKEN_HEADER = 'x-fast-opus-test-token';

export type ControlReply =
  | { type: 'sse'; spec: StreamSpec; delayMs?: number }
  | { type: 'error'; status: number; errorType: string; message: string; headers?: Record<string, string>; errorCode?: string };

/** What the suite sees of a recorded request. Credentials are reduced to a classification. */
export interface ControlRequest {
  method: string;
  path: string;
  body: Record<string, unknown>;
  /** x-api-key or Authorization: Bearer (SDK 1.18 sends API keys as Bearer). */
  credential: 'dummy' | 'other' | 'none';
  anthropicBeta: string | undefined;
}

export interface ControlServer {
  readonly url: string;
  readonly token: string;
  close(): Promise<void>;
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function toMockReply(reply: ControlReply) {
  return reply.type === 'sse'
    ? sse(reply.spec, reply.delayMs !== undefined ? { delayMs: reply.delayMs } : {})
    : apiError(reply.status, reply.errorType, reply.message, { headers: reply.headers, errorCode: reply.errorCode });
}

export async function startControlServer(mock: MockAnthropicServer): Promise<ControlServer> {
  const token = crypto.randomBytes(16).toString('hex');
  const server = http.createServer((req, res) => {
    void (async () => {
      const send = (status: number, payload: unknown): void => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (req.headers[TOKEN_HEADER] !== token) return send(403, { error: 'bad token' });
      try {
        if (req.method === 'POST' && req.url === '/enqueue') {
          const replies = JSON.parse(await readBody(req)) as ControlReply[];
          mock.enqueue(...replies.map(toMockReply));
          return send(200, { queued: replies.length });
        }
        if (req.method === 'GET' && req.url === '/requests') {
          const out: ControlRequest[] = mock.requests.map((r) => {
            const xApiKey = r.headers['x-api-key'];
            const bearer = /^Bearer (.+)$/.exec(r.headers.authorization ?? '')?.[1];
            const key = typeof xApiKey === 'string' ? xApiKey : bearer;
            const beta = r.headers['anthropic-beta'];
            return {
              method: r.method,
              path: r.path,
              body: r.body,
              credential: key === undefined ? 'none' : key === DUMMY_API_KEY ? 'dummy' : 'other',
              anthropicBeta: Array.isArray(beta) ? beta.join(',') : beta,
            };
          });
          return send(200, out);
        }
        if (req.method === 'POST' && req.url === '/reset') {
          mock.requests.length = 0;
          return send(200, {});
        }
        send(404, { error: 'unknown route' });
      } catch (err) {
        send(500, { error: err instanceof Error ? err.message : String(err) });
      }
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    token,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** Client used by the suite. */
export class ControlClient {
  constructor(
    private readonly url: string,
    private readonly token: string,
  ) {}

  static fromEnv(env: NodeJS.ProcessEnv = process.env): ControlClient {
    const url = env[ENV_CONTROL_URL];
    const token = env[ENV_CONTROL_TOKEN];
    if (!url || !token) throw new Error(`${ENV_CONTROL_URL}/${ENV_CONTROL_TOKEN} are not set; run the suite through out/test/vscode/run.js.`);
    return new ControlClient(url, token);
  }

  private async call<T>(method: 'GET' | 'POST', route: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.url}${route}`, {
      method,
      headers: { [TOKEN_HEADER]: this.token, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!res.ok) throw new Error(`control ${route} failed: ${res.status} ${await res.text()}`);
    return (await res.json()) as T;
  }

  enqueue(...replies: ControlReply[]): Promise<unknown> {
    return this.call('POST', '/enqueue', replies);
  }

  requests(): Promise<ControlRequest[]> {
    return this.call('GET', '/requests');
  }

  reset(): Promise<unknown> {
    return this.call('POST', '/reset');
  }
}
