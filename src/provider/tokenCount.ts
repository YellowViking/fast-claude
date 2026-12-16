// Local token estimate for provideTokenCount. Copilot calls it for every prompt part, so it never hits the API.
// It only needs to be close enough for Copilot's budget decisions; an overestimate makes Copilot drop
// context that would have fit, so parts that never reach the API count as nothing.
import {
  IGNORED_DATA_MIMES,
  IMAGE_TYPES,
  classifyPart,
  extractText,
  isTextualMime,
  normalizeMime,
  unsupportedImageText,
  type MessageLike,
  type ThinkingPartTest,
} from './convert';

export const CHARS_PER_TOKEN = 3.5;
export const IMAGE_TOKENS = 1600;
/** A PDF page is sent as extracted text plus a page image; the docs put the text alone at ~1.5k-3k tokens. */
export const PDF_PAGE_TOKENS = 3000;
/** Pages assumed per byte when page objects are hidden in compressed object streams. */
const PDF_BYTES_PER_PAGE_GUESS = 50_000;
/** The API's page limit for PDFs. */
const PDF_MAX_PAGES = 600;
const MESSAGE_OVERHEAD_TOKENS = 4;

export function estimateTextTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/** Counts `/Type /Page` objects (not `/Pages`); falls back to a size guess for compressed object streams. */
export function estimatePdfPages(data: Uint8Array): number {
  const text = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('latin1');
  const pages = text.match(/\/Type\s*\/Page(?![a-zA-Z])/g)?.length ?? 0;
  const guess = pages > 0 ? pages : Math.ceil(data.byteLength / PDF_BYTES_PER_PAGE_GUESS);
  return Math.min(PDF_MAX_PAGES, Math.max(1, guess));
}

interface PartCost {
  chars: number;
  /** Tokens that do not scale with characters (images, PDF pages). */
  fixedTokens: number;
}

function dataCost(mimeType: string, data: Uint8Array): PartCost {
  const mime = normalizeMime(mimeType);
  if (IGNORED_DATA_MIMES.has(mime)) return { chars: 0, fixedTokens: 0 };
  if (IMAGE_TYPES.has(mime)) return { chars: 0, fixedTokens: IMAGE_TOKENS };
  // Unsupported images are replaced by a one-line note (see convert.ts).
  if (mime.startsWith('image/')) return { chars: unsupportedImageText(mime).length, fixedTokens: 0 };
  if (mime === 'application/pdf') return { chars: 0, fixedTokens: estimatePdfPages(data) * PDF_PAGE_TOKENS };
  if (isTextualMime(mime)) return { chars: data.byteLength, fixedTokens: 0 };
  // Other binary data is dropped by the converter and never sent.
  return { chars: 0, fixedTokens: 0 };
}

function partCost(part: unknown, isThinking: ThinkingPartTest | undefined): PartCost {
  const p = classifyPart(part, isThinking);
  switch (p.kind) {
    case 'text':
      return { chars: p.value.length, fixedTokens: 0 };
    case 'toolCall':
      return { chars: p.name.length + (JSON.stringify(p.input) ?? '').length, fixedTokens: 0 };
    case 'toolResult': {
      let chars = 0;
      let fixedTokens = 0;
      for (const c of p.content) {
        const r = partCost(c, isThinking);
        chars += r.chars;
        fixedTokens += r.fixedTokens;
      }
      return { chars, fixedTokens };
    }
    case 'data':
      return dataCost(p.mimeType, p.data);
    case 'other':
      return { chars: extractText(p.value).length, fixedTokens: 0 };
    case 'thinking':
      return { chars: 0, fixedTokens: 0 };
  }
}

export function estimateTokens(input: string | MessageLike, isThinking?: ThinkingPartTest): number {
  if (typeof input === 'string') return estimateTextTokens(input);
  let chars = 0;
  let fixedTokens = 0;
  for (const part of input.content) {
    const r = partCost(part, isThinking);
    chars += r.chars;
    fixedTokens += r.fixedTokens;
  }
  return MESSAGE_OVERHEAD_TOKENS + Math.ceil(chars / CHARS_PER_TOKEN) + fixedTokens;
}
