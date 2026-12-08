import { DEFAULT_CDN_BASE, readFluxerCdnOverride } from './fluxer-cdn';

const DISCOVERY_TIMEOUT_MS = 5_000;
const RETRY_AFTER_FAILURE_MS = 10 * 60_000;

type CachedMediaBase = {
  value: Promise<string>;
  expiresAt: number;
};

let cached: CachedMediaBase | null = null;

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

async function discoverMediaBase(apiBase: string): Promise<string | null> {
  try {
    const response = await fetch(instanceDiscoveryUrl(apiBase), {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const body = await response.json() as { endpoints?: { media?: unknown } } | null;
    return readUrl(body?.endpoints?.media);
  } catch {
    return null;
  }
}

export function getFluxerMediaBase(apiBase: string): Promise<string> {
  const override = readFluxerCdnOverride();
  if (override) return Promise.resolve(override);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const entry: CachedMediaBase = { value: Promise.resolve(DEFAULT_CDN_BASE), expiresAt: Number.POSITIVE_INFINITY };
  entry.value = discoverMediaBase(apiBase).then((media) => {
    if (media) return media;
    entry.expiresAt = Date.now() + RETRY_AFTER_FAILURE_MS;
    return DEFAULT_CDN_BASE;
  });
  cached = entry;
  return entry.value;
}

export function resetFluxerMediaBaseCache(): void {
  cached = null;
}
