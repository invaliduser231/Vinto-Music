type FetchLike = (input: string, init?: { signal?: AbortSignal; headers?: Record<string, string> }) => Promise<{
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}>;

type LoggerLike = {
  warn?: (message: string, meta?: Record<string, unknown>) => void;
};

export type InstanceEndpoints = {
  media: string | null;
};

const DISCOVERY_TIMEOUT_MS = 5_000;

export function instanceDiscoveryUrl(apiBase: string): string {
  const trimmed = String(apiBase ?? '').trim().replace(/\/+$/, '');
  const root = trimmed.replace(/\/v\d+$/i, '');
  return `${root}/.well-known/fluxer`;
}

function readUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  return trimmed.replace(/\/+$/, '');
}

export async function fetchInstanceEndpoints(
  apiBase: string,
  options: { fetchImpl?: FetchLike; timeoutMs?: number; logger?: LoggerLike | null } = {},
): Promise<InstanceEndpoints | null> {
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  const url = instanceDiscoveryUrl(apiBase);
  try {
    const response = await fetchImpl(url, {
      signal: AbortSignal.timeout(options.timeoutMs ?? DISCOVERY_TIMEOUT_MS),
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) {
      options.logger?.warn?.('Instance discovery failed', { url, status: response.status });
      return null;
    }
    const body = await response.json() as { endpoints?: Record<string, unknown> } | null;
    return { media: readUrl(body?.endpoints?.media) };
  } catch (err) {
    options.logger?.warn?.('Instance discovery failed', {
      url,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export async function resolveMediaBase(
  apiBase: string,
  override: string | null | undefined,
  options: { fetchImpl?: FetchLike; timeoutMs?: number; logger?: LoggerLike | null } = {},
): Promise<string | null> {
  const fromEnv = String(override ?? '').trim().replace(/\/+$/, '');
  if (fromEnv) return fromEnv;
  const endpoints = await fetchInstanceEndpoints(apiBase, options);
  return endpoints?.media ?? null;
}
