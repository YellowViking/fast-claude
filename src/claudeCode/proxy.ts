// Local pass-through proxy for the Anthropic API that gives Fast Claude's Claude Code picker rows
// fast mode, on every OS (it started as a port of mac-proxy/proxy.mjs). Claude Code sends a row id such as
// "fast-claude-fable-5-2" unchanged and without `speed`; the proxy sends the real model with
// speed "fast". Everything else passes through untouched, and the proxy holds no credential of
// its own. No `vscode` import.
import * as http from 'node:http';
import * as https from 'node:https';
import type { AddressInfo } from 'node:net';
import type { Logger } from '../log';
import { cooldownMs, parseRetryAfterMs } from '../provider/fastState';
import { errorCode } from '../shim/fsUtil';
import { resolveFastModel } from './rows';

/** The same port as the older mac-proxy setup; when that one still runs, the next port is used. */
export const DEFAULT_PROXY_PORT = 8788;
/** Tried in this order when the settings file does not name a port yet. */
export const PROXY_PORTS: readonly number[] = Array.from({ length: 10 }, (_, i) => DEFAULT_PROXY_PORT + i);
export const PROXY_HOST = '127.0.0.1';
const HEALTH_PATH = '/fast-claude/health';
const APP_ID = 'fast-claude-proxy';
const PROBE_TIMEOUT_MS = 1_500;
/** Headers that describe one connection, not the message. */
const HOP_BY_HOP = ['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding'];

export type ProxyState =
  | { kind: 'stopped' }
  | { kind: 'listening'; url: string }
  /** Another VS Code window's Fast Claude serves the port. */
  | { kind: 'elsewhere'; url: string }
  /** Another program has the port. */
  | { kind: 'port-busy'; url: string }
  | { kind: 'error'; url: string; message: string };

export type ProxySpeed = 'fast' | 'standard (fallback)' | 'standard (cooldown)';

/** The last request for a fast row, for the status view. Never holds content or credentials. */
export interface ProxyRequestInfo {
  at: number;
  model: string;
  speed: ProxySpeed;
  status: number;
}

export interface FastProxyOptions {
  /** The API base URL, read for every request. */
  getUpstream: () => string;
  log: Logger;
  version: string;
  now?: () => number;
}

interface Exchange {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  /** Request line for the log, without the query string. */
  label: string;
  /** Set for a fast row on the Messages endpoint. */
  fastModel?: string;
  /** The same request without `speed`, for the standard-speed retry. */
  standardBody?: () => Buffer;
}

export function proxyUrl(port: number): string {
  return `http://${PROXY_HOST}:${port}`;
}

/** Whether a Fast Claude proxy (of any VS Code window) answers at `url`. */
export function isFastClaudeProxy(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get(`${url}${HEALTH_PATH}`, { timeout: PROBE_TIMEOUT_MS }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        if (text.length < 4096) text += chunk;
      });
      res.on('end', () => {
        try {
          resolve((JSON.parse(text) as { app?: unknown } | null)?.app === APP_ID);
        } catch {
          resolve(false);
        }
      });
      res.on('error', () => resolve(false));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
  });
}

export class FastProxy {
  private server: http.Server | undefined;
  private current: ProxyState = { kind: 'stopped' };
  /** start() and stop() run one after the other, so a second start never mistakes the first for another window. */
  private queue: Promise<unknown> = Promise.resolve();
  /** Fast rows go out at standard speed until then, after a fast-mode 429 or 529. */
  private standardUntil = 0;
  private last: ProxyRequestInfo | undefined;
  private disposed = false;
  private readonly now: () => number;

  constructor(private readonly o: FastProxyOptions) {
    this.now = o.now ?? Date.now;
  }

  get state(): ProxyState {
    return this.current;
  }

  get lastRequest(): ProxyRequestInfo | undefined {
    return this.last;
  }

  /**
   * Binds the port (0 picks a free one), or finds out who has it. Call again to retry; a proxy that
   * already listens there is left alone. Never rejects.
   */
  start(port: number = DEFAULT_PROXY_PORT): Promise<ProxyState> {
    return this.serialize(async () => {
      if (this.disposed) return this.current;
      if (this.current.kind === 'listening' && (port === 0 || this.current.url === proxyUrl(port))) return this.current;
      await this.close();
      return this.listen(port);
    });
  }

  stop(): Promise<void> {
    return this.serialize(async () => {
      await this.close();
      this.set({ kind: 'stopped' });
    });
  }

  /** Stops for good: a start() that is still queued does nothing. */
  dispose(): void {
    this.disposed = true;
    void this.stop();
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async close(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  private async listen(port: number): Promise<ProxyState> {
    const server = http.createServer((req, res) => this.handle(req, res));
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, PROXY_HOST, () => {
          server.off('error', reject);
          resolve();
        });
      });
    } catch (err) {
      const url = proxyUrl(port);
      if (errorCode(err) !== 'EADDRINUSE') return this.set({ kind: 'error', url, message: err instanceof Error ? err.message : String(err) });
      return this.set((await isFastClaudeProxy(url)) ? { kind: 'elsewhere', url } : { kind: 'port-busy', url });
    }
    this.server = server;
    server.on('error', (err) => this.o.log.warn(`[proxy] server error: ${err.message}`));
    return this.set({ kind: 'listening', url: proxyUrl((server.address() as AddressInfo).port) });
  }

  private set(state: ProxyState): ProxyState {
    const describe = (s: ProxyState): string => `${s.kind}${'message' in s ? ` (${s.message})` : ''}`;
    if (describe(state) !== describe(this.current) || ('url' in state && 'url' in this.current && state.url !== this.current.url)) {
      const line = `[proxy] ${state.kind === 'stopped' ? 'stopped' : `${describe(state)} at ${state.url}`}`;
      if (state.kind === 'port-busy' || state.kind === 'error') this.o.log.warn(line);
      else this.o.log.info(line);
    }
    this.current = state;
    return state;
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const path = (req.url ?? '/').split('?')[0];
    if (req.method === 'GET' && path === HEALTH_PATH) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ app: APP_ID, version: this.o.version }));
      return;
    }
    const x: Exchange = { req, res, label: `${req.method ?? 'GET'} ${path}` };
    if (req.method !== 'POST') {
      this.forward(x, undefined, undefined);
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    // The client went away before the request was complete: nothing to forward.
    req.on('error', () => undefined);
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const { body, speed } = this.prepare(x, path, raw);
      this.forward(x, body, speed);
    });
  }

  /** Rewrites the body of a request that names a fast row; any other body goes out exactly as it came. */
  private prepare(x: Exchange, path: string, raw: Buffer): { body: Buffer; speed: ProxySpeed | undefined } {
    let json: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(raw.toString('utf8'));
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { body: raw, speed: undefined };
      json = parsed as Record<string, unknown>;
    } catch {
      return { body: raw, speed: undefined };
    }
    if (typeof json.model !== 'string') return { body: raw, speed: undefined };
    const real = resolveFastModel(json.model);
    x.label += ` model=${real ?? json.model}`;
    if (real === undefined) return { body: raw, speed: undefined };
    json.model = real;
    // Token counting and other endpoints take the model but no speed.
    if (!/\/v1\/messages$/.test(path)) {
      delete json.speed;
      return { body: Buffer.from(JSON.stringify(json)), speed: undefined };
    }
    x.fastModel = real;
    const standard = (): Buffer => {
      delete json.speed;
      return Buffer.from(JSON.stringify(json));
    };
    if (this.now() < this.standardUntil) return { body: standard(), speed: 'standard (cooldown)' };
    json.speed = 'fast';
    x.standardBody = standard;
    return { body: Buffer.from(JSON.stringify(json)), speed: 'fast' };
  }

  private forward(x: Exchange, body: Buffer | undefined, speed: ProxySpeed | undefined): void {
    let target: URL;
    try {
      target = new URL(this.o.getUpstream());
    } catch {
      this.fail(x, speed, 'the API base URL is not a valid URL');
      return;
    }
    const headers: http.OutgoingHttpHeaders = { ...x.req.headers, host: target.host };
    // A buffered body is sent with its length; a streamed one keeps the client's own framing.
    for (const name of body ? HOP_BY_HOP : HOP_BY_HOP.slice(0, 3)) delete headers[name];
    if (body) headers['content-length'] = body.length;
    const send = target.protocol === 'https:' ? https.request : http.request;
    // Set when the standard-speed retry took over: a late error of this attempt must not end the response.
    let superseded = false;
    const up = send(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || undefined,
        method: x.req.method,
        path: `${target.pathname.replace(/\/+$/, '')}${x.req.url ?? '/'}`,
        headers,
      },
      (reply) => {
        const status = reply.statusCode ?? 502;
        if (speed === 'fast' && x.standardBody && (status === 429 || status === 529)) {
          // Nothing has been sent to the client yet, so the same request can go out again without `speed`.
          superseded = true;
          reply.resume();
          const wait = cooldownMs(parseRetryAfterMs(retryHeaders(reply.headers), this.now()));
          this.standardUntil = this.now() + wait;
          this.o.log.info(`[proxy] ${x.label} speed=fast -> ${status}; retrying at standard speed, and staying there for ${Math.round(wait / 1000)} s`);
          this.forward(x, x.standardBody(), 'standard (fallback)');
          return;
        }
        this.note(x, speed, status);
        const out = { ...reply.headers };
        for (const name of HOP_BY_HOP) delete out[name];
        x.res.writeHead(status, out);
        reply.pipe(x.res);
        reply.on('error', () => x.res.destroy());
      },
    );
    up.on('error', (err) => {
      if (superseded || x.res.destroyed) return;
      this.fail(x, speed, err.message);
    });
    // A cancelled client request must not keep generating (and billing) upstream.
    x.res.once('close', () => {
      if (!x.res.writableFinished) up.destroy();
    });
    if (body) up.end(body);
    else x.req.pipe(up);
  }

  private fail(x: Exchange, speed: ProxySpeed | undefined, message: string): void {
    this.note(x, speed, 502, message);
    if (x.res.headersSent) {
      x.res.destroy();
      return;
    }
    x.res.writeHead(502, { 'content-type': 'application/json' });
    x.res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: `Fast Claude proxy: ${message}` } }));
  }

  private note(x: Exchange, speed: ProxySpeed | undefined, status: number, problem?: string): void {
    const line = `[proxy] ${x.label}${speed ? ` speed=${speed}` : ''} -> ${status}${problem ? ` (${problem})` : ''}`;
    if (x.fastModel && speed) {
      this.last = { at: this.now(), model: x.fastModel, speed, status };
      this.o.log.info(line);
    } else if (problem) {
      this.o.log.warn(line);
    } else {
      this.o.log.trace(line);
    }
  }
}

function retryHeaders(headers: http.IncomingHttpHeaders): Headers {
  const out = new Headers();
  for (const name of ['retry-after-ms', 'retry-after']) {
    const value = headers[name];
    if (typeof value === 'string') out.set(name, value);
  }
  return out;
}
