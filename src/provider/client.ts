// Anthropic client construction. No `vscode` import.
import Anthropic from '@anthropic-ai/sdk';
import { DEFAULT_BASE_URL } from './types';

export const CLIENT_TIMEOUT_MS = 10 * 60_000;

export interface ClientOptions {
  /** Stored key; undefined lets the SDK resolve ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN / the `ant` profile. */
  apiKey: string | undefined;
  /** '' means the public API. Always passed explicitly so an inherited ANTHROPIC_BASE_URL is ignored. */
  baseUrl: string;
}

export function resolveBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  return trimmed === '' ? DEFAULT_BASE_URL : trimmed.replace(/\/+$/, '');
}

export function createClient(options: ClientOptions): Anthropic {
  return new Anthropic({
    apiKey: options.apiKey ?? undefined,
    baseURL: resolveBaseUrl(options.baseUrl),
    maxRetries: 2,
    timeout: CLIENT_TIMEOUT_MS,
  });
}

/** Reuses one client while the key and base URL stay the same (keeps the HTTP connection pool warm). */
export class ClientCache {
  private cached: { apiKey: string | undefined; baseUrl: string; client: Anthropic } | undefined;

  get(options: ClientOptions): Anthropic {
    const baseUrl = resolveBaseUrl(options.baseUrl);
    if (this.cached && this.cached.apiKey === options.apiKey && this.cached.baseUrl === baseUrl) return this.cached.client;
    const client = createClient(options);
    this.cached = { apiKey: options.apiKey, baseUrl, client };
    return client;
  }

  clear(): void {
    this.cached = undefined;
  }
}
