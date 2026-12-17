// Local pass-through proxy for the Anthropic API that adds fast mode.
//
// Point a client at it with ANTHROPIC_BASE_URL=http://127.0.0.1:8788.
// - A request whose model ends in "-fast" (e.g. "claude-opus-5-5-fast") is sent as the
//   real model ("claude-opus-5-5") with "speed": "fast" (Opus 5.5: $8/$40 per MTok).
// - If the fast request is rate-limited (429), it is retried once at standard speed.
// - Everything else (other models, count_tokens, other endpoints) passes through untouched,
//   except that a "-fast" suffix is stripped from the model name on non-message endpoints.
// Logs one line per request (no bodies, no keys) to ~/Library/Logs/claude-fast-proxy.log.
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';

const PORT = Number(process.env.FAST_PROXY_PORT || 8788);
const UPSTREAM = 'api.anthropic.com';
const LOG = `${os.homedir()}/Library/Logs/claude-fast-proxy.log`;
// "claude-opus-5-5-fast" / "claude-opus-5-5-fast[1m]" (Claude Code extension, Copilot custom endpoint)
// or "fast-claude-opus-5-5" (picker row: VS Code's Claude agent host rewrites "claude-x-y-z-fast" to
// "claude-x-y-z" because it only keeps known modifiers, but passes IDs not starting "claude-" through).
const SUFFIX = /-fast(?=\[|$)|^fast-(?=claude-)/;

const log = (msg) => fs.appendFile(LOG, `${new Date().toISOString()} ${msg}\n`, () => {});

function forward(req, res, body, meta, allowRetry) {
  const headers = { ...req.headers, host: UPSTREAM };
  delete headers.connection;
  if (body) headers['content-length'] = Buffer.byteLength(body);
  const up = https.request({ host: UPSTREAM, port: 443, method: req.method, path: req.url, headers }, (ur) => {
    if (ur.statusCode === 429 && allowRetry) {
      ur.resume();
      const json = JSON.parse(body);
      delete json.speed;
      log(`${meta} -> 429 on fast, retrying at standard`);
      return forward(req, res, JSON.stringify(json), meta.replace('speed=fast', 'speed=standard(fallback)'), false);
    }
    log(`${meta} -> ${ur.statusCode}`);
    res.writeHead(ur.statusCode, ur.headers);
    ur.pipe(res);
  });
  up.on('error', (e) => {
    log(`${meta} -> upstream error ${e.message}`);
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: `fast proxy: ${e.message}` } }));
  });
  if (body) up.end(body); else req.pipe(up);
}

const server = http.createServer((req, res) => {
  if (req.method !== 'POST') return forward(req, res, null, `${req.method} ${req.url}`, false);
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    let body = Buffer.concat(chunks).toString();
    let meta = `POST ${req.url.split('?')[0]}`;
    let retry = false;
    try {
      const json = JSON.parse(body);
      if (typeof json.model === 'string' && SUFFIX.test(json.model)) {
        json.model = json.model.replace(SUFFIX, '');
        if (/^\/v1\/messages(\?|$)/.test(req.url)) {
          json.speed = 'fast';
          retry = true;
        }
        body = JSON.stringify(json);
      }
      meta += ` model=${json.model} speed=${json.speed || 'standard'}`;
    } catch { /* not JSON: pass through as-is */ }
    forward(req, res, body, meta, retry);
  });
});
server.listen(PORT, '127.0.0.1', () => log(`listening on 127.0.0.1:${PORT}`));
