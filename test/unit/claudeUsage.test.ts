// Fast-mode usage from Claude Code session logs, and the shared cost file. Everything runs in a temp dir.
import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { countClaudeUsage, scanClaudeLogs } from '../../src/claudeUsage';
import { createFileCostStore } from '../../src/costStoreFile';
import { CostTracker } from '../../src/costTracker';

let tmp: string;
before(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'fast-opus-usage-'));
});
after(async () => {
  await fsp.rm(tmp, { recursive: true, force: true });
});

const line = (row: unknown): string => `${JSON.stringify(row)}\n`;

function reply(id: string, at: number, over: { usage?: Record<string, unknown>; model?: string; entrypoint?: string } = {}): string {
  return line({
    type: 'assistant',
    timestamp: new Date(at).toISOString(),
    entrypoint: over.entrypoint ?? 'claude-vscode',
    message: {
      id,
      model: over.model ?? 'claude-opus-5-5',
      content: [{ type: 'text', text: 'never read' }],
      usage: { input_tokens: 2, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 10, speed: 'fast', ...over.usage },
    },
  });
}

async function project(name: string): Promise<string> {
  const dir = path.join(tmp, name, 'projects');
  await fsp.mkdir(path.join(dir, 'proj'), { recursive: true });
  return dir;
}

describe('Claude Code session logs', () => {
  it('counts each fast reply once, by source, and only reads what was appended', async () => {
    const dir = await project('append');
    const log = path.join(dir, 'proj', 's1.jsonl');
    await fsp.writeFile(
      log,
      line({ type: 'user', message: { content: 'hi' } }) +
        reply('m1', 1_000) +
        reply('m1', 1_000) +
        reply('m2', 2_000, { usage: { speed: 'standard' } }) +
        line({ type: 'api-request', params: { speed: 'fast' } }) +
        '{"speed":"fast" not json\n' +
        reply('m3', 3_000, {
          entrypoint: 'sdk-ts',
          model: 'claude-fable-5-2',
          usage: { input_tokens: 0, cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 1_000_000, cache_creation: { ephemeral_1h_input_tokens: 1_000_000 }, output_tokens: 0 },
        }),
    );
    await fsp.mkdir(path.join(dir, 'proj', 's1', 'subagents'), { recursive: true });
    await fsp.writeFile(path.join(dir, 'proj', 's1', 'subagents', 'agent-a.jsonl'), reply('sub1', 4_000));
    await fsp.writeFile(path.join(dir, 'proj', 'notes.txt'), reply('ignored', 5_000));

    const first = await scanClaudeLogs(dir, { scannedAt: 0, files: {} }, 10_000);
    assert.deepEqual(first.usage.map((u) => [u.source, u.at]).sort(), [['claudeAgent', 3_000], ['claudeCode', 1_000], ['claudeCode', 4_000]]);
    const m1 = first.usage.find((u) => u.at === 1_000)?.entry;
    assert.deepEqual({ ...m1, costUsd: m1?.costUsd?.toFixed(6) }, { costUsd: '0.000416', inputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 10 });
    const m3 = first.usage.find((u) => u.source === 'claudeAgent')?.entry;
    assert.equal(m3?.costUsd?.toFixed(2), (16 * 0.025 + 16 * 2).toFixed(2), 'Fable fast prices with a 1-hour cache write');
    assert.equal(m3?.inputTokens, 2_000_000);
    assert.equal(first.logs.scannedAt, 10_000);
    assert.equal(first.logs.files[log].offset, (await fsp.stat(log)).size);

    const idle = await scanClaudeLogs(dir, first.logs, 20_000);
    assert.equal(idle.usage.length, 0);
    assert.deepEqual(idle.logs.files, first.logs.files);

    // Another block of m3, a new reply, and a line that is still being written.
    const half = reply('m5', 6_000);
    await fsp.appendFile(log, reply('m3', 3_000, { entrypoint: 'sdk-ts' }) + reply('m4', 5_000) + half.slice(0, 40));
    const second = await scanClaudeLogs(dir, idle.logs, 30_000);
    assert.deepEqual(second.usage.map((u) => u.at), [5_000]);
    assert.equal(second.logs.files[log].offset, (await fsp.stat(log)).size - 40, 'the unfinished line is left for the next scan');
    await fsp.appendFile(log, half.slice(40));
    const third = await scanClaudeLogs(dir, second.logs, 40_000);
    assert.deepEqual(third.usage.map((u) => u.at), [6_000]);
  });

  it('skips logs not written since the last scan and, in a log it has no position for, lines older than that scan', async () => {
    const dir = await project('first-seen');
    const lastScan = Date.now() - 60_000;
    const old = path.join(dir, 'proj', 'old.jsonl');
    await fsp.writeFile(old, reply('before', lastScan - 20_000));
    await fsp.utimes(old, new Date(lastScan - 10_000), new Date(lastScan - 10_000));
    const resumed = path.join(dir, 'proj', 'resumed.jsonl');
    await fsp.writeFile(resumed, reply('copied', lastScan - 5_000) + reply('new', lastScan + 5_000));
    await fsp.writeFile(path.join(dir, 'proj', 'fork.jsonl'), reply('new', lastScan + 5_000));

    const scan = await scanClaudeLogs(dir, { scannedAt: lastScan, files: {} }, lastScan + 10_000);
    assert.deepEqual(scan.usage.map((u) => u.at), [lastScan + 5_000], 'a reply present in two logs counts once');
    assert.deepEqual(Object.keys(scan.logs.files).map((f) => path.basename(f)).sort(), ['fork.jsonl', 'resumed.jsonl'], 'an idle log needs no position');

    // A counted log that stays idle for long is forgotten; until then its position is kept.
    const mtime = (await fsp.stat(resumed)).mtimeMs;
    const soon = await scanClaudeLogs(dir, { ...scan.logs, scannedAt: mtime + 1_000 }, mtime + 2_000);
    assert.ok(soon.logs.files[resumed]);
    const later = await scanClaudeLogs(dir, { ...scan.logs, scannedAt: mtime + 1_000 }, mtime + 2 * 60 * 60_000);
    assert.deepEqual(later, { logs: { scannedAt: mtime + 2 * 60 * 60_000, files: {} }, usage: [] });

    // A rewritten (shorter) log is treated like one seen for the first time.
    await fsp.writeFile(resumed, reply('again', lastScan + 20_000));
    const rewritten = await scanClaudeLogs(dir, scan.logs, lastScan + 30_000);
    assert.deepEqual(rewritten.usage.map((u) => u.at), [lastScan + 20_000]);

    assert.deepEqual(await scanClaudeLogs(path.join(tmp, 'missing'), { scannedAt: 0, files: {} }, 7), { logs: { scannedAt: 7, files: {} }, usage: [] });
  });

  it('adds logged usage to the shared cost file once, however many windows look', async () => {
    const dir = await project('shared');
    const log = path.join(dir, 'proj', 's1.jsonl');
    const file = path.join(tmp, 'shared', 'home', 'cost.json');
    await fsp.writeFile(log, reply('history', Date.now() - 1_000));

    const a = new CostTracker(createFileCostStore(file));
    assert.equal(await countClaudeUsage(a, dir), 0, 'usage logged before counting started is not counted');
    const started = await fsp.readFile(file, 'utf8');
    assert.equal(await countClaudeUsage(a, dir), 0);
    assert.equal(await fsp.readFile(file, 'utf8'), started, 'a scan that finds nothing leaves the file alone');

    await fsp.appendFile(log, reply('m1', Date.now()) + reply('m2', Date.now(), { entrypoint: 'sdk-ts' }));
    const b = new CostTracker(createFileCostStore(file));
    assert.equal(await countClaudeUsage(b, dir), 2);
    assert.equal(await countClaudeUsage(a, dir), 0, 'the other window already counted them');
    for (const tracker of [a, b]) {
      assert.deepEqual(tracker.summary().sources.map((s) => [s.source, s.today.requests]), [['claudeAgent', 1], ['claudeCode', 1]]);
    }
    assert.equal(a.summary().session.requests, 2);

    await fsp.writeFile(file, '{ not json');
    const errors: unknown[] = [];
    const c = new CostTracker(createFileCostStore(file), undefined, (err) => errors.push(err));
    await c.record('copilot', { costUsd: 1 });
    assert.deepEqual(errors, []);
    assert.equal(c.summary().total.usd, 1, 'a damaged file starts over');
  });
});
