// The model picker rows Fast Claude adds to Claude Code, and how the proxy maps a row id to the
// real model. No `vscode` import.
import { API_MODEL, FABLE_API_MODEL } from '../provider/types';

/** One entry of `modelPicker.options` in Claude Code's settings file. */
export interface FastRow {
  /** The id Claude Code sends as `model`. The proxy turns it into `behavesAs` plus speed "fast". */
  model: string;
  label: string;
  description: string;
  /** The real model: Claude Code takes the capabilities (effort, output limit) from it. */
  behavesAs: string;
}

/**
 * The ids start with "fast-" on purpose. VS Code's Claude agent reads the same settings file, and its
 * agent host rewrites "claude-x-y-z-fast" back to "claude-x-y-z" but passes ids that do not start with
 * "claude-" through unchanged. Claude Code 2.1.352 gives the "fast-1m-" ids a 1M context window and
 * the "fast-claude-" ids its regular 400K one.
 */
export const FAST_ROWS: readonly FastRow[] = [
  { model: 'fast-claude-opus-5-5', label: 'Claude Opus 5.5 (Fast)', description: 'Fast mode · $8/$40 per MTok', behavesAs: API_MODEL },
  { model: 'fast-claude-fable-5-2', label: 'Claude Fable 5.2 (Fast)', description: 'Fast mode · $16/$80 per MTok', behavesAs: FABLE_API_MODEL },
  { model: 'fast-1m-opus-5-5', label: 'Claude Opus 5.5 (Fast, 1M)', description: 'Fast mode · 1M context · $8/$40 per MTok', behavesAs: API_MODEL },
  { model: 'fast-1m-fable-5-2', label: 'Claude Fable 5.2 (Fast, 1M)', description: 'Fast mode · 1M context · $16/$80 per MTok', behavesAs: FABLE_API_MODEL },
];

const FAST_SUFFIX = /-fast(?=\[|$)/;

/**
 * The real model id when `model` names a fast row, else undefined: "fast-claude-opus-5-5" and
 * "fast-1m-opus-5-5" both give "claude-opus-5-5". "claude-opus-5-5-fast" is accepted too, as the Mac
 * proxy does (a Copilot custom endpoint can name its model that way).
 */
export function resolveFastModel(model: string): string | undefined {
  const long = /^fast-1m-(?:claude-)?(.+)$/.exec(model);
  if (long) return `claude-${long[1]}`;
  if (model.startsWith('fast-claude-')) return model.slice('fast-'.length);
  return FAST_SUFFIX.test(model) ? model.replace(FAST_SUFFIX, '') : undefined;
}
