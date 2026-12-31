import { DEFAULT_CDN_BASE, readFluxerCdnOverride } from './fluxer-cdn';
import type { OAuthConfig } from './oauth-config';

const DEFAULT_WEBAPP_BASE = 'https://fluxer.com';
const OFFICIAL_API_HOSTS = new Set(['fluxer.com', 'www.fluxer.com', 'api.fluxer.app', 'web.fluxer.app']);
const DISCOVERY_TIMEOUT_MS = 5_000;
const RETRY_AFTER_FAILURE_MS = 10 * 60_000;

type InstanceEndpoints = {
  media: string | null;
  webapp: string | null;
};

type CachedEndpoints = {
  value: Promise<InstanceEndpoints>;
  expiresAt: number;
};

let cached: CachedEndpoints | null = null;

export function instanceDiscoveryUrl(apiBase: string): string {
  const trimmed = String(apiBase ?? '').trim().replace(/\/+$/, '');
  return `${trimmed.replace(/\/v\d+$/i, '')}/.well-known/fluxer`;
}

function readUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  return trimmed.replace(/\/+$/, '');
}

async function discoverEndpoints(apiBase: string): Promise<InstanceEndpoints> {
  try {
    const response = await fetch(instanceDiscoveryUrl(apiBase), {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
    });
    if (!response.ok) return { media: null, webapp: null };
    const body = await response.json() as { endpoints?: { media?: unknown; webapp?: unknown } } | null;
    return { media: readUrl(body?.endpoints?.media), webapp: readUrl(body?.endpoints?.webapp) };
  } catch {
    return { media: null, webapp: null };
  }
}

function getInstanceEndpoints(apiBase: string): Promise<InstanceEndpoints> {
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const entry: CachedEndpoints = {
    value: discoverEndpoints(apiBase),
    expiresAt: Number.POSITIVE_INFINITY,
  };
  void entry.value.then(({ media, webapp }) => {
    if (!media || !webapp) entry.expiresAt = Date.now() + RETRY_AFTER_FAILURE_MS;
  });
  cached = entry;
  return entry.value;
}

export async function getFluxerMediaBase(apiBase: string): Promise<string> {
  const override = readFluxerCdnOverride();
  if (override) return override;
  return (await getInstanceEndpoints(apiBase)).media ?? DEFAULT_CDN_BASE;
}

function guessWebappBase(apiBase: string): string {
  try {
    const url = new URL(apiBase);
    return OFFICIAL_API_HOSTS.has(url.hostname) ? DEFAULT_WEBAPP_BASE : url.origin;
  } catch {
    return DEFAULT_WEBAPP_BASE;
  }
}

export async function getAuthorizeUrl(config: OAuthConfig): Promise<string> {
  if (config.authorizeUrl) return config.authorizeUrl;
  const webapp = (await getInstanceEndpoints(config.apiBase)).webapp ?? guessWebappBase(config.apiBase);
  return `${webapp}/oauth2/authorize`;
}

export function resetInstanceEndpointsCache(): void {
  cached = null;
}
