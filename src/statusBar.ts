// "$(zap) Fast Claude" status bar item and the estimated-cost item next to it. Click opens the status view.
import * as vscode from 'vscode';
import type { CostSummary } from './costTracker';
import type { LastRequestInfo, SpeedState } from './provider/types';
import type { ShimStatus } from './shim';
import { buildCostTooltipMarkdown, buildTooltipMarkdown, formatUsd, statusSeverity } from './statusText';

export interface StatusBarSources {
  getSpeedState(): SpeedState;
  getLastRequestInfo(): LastRequestInfo | undefined;
  getCostSummary(): CostSummary;
}

export class FastOpusStatusBar implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private readonly costItem: vscode.StatusBarItem;
  private shim: ShimStatus | undefined;
  private cooldownTimer: NodeJS.Timeout | undefined;

  constructor(private readonly sources: StatusBarSources, command: string) {
    this.item = vscode.window.createStatusBarItem('fastOpus.status', vscode.StatusBarAlignment.Right, 100);
    this.item.name = 'Fast Claude';
    this.item.text = '$(zap) Fast Claude';
    this.item.command = command;
    // Right-aligned items sort by descending priority, so 99 sits directly right of the main item.
    this.costItem = vscode.window.createStatusBarItem('fastOpus.cost', vscode.StatusBarAlignment.Right, 99);
    this.costItem.name = 'Fast Claude Estimated Cost';
    this.costItem.command = command;
    this.render();
    this.item.show();
    this.costItem.show();
  }

  setShimStatus(status: ShimStatus | undefined): void {
    this.shim = status;
    this.render();
  }

  render(): void {
    // getSpeedState() also flips an expired cooldown back to fast.
    const speed = this.sources.getSpeedState();
    const severity = statusSeverity(speed, this.shim);
    const cost = this.sources.getCostSummary();
    const last = this.sources.getLastRequestInfo();
    this.item.text = speed.kind === 'fast' ? '$(zap) Fast Claude' : '$(zap) Fast Claude (standard)';
    this.item.backgroundColor = severity === 'warning' ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
    this.item.tooltip = new vscode.MarkdownString(buildTooltipMarkdown(speed, last, this.shim, cost), true);
    this.costItem.text = `$(credit-card) ${formatUsd(cost.today.usd)}`;
    this.costItem.tooltip = new vscode.MarkdownString(buildCostTooltipMarkdown(cost, last), true);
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
    this.costItem.dispose();
  }
}
