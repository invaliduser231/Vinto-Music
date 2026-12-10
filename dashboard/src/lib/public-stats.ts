export type PublicStats = {
  guilds: number;
  members: number | null;
  playing: number | null;
  listeners: number | null;
  updatedAt: string;
};

type FetchLike = (input: string, init: { headers: Record<string, string>; cache: 'no-store'; signal: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}>;

export type PublicStatsSourceOptions = {
  baseUrl: string;
  secret: string;
  ttlMs?: number;
  requestTimeoutMs?: number;
  fetchImpl?: FetchLike;
  now?: () => number;
};

const DEFAULT_TTL_MS = 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 3_000;

function readCount(payload: object, key: string): number | null {
  const value = Reflect.get(payload, key);
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

export function readPublicStats(payload: unknown, now: number): PublicStats | null {
  if (!payload || typeof payload !== 'object') return null;
  const guilds = readCount(payload, 'guilds');
  if (guilds == null) return null;
  return {
    guilds,
    members: readCount(payload, 'members'),
    playing: readCount(payload, 'playing'),
    listeners: readCount(payload, 'listeners'),
    updatedAt: new Date(now).toISOString(),
  };
}

export class PublicStatsSource {
  private readonly baseUrl: string;
  private readonly secret: string;
  private readonly ttlMs: number;
  private readonly requestTimeoutMs: number;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private cached: PublicStats | null = null;
  private cachedAt = 0;
  private pending: Promise<PublicStats | null> | null = null;

  constructor(options: PublicStatsSourceOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.secret = options.secret;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? (() => Date.now());
  }

  get base(): string {
    return this.baseUrl;
  }

  async get(): Promise<PublicStats | null> {
    if (this.cached && this.now() - this.cachedAt < this.ttlMs) return this.cached;
    this.pending ??= this.refresh().finally(() => {
      this.pending = null;
    });
    return this.pending;
  }

  private async refresh(): Promise<PublicStats | null> {
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/api/v1/stats`, {
        headers: { authorization: `Bearer ${this.secret}` },
        cache: 'no-store',
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
      const stats = response.ok ? readPublicStats(await response.json(), this.now()) : null;
      if (!stats) return this.cached;
      this.cached = stats;
      this.cachedAt = this.now();
      return stats;
    } catch {
      return this.cached;
    }
  }
}

let sharedSource: PublicStatsSource | null = null;

export function getPublicStatsSource(): PublicStatsSource | null {
  const baseUrl = String(process.env.DASHBOARD_API_URL ?? 'http://127.0.0.1:9092').trim();
  const secret = String(process.env.DASHBOARD_API_SECRET ?? '').trim();
  if (!baseUrl || !secret) return null;
  if (!sharedSource || sharedSource.base !== baseUrl.replace(/\/+$/, '')) {
    sharedSource = new PublicStatsSource({ baseUrl, secret });
  }
  return sharedSource;
}
