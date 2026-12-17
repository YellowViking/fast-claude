// Running totals of the estimated cost of fast-model usage, per source and per local day. The state is
// shared by every VS Code window through a store; each window keeps a copy for synchronous reads.
// No `vscode` import.

export const COST_SOURCES = ['copilot', 'claudeAgent', 'claudeCode', 'test'] as const;
export type CostSource = (typeof COST_SOURCES)[number];

export interface CostBucket {
  usd: number;
  requests: number;
  /** Requests whose model has no known price; they add tokens but no cost. */
  unpriced: number;
  /** All prompt tokens: uncached, cache writes and cache reads. */
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
}

export type SourceBuckets = Partial<Record<CostSource, CostBucket>>;

/** Read position in one Claude Code session log. */
export interface LogCursor {
  /** Bytes already counted. */
  offset: number;
  /** Ids of the last messages counted: a message is logged once per content block. */
  recent?: string[];
}

export interface LogScanState {
  /** Start of the last scan. A log first seen after it only counts lines written since. */
  scannedAt: number;
  files: Record<string, LogCursor>;
}

export interface CostState {
  version: 2;
  /** When counting started or was last reset. */
  since: number;
  total: SourceBuckets;
  /** Keyed by local date (YYYY-MM-DD). */
  days: Record<string, SourceBuckets>;
  logs: LogScanState;
}

export interface CostStore {
  /**
   * Runs `change` on the stored value, exclusively across processes, stores its state when `write`
   * is set, and returns that state.
   */
  update(change: (raw: unknown) => Promise<{ state: CostState; write: boolean }>): Promise<CostState>;
}

export interface CostEntry {
  /** Absent when the answering model's price is unknown. */
  costUsd?: number;
  inputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  outputTokens?: number;
}

export interface SourceCost {
  source: CostSource;
  today: CostBucket;
  month: CostBucket;
  total: CostBucket;
}

export interface CostSummary {
  /** Since this VS Code window started, from every source. */
  session: CostBucket;
  today: CostBucket;
  month: CostBucket;
  total: CostBucket;
  since: number;
  /** Sources with at least one counted request. */
  sources: SourceCost[];
}

/** Enough to always cover the current month. */
const KEEP_DAYS = 62;

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

function bucket(value?: unknown): CostBucket {
  const v = record(value);
  return {
    usd: count(v.usd),
    requests: count(v.requests),
    unpriced: count(v.unpriced),
    inputTokens: count(v.inputTokens),
    cacheReadTokens: count(v.cacheReadTokens),
    cacheWriteTokens: count(v.cacheWriteTokens),
    outputTokens: count(v.outputTokens),
  };
}

function merge(into: CostBucket, from: CostBucket): void {
  for (const key of Object.keys(from) as Array<keyof CostBucket>) into[key] += from[key];
}

export function dayKey(ms: number): string {
  const d = new Date(ms);
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

function sourceBuckets(value: unknown): SourceBuckets {
  const v = record(value);
  const out: SourceBuckets = {};
  for (const source of COST_SOURCES) {
    if (v[source] !== undefined) out[source] = bucket(v[source]);
  }
  return out;
}

/** Validates a stored value. Anything else (missing, damaged, another version) starts empty at `now`. */
export function parseCostState(raw: unknown, now: number): CostState {
  const v = record(raw);
  if (v.version !== 2) return { version: 2, since: now, total: {}, days: {}, logs: { scannedAt: now, files: {} } };
  const time = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : now);
  const days: Record<string, SourceBuckets> = {};
  for (const [day, b] of Object.entries(record(v.days))) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(day)) days[day] = sourceBuckets(b);
  }
  const logs = record(v.logs);
  const files: Record<string, LogCursor> = {};
  for (const [file, c] of Object.entries(record(logs.files))) {
    const { offset, recent } = record(c);
    if (typeof offset !== 'number' || !Number.isFinite(offset) || offset < 0) continue;
    const ids = Array.isArray(recent) ? recent.filter((id): id is string => typeof id === 'string') : [];
    files[file] = ids.length > 0 ? { offset, recent: ids } : { offset };
  }
  return { version: 2, since: time(v.since), total: sourceBuckets(v.total), days, logs: { scannedAt: time(logs.scannedAt), files } };
}

/** Counts one request in the total and in the local day of `at`. */
export function addCostEntry(state: CostState, source: CostSource, entry: CostEntry, at: number): void {
  const added: CostBucket = {
    usd: count(entry.costUsd),
    requests: 1,
    unpriced: entry.costUsd === undefined ? 1 : 0,
    inputTokens: count(entry.inputTokens),
    cacheReadTokens: count(entry.cacheReadTokens),
    cacheWriteTokens: count(entry.cacheWriteTokens),
    outputTokens: count(entry.outputTokens),
  };
  const day = (state.days[dayKey(at)] ??= {});
  for (const buckets of [state.total, day]) merge((buckets[source] ??= bucket()), added);
}

function sum(buckets: Iterable<CostBucket | undefined>): CostBucket {
  const out = bucket();
  for (const b of buckets) {
    if (b) merge(out, b);
  }
  return out;
}

export class CostTracker {
  /** This window's copy of the shared state, as of its last update. */
  private state: CostState;
  /** The total when this window first saw the shared state; "this session" is what any window added since. */
  private baseline: CostBucket | undefined;
  private baselineSince: number | undefined;
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly store: CostStore,
    private readonly onChange: () => void = () => undefined,
    private readonly onError: (err: unknown) => void = () => undefined,
    now: number = Date.now(),
  ) {
    this.state = parseCostState(undefined, now);
  }

  /** Counts one request. Never rejects. */
  record(source: CostSource, entry: CostEntry, now: number = Date.now()): Promise<void> {
    return this.update((state) => addCostEntry(state, source, entry, now), now);
  }

  reset(now: number = Date.now()): Promise<void> {
    return this.update((state) => void Object.assign(state, parseCostState(undefined, now)), now);
  }

  /**
   * Applies `change` to the shared state, exclusively across VS Code windows. When `change` returns
   * false the stored state is left as it is. Never rejects: failures go to `onError`.
   */
  update(change: (state: CostState) => boolean | void | Promise<boolean | void>, now: number = Date.now()): Promise<void> {
    const run = async (): Promise<void> => {
      try {
        this.state = await this.store.update(async (raw) => {
          const state = parseCostState(raw, now);
          this.observe(state);
          const changed = (await change(state)) !== false;
          for (const old of Object.keys(state.days).sort().slice(0, -KEEP_DAYS)) delete state.days[old];
          // A new state is always stored: its start time and log positions must not move at the next read.
          return { state, write: changed || record(raw).version !== 2 };
        });
      } catch (err) {
        this.onError(err);
        return;
      }
      this.onChange();
    };
    this.queue = this.queue.then(run);
    return this.queue;
  }

  /** Synchronous, from this window's copy; any update (also one that changes nothing) brings it up to date. */
  summary(now: number = Date.now()): CostSummary {
    const key = dayKey(now);
    const sources: SourceCost[] = [];
    for (const source of COST_SOURCES) {
      const total = bucket(this.state.total[source]);
      if (total.requests === 0) continue;
      const month = sum(Object.entries(this.state.days).map(([day, b]) => (day.startsWith(key.slice(0, 8)) ? b[source] : undefined)));
      sources.push({ source, today: bucket(this.state.days[key]?.[source]), month, total });
    }
    const total = sum(sources.map((s) => s.total));
    const session = bucket();
    if (this.baseline) {
      for (const k of Object.keys(session) as Array<keyof CostBucket>) session[k] = Math.max(0, total[k] - this.baseline[k]);
    }
    return { session, today: sum(sources.map((s) => s.today)), month: sum(sources.map((s) => s.month)), total, since: this.state.since, sources };
  }

  private observe(state: CostState): void {
    if (this.baseline && state.since === this.baselineSince) return;
    // First sight: what was counted before this window. A changed `since`: the totals were reset.
    this.baseline = this.baseline ? bucket() : sum(Object.values(state.total));
    this.baselineSince = state.since;
  }
}
