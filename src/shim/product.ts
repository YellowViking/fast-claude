// Reads VS Code's product.json `agentSdks.claude` entry and mirrors the downloader's
// conventions for it (agentHostMain.js, AgentSdkDownloader).
import { promises as fsp } from 'node:fs';
import * as path from 'node:path';

export interface AgentSdkProductInfo {
  version: string;
  urlTemplate: string;
  integrityByTarget: Record<string, string>;
}

const SHA256_HEX = /^[a-f0-9]{64}$/;

/** Reads `<appRoot>/product.json` and returns `agentSdks.claude`, or throws with a clear message. */
export async function readClaudeSdkProductInfo(appRoot: string): Promise<AgentSdkProductInfo> {
  const file = path.join(appRoot, 'product.json');
  let raw: string;
  try {
    raw = await fsp.readFile(file, 'utf8');
  } catch (err) {
    throw new Error(`Cannot read VS Code product.json at ${file}: ${(err as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`VS Code product.json at ${file} is not valid JSON: ${(err as Error).message}`);
  }
  const claude = (parsed as { agentSdks?: { claude?: unknown } } | null)?.agentSdks?.claude;
  if (!claude || typeof claude !== 'object') {
    throw new Error('This VS Code build has no product.agentSdks.claude entry (it does not ship the built-in Claude agent SDK downloader).');
  }
  const c = claude as Partial<Record<keyof AgentSdkProductInfo, unknown>>;
  if (typeof c.version !== 'string' || !/^[0-9A-Za-z.+-]+$/.test(c.version)) {
    throw new Error('product.agentSdks.claude.version is missing or invalid.');
  }
  if (typeof c.urlTemplate !== 'string' || !c.urlTemplate) {
    throw new Error('product.agentSdks.claude.urlTemplate is missing.');
  }
  const integrity: Record<string, string> = {};
  if (c.integrityByTarget && typeof c.integrityByTarget === 'object') {
    for (const [k, v] of Object.entries(c.integrityByTarget as Record<string, unknown>)) {
      if (typeof v === 'string') integrity[k] = v;
    }
  }
  return { version: c.version, urlTemplate: c.urlTemplate, integrityByTarget: integrity };
}

/**
 * Mirrors `_archiveSha256ForTarget`: the value must be 64 lowercase hex characters
 * (VS Code tests /^[a-f0-9]{64}$/ without lowercasing first).
 */
export function archiveSha256ForTarget(info: AgentSdkProductInfo, target: string): string {
  const sha = info.integrityByTarget[target];
  if (typeof sha !== 'string' || !SHA256_HEX.test(sha)) {
    throw new Error(`Cannot use the Claude SDK: missing or invalid SHA-256 integrity data for ${target} in product.agentSdks.`);
  }
  return sha;
}

/**
 * Mirrors VS Code's template expansion (`Gy(urlTemplate, {sdkTarget})` replaces /{([^}]+)}/g
 * with known keys, leaving unknown ones) followed by its unknown-placeholder check.
 */
export function expandSdkUrl(urlTemplate: string, target: string): string {
  const vars: Record<string, string> = { sdkTarget: target };
  const url = urlTemplate.replace(/{([^}]+)}/g, (whole, key: string) => vars[key] ?? whole);
  const unknown = /{[^}]+}/.exec(url);
  if (unknown) {
    throw new Error(`product.agentSdks.claude.urlTemplate contains an unknown placeholder ${unknown[0]}; only {sdkTarget} is substituted.`);
  }
  return url;
}

/** Completion marker file name in each cache/store dir (VS Code: `HF=".complete"`). */
export const COMPLETE_MARKER = '.complete';

/** Marker content (VS Code: `function Wze(r){return`v1:${r}\n`}`). */
export function completeMarkerContent(sha256: string): string {
  return `v1:${sha256}\n`;
}
