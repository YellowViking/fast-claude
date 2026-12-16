// Legacy-setup detection against fixture settings files. Never reads the real ~/.claude/settings.json.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  defaultClaudeSettingsPath,
  detectClaudeSettingsFindings,
  detectExtensionFindings,
  detectLegacy,
  findingsSignature,
  parseJsonc,
  readClaudeSettingsText,
  renderLegacyReport,
  stripJsonc,
} from '../../src/legacy';

// out/test/unit -> repository root
const FIXTURES = path.resolve(__dirname, '..', '..', '..', 'test', 'fixtures', 'legacy');
const fixture = (name: string): string => fs.readFileSync(path.join(FIXTURES, name), 'utf8');
const SETTINGS_PATH = 'C:/Users/someone/.claude/settings.json';
const SECRET_MARKERS = ['FIXTURE-SECRET', 'FIXTURE-URL-SECRET', 'FIXTURE-QUERY-SECRET', 'proxyuser', 'sk-ant-'];

function assertNoSecrets(text: string): void {
  for (const marker of SECRET_MARKERS) assert.ok(!text.includes(marker), `output must not contain "${marker}"`);
}

describe('JSONC parsing', () => {
  it('strips line and block comments and trailing commas outside strings', () => {
    const parsed = parseJsonc(fixture('hacks.jsonc')) as Record<string, unknown>;
    assert.equal(parsed.fastMode, true);
    assert.equal(parsed.url, 'https://example.com/not-a-comment//really');
    const env = parsed.env as Record<string, string>;
    assert.equal(env.CLAUDE_CODE_EXTRA_BODY, '{"speed":"fast"}');
    const rows = (parsed.modelPicker as { options: unknown[] }).options;
    assert.equal(rows.length, 3);
  });

  it('keeps commas, slashes and escaped quotes inside strings', () => {
    const text = '{"a": "x, }", "b": "/* not */ // nope", "c": "q\\"uote,", "d": [1, 2,],}';
    assert.deepEqual(JSON.parse(stripJsonc(text)), { a: 'x, }', b: '/* not */ // nope', c: 'q"uote,', d: [1, 2] });
  });

  it('accepts a UTF-8 BOM', () => {
    const parsed = parseJsonc(fixture('clean.json')) as Record<string, unknown>;
    assert.equal(parsed.model, 'opus');
  });

  it('throws on invalid JSON', () => {
    assert.throws(() => parseJsonc(fixture('broken.json')));
  });
});

describe('Claude settings findings', () => {
  it('finds every hack in the JSONC fixture', () => {
    const findings = detectClaudeSettingsFindings(SETTINGS_PATH, fixture('hacks.jsonc'));
    assert.deepEqual(findings.map((f) => f.id).sort(), [
      'claude-settings:extra-body-speed',
      'claude-settings:fast-model-picker',
      'claude-settings:loopback-base-url',
      'claude-settings:model-remap',
      'claude-settings:skip-fast-mode-checks',
    ]);
    const skip = findings.find((f) => f.id === 'claude-settings:skip-fast-mode-checks');
    assert.equal(skip?.severity, 'info');
    assert.ok(skip?.detail.includes('CLAUDE_CODE_SKIP_FAST_MODE_ORG_CHECK'));
    assert.ok(!skip?.detail.includes('"1"'), 'key names only');
    const remap = findings.find((f) => f.id === 'claude-settings:model-remap');
    assert.ok(remap?.detail.includes('ANTHROPIC_DEFAULT_SONNET_MODEL'));
    assert.ok(remap?.detail.includes('ANTHROPIC_DEFAULT_HAIKU_MODEL'));
    assert.ok(remap?.detail.includes('ANTHROPIC_SMALL_FAST_MODEL'));
    // Opus mapped to Opus is normal, not a cost problem.
    assert.ok(!remap?.detail.includes('ANTHROPIC_DEFAULT_OPUS_MODEL'));
    const loopback = findings.find((f) => f.id === 'claude-settings:loopback-base-url');
    assert.ok(loopback?.detail.includes('http://127.0.0.1:8788'));
    const picker = findings.find((f) => f.id === 'claude-settings:fast-model-picker');
    assert.ok(picker?.detail.startsWith('2 row(s)'));
  });

  it('never copies secret values (API key, URL credentials, query tokens) into findings or the report', () => {
    const findings = detectClaudeSettingsFindings(SETTINGS_PATH, fixture('hacks.jsonc'));
    assertNoSecrets(JSON.stringify(findings));
    assertNoSecrets(renderLegacyReport(findings, SETTINGS_PATH));
  });

  it('handles an object-valued extra body, localhost, array modelPicker, and withholds key-like model values', () => {
    const findings = detectClaudeSettingsFindings(SETTINGS_PATH, fixture('object-extra-body.json'));
    assert.deepEqual(findings.map((f) => f.id).sort(), [
      'claude-settings:extra-body-speed',
      'claude-settings:fast-model-picker',
      'claude-settings:loopback-base-url',
      'claude-settings:model-remap',
    ]);
    const remap = findings.find((f) => f.id === 'claude-settings:model-remap');
    assert.ok(remap?.detail.includes('(a custom value)'));
    assertNoSecrets(JSON.stringify(findings));
  });

  it('reports nothing for a clean file (remote base URL, normal picker rows)', () => {
    assert.deepEqual(detectClaudeSettingsFindings(SETTINGS_PATH, fixture('clean.json')), []);
  });

  it('reports nothing when the file does not exist', () => {
    assert.deepEqual(detectClaudeSettingsFindings(SETTINGS_PATH, undefined), []);
  });

  it('reports an unparsable file without echoing its content', () => {
    const findings = detectClaudeSettingsFindings(SETTINGS_PATH, fixture('broken.json'));
    assert.deepEqual(findings.map((f) => f.id), ['claude-settings:unparsable']);
    assertNoSecrets(JSON.stringify(findings));
  });

  it('ignores non-object roots and non-string env values', () => {
    assert.deepEqual(detectClaudeSettingsFindings(SETTINGS_PATH, '[1, 2]'), []);
    assert.deepEqual(detectClaudeSettingsFindings(SETTINGS_PATH, '{"env": {"ANTHROPIC_BASE_URL": 8788, "CLAUDE_CODE_EXTRA_BODY": 1}}'), []);
  });

  it('accepts an extra body that is not valid JSON but still sets speed', () => {
    const findings = detectClaudeSettingsFindings(SETTINGS_PATH, '{"env": {"CLAUDE_CODE_EXTRA_BODY": "{\\"speed\\": \\"fast\\""}}');
    assert.deepEqual(findings.map((f) => f.id), ['claude-settings:extra-body-speed']);
  });
});

describe('extension findings', () => {
  it('detects both prototypes case-insensitively and ignores others', () => {
    const findings = detectExtensionFindings(['Local.Opus-Fast-LM', 'local.claude-fast-mode', 'github.copilot-chat', 'local.fast-opus']);
    assert.deepEqual(findings.map((f) => f.id), ['ext:opus-fast-lm', 'ext:claude-fast-mode']);
    assert.deepEqual(detectExtensionFindings(['github.copilot-chat']), []);
  });
});

describe('report and signature', () => {
  it('combines sources, renders cleanup steps, and has an order-independent signature', () => {
    const findings = detectLegacy({
      installedExtensionIds: ['local.opus-fast-lm'],
      claudeSettingsPath: SETTINGS_PATH,
      claudeSettingsText: fixture('hacks.jsonc'),
    });
    assert.equal(findings.length, 6);
    const report = renderLegacyReport(findings, SETTINGS_PATH);
    assert.match(report, /never changes these for you/);
    assert.match(report, /What to do:/);
    assert.equal(findingsSignature(findings), findingsSignature([...findings].reverse()));
    assert.notEqual(findingsSignature(findings), findingsSignature(findings.slice(1)));
  });

  it('renders a clean report', () => {
    assert.match(renderLegacyReport([], SETTINGS_PATH), /Nothing found/);
  });
});

describe('file reading', () => {
  it('returns undefined for a missing file and the text for an existing one', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fast-opus-legacy-'));
    try {
      assert.equal(await readClaudeSettingsText(path.join(dir, 'missing.json')), undefined);
      const file = path.join(dir, 'settings.json');
      fs.writeFileSync(file, '{"a":1}');
      assert.equal(await readClaudeSettingsText(file), '{"a":1}');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('builds the default path under the given home directory, or under CLAUDE_CONFIG_DIR', () => {
    assert.equal(defaultClaudeSettingsPath('/home/u', {}), path.join('/home/u', '.claude', 'settings.json'));
    assert.equal(defaultClaudeSettingsPath('/home/u', { CLAUDE_CONFIG_DIR: 'D:\\cc' }), path.join('D:\\cc', 'settings.json'));
    assert.equal(defaultClaudeSettingsPath('/home/u', { CLAUDE_CONFIG_DIR: '  ' }), path.join('/home/u', '.claude', 'settings.json'));
  });
});
