// "$(zap) Fast Opus" status bar item. Click opens the status view.
import * as vscode from 'vscode';
import type { LastRequestInfo, SpeedState } from './provider/types';
import type { ShimStatus } from './shim';
import { buildTooltipMarkdown, statusSeverity } from './statusText';

export interface StatusBarSources {
  getSpeedState(): SpeedState;
  getLastRequestInfo(): LastRequestInfo | undefined;
}

export class FastOpusStatusBar implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private shim: ShimStatus | undefined;
  private cooldownTimer: NodeJS.Timeout | undefined;

  constructor(private readonly sources: StatusBarSources, command: string) {
    this.item = vscode.window.createStatusBarItem('fastOpus.status', vscode.StatusBarAlignment.Right, 100);
    this.item.name = 'Fast Opus';
    this.item.text = '$(zap) Fast Opus';
    this.item.command = command;
    this.render();
    this.item.show();
  }

  setShimStatus(status: ShimStatus | undefined): void {
    this.shim = status;
    this.render();
  }

  render(): void {
    // getSpeedState() also flips an expired cooldown back to fast.
    const speed = this.sources.getSpeedState();
    const severity = statusSeverity(speed, this.shim);
    this.item.text = speed.kind === 'fast' ? '$(zap) Fast Opus' : '$(zap) Fast Opus (standard)';
    this.item.backgroundColor = severity === 'warning' ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
    const tooltip = new vscode.MarkdownString(buildTooltipMarkdown(speed, this.sources.getLastRequestInfo(), this.shim), true);
    this.item.tooltip = tooltip;
    this.scheduleCooldownEnd(speed);
  }

  private scheduleCooldownEnd(speed: SpeedState): void {
    if (this.cooldownTimer) clearTimeout(this.cooldownTimer);
    this.cooldownTimer = undefined;
    if (speed.kind !== 'cooldown') return;
    // The provider only notices an expired cooldown when asked, so re-render when it ends.
    const delay = Math.max(0, speed.until - Date.now()) + 250;
    this.cooldownTimer = setTimeout(() => this.render(), delay);
  }

  dispose(): void {
    if (this.cooldownTimer) clearTimeout(this.cooldownTimer);
    this.item.dispose();
  }
}
