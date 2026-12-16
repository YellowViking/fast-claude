// Stand-ins for VS Code's part classes and a recording part factory, for provider tests under plain Node.
import type { PartFactory } from '../../src/provider/stream';

export class TextPart {
  constructor(public value: string) {}
}
export class ThinkingPart {
  constructor(
    public value: string | string[],
    public id?: string,
    public metadata?: Record<string, unknown>,
  ) {}
}
export class ToolCallPart {
  constructor(
    public callId: string,
    public name: string,
    public input: object,
  ) {}
}
export class ToolResultPart {
  constructor(
    public callId: string,
    public content: unknown[],
    public isError?: boolean,
  ) {}
}
export class DataPart {
  constructor(
    public data: Uint8Array,
    public mimeType: string,
  ) {}
  static text(value: string, mime = 'text/plain'): DataPart {
    return new DataPart(new TextEncoder().encode(value), mime);
  }
}
export class PromptTsxPart {
  constructor(public value: unknown) {}
}

export const isThinkingPart = (p: unknown): boolean => p instanceof ThinkingPart;

export const user = (...content: unknown[]) => ({ role: 1, content });
export const assistant = (...content: unknown[]) => ({ role: 2, content });
export const system = (...content: unknown[]) => ({ role: 3, content });

export type FakePart =
  | { kind: 'text'; value: string }
  | { kind: 'thinking'; value: string; id: string; metadata?: Readonly<Record<string, unknown>> }
  | { kind: 'toolCall'; callId: string; name: string; input: object }
  | { kind: 'data'; mimeType: string; json: unknown };

export function recordingFactory(withThinking = true): PartFactory<FakePart> {
  return {
    text: (value) => ({ kind: 'text', value }),
    toolCall: (callId, name, input) => ({ kind: 'toolCall', callId, name, input }),
    data: (data, mimeType) => ({ kind: 'data', mimeType, json: JSON.parse(new TextDecoder().decode(data)) }),
    ...(withThinking
      ? { thinking: (value: string, id: string, metadata?: Readonly<Record<string, unknown>>) => ({ kind: 'thinking' as const, value, id, ...(metadata ? { metadata } : {}) }) }
      : {}),
  };
}

export function collector(): { parts: FakePart[]; report(part: FakePart): void } {
  const parts: FakePart[] = [];
  return { parts, report: (part) => parts.push(part) };
}

export const textOf = (parts: FakePart[]): string =>
  parts.map((p) => (p.kind === 'text' ? p.value : '')).join('');
