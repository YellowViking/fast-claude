// Logger backed by the "Fast Claude" LogOutputChannel. Every line goes through redactSecrets.
import type * as vscode from 'vscode';
import { describeError, type Logger } from './log';
import { redactSecrets } from './redact';

export function createOutputLogger(channel: vscode.LogOutputChannel): Logger {
  return {
    trace: (m) => channel.trace(redactSecrets(m)),
    info: (m) => channel.info(redactSecrets(m)),
    warn: (m) => channel.warn(redactSecrets(m)),
    error: (m, err) => channel.error(redactSecrets(err === undefined ? m : `${m}\n${describeError(err)}`)),
  };
}
