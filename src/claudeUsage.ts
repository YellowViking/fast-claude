// Fast-mode token usage from Claude Code's session logs (<config dir>/projects/**/*.jsonl). VS Code's
// Claude agent, the Claude Code extension and the CLI all write them. Only usage numbers are read, and
// the logs are never changed. No `vscode` import.
import { createReadStream, promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { addCostEntry, type CostEntry, type CostSource, type CostTracker, type LogCursor, type LogScanState } from './costTracker';
import { priceUsage } from './provider/pricing';

/** $CLAUDE_CONFIG_DIR/projects when that is set, else ~/.claude/projects. */
export function defaultClaudeProjectsDir(): string {
  const configDir = process.env.CLAUDE_CONFIG_DIR?.trim();
  return path.join(configDir ? configDir : path.join(os.homedir(), '.claude'), 'projects');
}

export interface LoggedUsage {
  source: CostSource;
  at: number;
  entry: CostEntry;
}

export interface LogScanResult {
  logs: LogScanState;
  usage: LoggedUsage[];
}

/** projects/<project>/<session>/subagents/<agent>.jsonl is the deepest known layout. */
const MAX_DEPTH = 3;
const RECENT_IDS = 8;
/** Long enough that no further content block of an already counted message can still arrive. */
const FORGET_IDLE_MS = 60 * 60_000;
const FAST_MARKER = Buffer.from('"speed":"fast"');
const NEWLINE = 0x0a;

const count = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0);
const record = (value: unknown): Record<string, unknown> => (typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {});

async function listLogs(dir: string, depth = 0, out: string[] = []): Promise<string[]> {
  // A missing or unreadable directory just has no logs.
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (depth < MAX_DEPTH) await listLogs(p, depth + 1, out);
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      out.push(p);
    }
  }
  return out;
}

/** The usage of one logged assistant message, if it was served in fast mode. */
function fastUsage(line: Buffer): { id: string; usage: LoggedUsage } | undefined {
  // Cheap pre-check: most lines are prompts, tool results and request dumps, some of them megabytes long.
  if (!line.includes(FAST_MARKER)) return undefined;
  let row: Record<string, unknown>;
  try {
    row = record(JSON.parse(line.toString('utf8')));
  } catch {
    return undefined;
  }
  const message = record(row.message);
  const usage = record(message.usage);
  const at = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : NaN;
  if (row.type !== 'assistant' || typeof message.id !== 'string' || typeof message.model !== 'string' || usage.speed !== 'fast' || Number.isNaN(at)) {
    return undefined;
  }
  const entry = priceUsage({
    model: message.model,
    speed: 'fast',
    inputTokens: count(usage.input_tokens),
    cacheReadTokens: count(usage.cache_read_input_tokens),
    cacheCreationTokens: count(usage.cache_creation_input_tokens),
    cacheCreation1hTokens: count(record(usage.cache_creation).ephemeral_1h_input_tokens),
    outputTokens: count(usage.output_tokens),
  });
  // The Agent SDK (VS Code's Claude agent) logs entrypoints like "sdk-ts"; the extension and the CLI do not.
  const source: CostSource = typeof row.entrypoint === 'string' && row.entrypoint.startsWith('sdk-') ? 'claudeAgent' : 'claudeCode';
  return { id: message.id, usage: { source, at, entry } };
}

/** Calls `onLine` for each complete line from byte `start` on, and returns the offset after the last one. */
async function readLines(file: string, start: number, onLine: (line: Buffer) => void): Promise<number> {
  let offset = start;
  let pending: Buffer[] = [];
  for await (const chunk of createReadStream(file, { start, highWaterMark: 1 << 20 }) as AsyncIterable<Buffer>) {
    let from = 0;
    for (let nl = chunk.indexOf(NEWLINE, from); nl !== -1; nl = chunk.indexOf(NEWLINE, from)) {
      const tail = chunk.subarray(from, nl);
      const line = pending.length > 0 ? Buffer.concat([...pending, tail]) : tail;
      pending = [];
      offset += line.length + 1;
      onLine(line);
      from = nl + 1;
    }
    if (from < chunk.length) pending.push(chunk.subarray(from));
  }
  return offset;
}

/** Reads what was appended to the logs since `prev`. Pure apart from reading files: the caller stores the result. */
export async function scanClaudeLogs(projectsDir: string, prev: LogScanState, now: number): Promise<LogScanResult> {
  const files: Record<string, LogCursor> = {};
  const usage: LoggedUsage[] = [];
  /** Ids counted in this scan, in any file. */
  const counted = new Set<string>();
  for (const file of await listLogs(projectsDir)) {
    const stat = await fsp.stat(file).catch(() => undefined);
    if (!stat) continue;
    const known = prev.files[file];
    // A file shorter than its position was rewritten, so the position means nothing.
    const cursor = known && known.offset <= stat.size ? known : undefined;
    const idleSinceScan = stat.mtimeMs < prev.scannedAt;
    // Not written since the last scan: everything in it is counted already or predates the counting.
    if (!cursor && idleSinceScan) continue;
    if (cursor?.offset === stat.size) {
      // A log idle for long is forgotten, which keeps the stored state small; if it grows again it is read like a new one.
      if (!idleSinceScan || now - stat.mtimeMs <= FORGET_IDLE_MS) files[file] = cursor;
      continue;
    }
    // A log without a position may hold older history (a resumed or rewritten session), so only
    // lines since the last scan count.
    const minAt = cursor ? 0 : prev.scannedAt;
    const seen = new Set(cursor?.recent);
    const found: Array<{ id: string; usage: LoggedUsage }> = [];
    try {
      const offset = await readLines(file, cursor?.offset ?? 0, (line) => {
        const fast = fastUsage(line);
        if (!fast || fast.usage.at < minAt || seen.has(fast.id)) return;
        seen.add(fast.id);
        found.push(fast);
      });
      files[file] = seen.size > 0 ? { offset, recent: [...seen].slice(-RECENT_IDS) } : { offset };
      for (const f of found) {
        if (counted.has(f.id)) continue;
        counted.add(f.id);
        usage.push(f.usage);
      }
    } catch {
      // Unreadable right now: keep the old position and try again at the next scan.
      if (cursor) files[file] = cursor;
    }
  }
  return { logs: { scannedAt: now, files }, usage };
}

/** Adds the fast-mode requests logged since the last scan (by any window) and returns how many there were. */
export async function countClaudeUsage(tracker: CostTracker, projectsDir: string, now: number = Date.now()): Promise<number> {
  let counted = 0;
  await tracker.update(async (state) => {
    const { logs, usage } = await scanClaudeLogs(projectsDir, state.logs, now);
    // Nothing moved: keep the stored state (and its scan time), so idle scans do not rewrite the file.
    if (usage.length === 0 && JSON.stringify(logs.files) === JSON.stringify(state.logs.files)) return false;
    state.logs = logs;
    for (const u of usage) addCostEntry(state, u.source, u.entry, u.at);
    counted = usage.length;
    return true;
  }, now);
  return counted;
}
