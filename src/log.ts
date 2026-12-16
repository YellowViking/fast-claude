// Shared logger. Modules take a `Logger` so they can run in unit tests without VS Code.
// Never log secrets (API keys, auth tokens): callers must redact before logging.

export interface Logger {
  trace(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string, err?: unknown): void;
}

export function describeError(err: unknown): string {
  if (err instanceof Error) return err.stack ?? `${err.name}: ${err.message}`;
  return String(err);
}

/** Logger for tests and for code that runs outside the extension host. */
export function createConsoleLogger(prefix = 'fast-opus', verbose = !!process.env.FAST_OPUS_VERBOSE): Logger {
  return {
    trace: (m) => { if (verbose) console.debug(`[${prefix}] ${m}`); },
    info: (m) => { if (verbose) console.info(`[${prefix}] ${m}`); },
    warn: (m) => console.warn(`[${prefix}] ${m}`),
    error: (m, e) => console.error(`[${prefix}] ${m}${e === undefined ? '' : `\n${describeError(e)}`}`),
  };
}

/** Collects log lines in memory (for assertions in tests). */
export function createMemoryLogger(): Logger & { lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    trace: (m) => lines.push(`trace ${m}`),
    info: (m) => lines.push(`info ${m}`),
    warn: (m) => lines.push(`warn ${m}`),
    error: (m, e) => lines.push(`error ${m}${e === undefined ? '' : ` ${describeError(e)}`}`),
  };
}
