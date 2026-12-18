// Ties the settings file entries and the local proxy together: the proxy runs whenever Claude Code's
// settings file points at it. No `vscode` import.
import type { Logger } from '../log';
import { PROXY_HOST, PROXY_PORTS, type FastProxy, type ProxyRequestInfo, type ProxyState } from './proxy';
import { ClaudeCodeSettingsError, type ClaudeCodeSettings, type ClaudeCodeSettingsStatus } from './settings';

export interface ClaudeCodeStatus {
  settings: ClaudeCodeSettingsStatus;
  proxy: ProxyState;
  lastRequest?: ProxyRequestInfo;
}

export interface ClaudeCodeFastModelsOptions {
  settings: ClaudeCodeSettings;
  proxy: FastProxy;
  log: Logger;
  /** Ports to try, in order, when the settings file does not name one yet. */
  ports?: readonly number[];
}

/** The port of a proxy address Fast Claude wrote, or undefined when it is not one. */
function portOf(url: string): number | undefined {
  try {
    const parsed = new URL(url);
    const port = Number(parsed.port);
    return parsed.protocol === 'http:' && parsed.hostname === PROXY_HOST && Number.isInteger(port) && port > 0 ? port : undefined;
  } catch {
    return undefined;
  }
}

export class ClaudeCodeFastModels {
  private readonly ports: readonly number[];

  constructor(private readonly o: ClaudeCodeFastModelsOptions) {
    this.ports = o.ports ?? PROXY_PORTS;
  }

  async status(): Promise<ClaudeCodeStatus> {
    const last = this.o.proxy.lastRequest;
    return { settings: await this.o.settings.status(), proxy: this.o.proxy.state, ...(last ? { lastRequest: last } : {}) };
  }

  /**
   * Starts the proxy and writes the entries. Also the repair: run again, it restarts a proxy that is
   * down and moves to another port when another program took the recorded one.
   */
  async enable(signIn: boolean): Promise<ClaudeCodeStatus> {
    const before = await this.o.settings.status();
    if (before.state === 'blocked' || before.state === 'unreadable' || before.state === 'unsupported') {
      throw new ClaudeCodeSettingsError(before.state, before.problem ?? `${before.file} cannot be changed.`);
    }
    const recorded = before.proxyUrl === undefined ? undefined : portOf(before.proxyUrl);
    const candidates = [...new Set([...(recorded === undefined ? [] : [recorded]), ...this.ports])];
    let url: string | undefined;
    for (const port of candidates) {
      const started = await this.o.proxy.start(port);
      // 'elsewhere': another VS Code window already serves that port, which is just as good.
      if (started.kind === 'listening' || started.kind === 'elsewhere') {
        url = started.url;
        break;
      }
    }
    if (url === undefined) {
      throw new Error(`Fast Claude could not start its local proxy: ${candidates.length === 1 ? 'the port is' : `all ${candidates.length} ports from ${candidates[0]} are`} in use on ${PROXY_HOST}.`);
    }
    try {
      await this.o.settings.apply({ proxyUrl: url, signIn });
    } catch (err) {
      if (before.state === 'off') await this.o.proxy.stop();
      throw err;
    }
    this.o.log.info(`Claude Code fast models: settings point at ${url} (sign-in entry ${signIn ? 'on' : 'off'}).`);
    return this.status();
  }

  /** Adds or removes the sign-in entry of a file that already has Fast Claude's entries; otherwise does nothing. */
  async setSignIn(signIn: boolean): Promise<void> {
    const current = await this.o.settings.status();
    if (current.state !== 'on' || current.proxyUrl === undefined || (current.signIn === 'helper') === signIn) return;
    await this.o.settings.apply({ proxyUrl: current.proxyUrl, signIn });
  }

  /**
   * Takes the entries out of the settings file. Returns false when there were none. The proxy keeps
   * running until this window closes: Claude Code sessions that are already open still send to it.
   */
  async disable(): Promise<boolean> {
    const removed = await this.o.settings.remove();
    if (removed) this.o.log.info('Claude Code fast models: entries removed from the settings file.');
    return removed;
  }

  /**
   * Starts the proxy when the settings file points at it and nothing serves the port: after VS Code
   * starts, and when the window that served it has closed. Returns the proxy state when the settings
   * file points at the proxy, else undefined. Never throws.
   */
  async reconcile(): Promise<ProxyState | undefined> {
    try {
      // Nothing recorded: Claude Code's settings file is not even read.
      if (!(await this.o.settings.applied())) return undefined;
      // Read from the file itself, so a proxy address the user has since replaced starts nothing.
      const { state, proxyUrl } = await this.o.settings.status();
      const port = state === 'on' && proxyUrl !== undefined ? portOf(proxyUrl) : undefined;
      return port === undefined ? undefined : await this.o.proxy.start(port);
    } catch (err) {
      this.o.log.warn(`Could not check the Claude Code proxy: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }
}
