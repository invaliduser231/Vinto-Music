import { parseMemberProfile, type DashboardMemberProfile } from './memberProfile.ts';

type LoggerLike = {
  debug?: (message: string, meta?: Record<string, unknown>) => void;
  warn?: (message: string, meta?: Record<string, unknown>) => void;
};

export type MemberDirectoryOptions = {
  requestMembers?: ((guildId: string, userIds: string[], nonce: string) => boolean) | null;
  fetchMember?: ((guildId: string, userId: string) => Promise<unknown>) | null;
  cdnBase?: string | null;
  chunkTimeoutMs?: number;
  profileTtlMs?: number;
  missTtlMs?: number;
  maxEntries?: number;
  logger?: LoggerLike | null;
  now?: () => number;
};

type Expiring<T> = { value: T; expiresAt: number };

type PendingChunkRequest = {
  guildId: string;
  outstanding: Set<string>;
  chunksSeen: number;
  finish: (unanswered: string[]) => void;
};

const BATCH_SIZE = 100;
const DEFAULT_CHUNK_TIMEOUT_MS = 3_000;
const DEFAULT_PROFILE_TTL_MS = 5 * 60_000;
const DEFAULT_MISS_TTL_MS = 60_000;
const DEFAULT_MAX_ENTRIES = 2_000;
const RECENT_AUTHOR_TTL_MS = 2 * 60_000;
const RECENT_AUTHOR_MAX_ENTRIES = 500;
const REQUEST_WINDOW_MS = 10_000;
const MAX_REQUESTS_PER_WINDOW = 10;

function memberKey(guildId: string, userId: string): string {
  return `${guildId}:${userId}`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object') return null;
  return value as Record<string, unknown>;
}

function writeBounded<T>(map: Map<string, Expiring<T>>, key: string, value: T, expiresAt: number, maxEntries: number): void {
  map.delete(key);
  map.set(key, { value, expiresAt });
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function readFresh<T>(map: Map<string, Expiring<T>>, key: string, now: number): T | undefined {
  const entry = map.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= now) {
    map.delete(key);
    return undefined;
  }
  return entry.value;
}

export class DashboardMemberDirectory {
  requestMembers: MemberDirectoryOptions['requestMembers'];
  fetchMember: MemberDirectoryOptions['fetchMember'];
  cdnBase: string | null;
  chunkTimeoutMs: number;
  profileTtlMs: number;
  missTtlMs: number;
  maxEntries: number;
  logger: LoggerLike | null;
  now: () => number;
  profiles: Map<string, Expiring<DashboardMemberProfile>>;
  misses: Map<string, Expiring<true>>;
  recentAuthors: Map<string, Expiring<DashboardMemberProfile>>;
  inFlight: Map<string, Promise<DashboardMemberProfile | null>>;
  pendingChunks: Map<string, PendingChunkRequest>;
  requestTimes: number[];
  nonceCounter: number;

  constructor(options: MemberDirectoryOptions = {}) {
    this.requestMembers = options.requestMembers ?? null;
    this.fetchMember = options.fetchMember ?? null;
    this.cdnBase = options.cdnBase ?? null;
    this.chunkTimeoutMs = options.chunkTimeoutMs ?? DEFAULT_CHUNK_TIMEOUT_MS;
    this.profileTtlMs = options.profileTtlMs ?? DEFAULT_PROFILE_TTL_MS;
    this.missTtlMs = options.missTtlMs ?? DEFAULT_MISS_TTL_MS;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.logger = options.logger ?? null;
    this.now = options.now ?? Date.now;
    this.profiles = new Map();
    this.misses = new Map();
    this.recentAuthors = new Map();
    this.inFlight = new Map();
    this.pendingChunks = new Map();
    this.requestTimes = [];
    this.nonceCounter = 0;
  }

  noteMessage(message: unknown): void {
    const root = asRecord(message);
    const author = asRecord(root?.author);
    const guildId = String(root?.guild_id ?? '').trim();
    const userId = String(author?.id ?? '').trim();
    if (!root || !author || !guildId || !userId || author.bot === true) return;

    const member = asRecord(root.member) ?? {};
    const profile = parseMemberProfile({ ...member, user: author }, this.cdnBase, guildId);
    if (!profile) return;
    writeBounded(
      this.recentAuthors,
      memberKey(guildId, userId),
      profile,
      this.now() + RECENT_AUTHOR_TTL_MS,
      RECENT_AUTHOR_MAX_ENTRIES,
    );
  }

  noteTracksAdded(guildId: unknown, tracks: unknown): void {
    const safeGuildId = String(guildId ?? '').trim();
    if (!safeGuildId || !Array.isArray(tracks)) return;
    const now = this.now();
    for (const track of tracks) {
      const requesterId = String(asRecord(track)?.requestedBy ?? '').trim();
      if (!requesterId) continue;
      const key = memberKey(safeGuildId, requesterId);
      const profile = readFresh(this.recentAuthors, key, now);
      if (profile) this._store(safeGuildId, profile);
    }
  }

  handleChunk(payload: unknown): void {
    const root = asRecord(payload);
    const guildId = String(root?.guild_id ?? '').trim();
    if (!root || !guildId) return;

    const found: string[] = [];
    for (const entry of Array.isArray(root.members) ? root.members : []) {
      const profile = parseMemberProfile(entry, this.cdnBase, guildId);
      if (!profile) continue;
      this._store(guildId, profile);
      found.push(profile.id);
    }

    const nonce = typeof root.nonce === 'string' ? root.nonce : '';
    const pending = nonce ? this.pendingChunks.get(nonce) : undefined;
    if (!pending || pending.guildId !== guildId) return;
    for (const id of found) pending.outstanding.delete(id);
    pending.chunksSeen += 1;
    const chunkCount = Number(root.chunk_count ?? 1);
    if (pending.outstanding.size === 0 || pending.chunksSeen >= chunkCount) {
      for (const id of pending.outstanding) {
        writeBounded(this.misses, memberKey(guildId, id), true, this.now() + this.missTtlMs, this.maxEntries);
      }
      pending.finish([]);
    }
  }

  async resolve(guildId: string, userIds: string[]): Promise<Map<string, DashboardMemberProfile>> {
    const safeGuildId = String(guildId ?? '').trim();
    const result = new Map<string, DashboardMemberProfile>();
    if (!safeGuildId) return result;

    const now = this.now();
    const waits: Array<Promise<void>> = [];
    const missing: string[] = [];
    for (const rawId of new Set(userIds)) {
      const userId = String(rawId ?? '').trim();
      if (!userId) continue;
      const key = memberKey(safeGuildId, userId);
      const cached = readFresh(this.profiles, key, now);
      if (cached) {
        result.set(userId, cached);
        continue;
      }
      if (readFresh(this.misses, key, now)) continue;
      const running = this.inFlight.get(key);
      if (running) {
        waits.push(running.then((profile) => {
          if (profile) result.set(userId, profile);
        }));
        continue;
      }
      missing.push(userId);
    }

    for (let index = 0; index < missing.length; index += BATCH_SIZE) {
      const batch = missing.slice(index, index + BATCH_SIZE);
      const settled = this._fetchBatch(safeGuildId, batch);
      for (const userId of batch) {
        const key = memberKey(safeGuildId, userId);
        const promise = settled.then(() => readFresh(this.profiles, key, this.now()) ?? null);
        this.inFlight.set(key, promise);
        waits.push(promise.then((profile) => {
          if (profile) result.set(userId, profile);
        }).finally(() => {
          if (this.inFlight.get(key) === promise) this.inFlight.delete(key);
        }));
      }
    }

    await Promise.all(waits);
    return result;
  }

  _store(guildId: string, profile: DashboardMemberProfile): void {
    const key = memberKey(guildId, profile.id);
    this.misses.delete(key);
    writeBounded(this.profiles, key, profile, this.now() + this.profileTtlMs, this.maxEntries);
  }

  _takeRequestSlot(): boolean {
    const now = this.now();
    while (this.requestTimes.length && (this.requestTimes[0] as number) <= now - REQUEST_WINDOW_MS) {
      this.requestTimes.shift();
    }
    if (this.requestTimes.length >= MAX_REQUESTS_PER_WINDOW) return false;
    this.requestTimes.push(now);
    return true;
  }

  async _fetchBatch(guildId: string, userIds: string[]): Promise<void> {
    const unanswered = await this._requestViaGateway(guildId, userIds);
    if (!unanswered.length || !this.fetchMember) return;
    await Promise.all(unanswered.map(async (userId) => {
      try {
        const member = await this.fetchMember?.(guildId, userId);
        const profile = parseMemberProfile(member, this.cdnBase, guildId);
        if (profile) this._store(guildId, profile);
      } catch (err) {
        writeBounded(this.misses, memberKey(guildId, userId), true, this.now() + this.missTtlMs, this.maxEntries);
        this.logger?.debug?.('Dashboard member lookup failed', {
          guildId,
          userId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }));
  }

  _requestViaGateway(guildId: string, userIds: string[]): Promise<string[]> {
    if (!this.requestMembers || !this._takeRequestSlot()) return Promise.resolve(userIds);

    this.nonceCounter = (this.nonceCounter + 1) % Number.MAX_SAFE_INTEGER;
    const nonce = `vm${this.nonceCounter.toString(36)}`;
    return new Promise<string[]>((resolve) => {
      const pending: PendingChunkRequest = {
        guildId,
        outstanding: new Set(userIds),
        chunksSeen: 0,
        finish: (unanswered) => {
          clearTimeout(timer);
          this.pendingChunks.delete(nonce);
          resolve(unanswered);
        },
      };
      const timer = setTimeout(() => {
        pending.finish([...pending.outstanding]);
      }, this.chunkTimeoutMs);
      this.pendingChunks.set(nonce, pending);

      let sent = false;
      try {
        sent = this.requestMembers?.(guildId, userIds, nonce) === true;
      } catch {
        sent = false;
      }
      if (!sent) pending.finish([...userIds]);
    });
  }
}
