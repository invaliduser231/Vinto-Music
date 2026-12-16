import type { LoggerLike } from '../types/core.ts';
import { shardForGuild } from '../core/sharding.ts';
import type { UserHasher } from './userHash.ts';

export type GuildRegistryDoc = {
  _id: string;
  name: string | null;
  icon: string | null;
  ownerHash: string | null;
  memberCount: number | null;
  shard: number;
  active: boolean;
  firstSeenAt: Date;
  joinedAt: Date | null;
  leftAt: Date | null;
  lastSeenAt: Date;
  joins: number;
  leaves: number;
  backfilled: boolean;
  updatedAt: Date;
};

export type GuildEventDoc = {
  kind: 'join' | 'leave';
  guildId: string;
  at: Date;
  shard: number;
  name: string | null;
  memberCount: number | null;
  ownerHash: string | null;
  rejoin: boolean;
  stayedSec: number | null;
  detectedBy: 'gateway' | 'ready';
};

type FindCursorLike<T> = { toArray(): Promise<T[]> };

export type GuildRegistryCollection = {
  createIndex?: (index: Record<string, number>, options?: Record<string, unknown>) => Promise<unknown>;
  find: (filter: Record<string, unknown>, options?: Record<string, unknown>) => FindCursorLike<Partial<GuildRegistryDoc>>;
  findOneAndUpdate: (
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options?: Record<string, unknown>,
  ) => Promise<Partial<GuildRegistryDoc> | null>;
  bulkWrite: (operations: Array<Record<string, unknown>>, options?: Record<string, unknown>) => Promise<unknown>;
  countDocuments: (filter: Record<string, unknown>) => Promise<number>;
};

export type GuildEventCollection = {
  createIndex?: (index: Record<string, number>, options?: Record<string, unknown>) => Promise<unknown>;
  insertMany: (docs: GuildEventDoc[], options?: Record<string, unknown>) => Promise<unknown>;
};

export type GuildSnapshot = {
  id: string;
  name: string | null;
  icon: string | null;
  ownerId: string | null;
  memberCount: number | null;
  joinedAt: Date | null;
};

interface GuildRegistryOptions {
  registry: GuildRegistryCollection;
  events: GuildEventCollection;
  shard: number;
  shardCount: number;
  hashUser: UserHasher;
  logger?: LoggerLike | null | undefined;
  now?: () => Date;
  flushDelayMs?: number;
}

const MAX_SILENT_LEAVE_RATIO = 0.05;
const MIN_SILENT_LEAVE_GUARD = 5;

function readDate(value: unknown): Date | null {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null;
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

function readCount(value: unknown): number | null {
  const number = Number(value);
  return value != null && Number.isFinite(number) && number >= 0 ? Math.trunc(number) : null;
}

export function guildSnapshotFromPayload(raw: unknown, botUserId: string | null): GuildSnapshot | null {
  const payload = (raw ?? {}) as Record<string, unknown>;
  const properties = (payload.properties && typeof payload.properties === 'object' ? payload.properties : {}) as Record<string, unknown>;
  const id = String(payload.id ?? payload.guild_id ?? '').trim();
  if (!/^\d+$/.test(id)) return null;
  const name = String(payload.name ?? properties.name ?? '').trim() || null;
  const icon = String(payload.icon ?? properties.icon ?? '').trim() || null;
  const ownerId = String(payload.owner_id ?? properties.owner_id ?? '').trim() || null;
  let joinedAt = readDate(payload.joined_at);
  if (!joinedAt && botUserId && Array.isArray(payload.members)) {
    const self = payload.members.find((member) => {
      const typed = (member ?? {}) as { user?: { id?: unknown } | null; user_id?: unknown };
      return String(typed.user?.id ?? typed.user_id ?? '') === botUserId;
    }) as { joined_at?: unknown } | undefined;
    joinedAt = readDate(self?.joined_at);
  }
  return {
    id,
    name,
    icon,
    ownerId,
    memberCount: readCount(payload.member_count ?? properties.member_count),
    joinedAt,
  };
}

export class GuildRegistry {
  registry: GuildRegistryCollection;
  events: GuildEventCollection;
  shard: number;
  shardCount: number;
  hashUser: UserHasher;
  logger: LoggerLike | null;
  now: () => Date;
  flushDelayMs: number;
  pending: Map<string, GuildSnapshot>;
  flushHandle: ReturnType<typeof setTimeout> | null;
  flushing: Promise<void> | null;
  reconciling: Promise<void> | null;

  constructor(options: GuildRegistryOptions) {
    this.registry = options.registry;
    this.events = options.events;
    this.shard = options.shard;
    this.shardCount = Math.max(1, options.shardCount);
    this.hashUser = options.hashUser;
    this.logger = options.logger ?? null;
    this.now = options.now ?? (() => new Date());
    this.flushDelayMs = Math.max(0, options.flushDelayMs ?? 10_000);
    this.pending = new Map();
    this.flushHandle = null;
    this.flushing = null;
    this.reconciling = null;
  }

  async init(): Promise<void> {
    await Promise.all([
      this.registry.createIndex?.({ shard: 1, active: 1 }),
      this.registry.createIndex?.({ active: 1, memberCount: -1 }),
      this.registry.createIndex?.({ joinedAt: -1 }),
      this.events.createIndex?.({ at: -1 }),
      this.events.createIndex?.({ guildId: 1, at: -1 }),
      this.events.createIndex?.({ kind: 1, at: -1 }),
    ]);
  }

  ownsGuild(guildId: string): boolean {
    return (shardForGuild(guildId, this.shardCount) ?? 0) === this.shard;
  }

  noteGuild(snapshot: GuildSnapshot | null): void {
    if (!snapshot || !this.ownsGuild(snapshot.id)) return;
    const previous = this.pending.get(snapshot.id);
    this.pending.set(snapshot.id, {
      ...snapshot,
      name: snapshot.name ?? previous?.name ?? null,
      icon: snapshot.icon ?? previous?.icon ?? null,
      ownerId: snapshot.ownerId ?? previous?.ownerId ?? null,
      memberCount: snapshot.memberCount ?? previous?.memberCount ?? null,
      joinedAt: snapshot.joinedAt ?? previous?.joinedAt ?? null,
    });
    this.scheduleFlush();
  }

  scheduleFlush(): void {
    if (this.flushHandle) return;
    this.flushHandle = setTimeout(() => {
      this.flushHandle = null;
      this.flush().catch(() => null);
    }, this.flushDelayMs);
    this.flushHandle.unref?.();
  }

  _metadataUpdate(snapshot: GuildSnapshot, now: Date): Record<string, unknown> {
    const set: Record<string, unknown> = { lastSeenAt: now, updatedAt: now, shard: this.shard };
    if (snapshot.name) set.name = snapshot.name;
    if (snapshot.icon) set.icon = snapshot.icon;
    if (snapshot.ownerId) set.ownerHash = this.hashUser(snapshot.ownerId);
    if (snapshot.memberCount != null) set.memberCount = snapshot.memberCount;
    const setOnInsert: Record<string, unknown> = {
      firstSeenAt: now,
      active: true,
      leftAt: null,
      joins: 0,
      leaves: 0,
      backfilled: true,
      joinedAt: snapshot.joinedAt,
    };
    if (!snapshot.name) setOnInsert.name = null;
    if (!snapshot.icon) setOnInsert.icon = null;
    if (!snapshot.ownerId) setOnInsert.ownerHash = null;
    if (snapshot.memberCount == null) setOnInsert.memberCount = null;
    return { $set: set, $setOnInsert: setOnInsert };
  }

  async flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    if (!this.pending.size) return;
    const batch = [...this.pending.values()];
    this.pending.clear();
    const now = this.now();
    this.flushing = (async () => {
      try {
        const operations = batch.map((snapshot) => ({
          updateOne: { filter: { _id: snapshot.id }, update: this._metadataUpdate(snapshot, now), upsert: true },
        }));
        for (let index = 0; index < operations.length; index += 500) {
          await this.registry.bulkWrite(operations.slice(index, index + 500), { ordered: false });
        }
        const withJoinDate = batch.filter((snapshot) => snapshot.joinedAt);
        if (withJoinDate.length) {
          await this.registry.bulkWrite(withJoinDate.map((snapshot) => ({
            updateOne: { filter: { _id: snapshot.id, joinedAt: null }, update: { $set: { joinedAt: snapshot.joinedAt } } },
          })), { ordered: false });
        }
      } catch (err) {
        for (const snapshot of batch) {
          if (!this.pending.has(snapshot.id)) this.pending.set(snapshot.id, snapshot);
        }
        this.logger?.debug?.('Guild registry write failed, retrying later', {
          pending: this.pending.size,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        this.flushing = null;
      }
      if (this.pending.size) this.scheduleFlush();
    })();
    return this.flushing;
  }

  async recordJoin(snapshot: GuildSnapshot | null, detectedBy: GuildEventDoc['detectedBy'] = 'gateway'): Promise<void> {
    if (!snapshot || !this.ownsGuild(snapshot.id)) return;
    const now = this.now();
    const ownerHash = snapshot.ownerId ? this.hashUser(snapshot.ownerId) : null;
    const set: Record<string, unknown> = {
      active: true,
      joinedAt: detectedBy === 'gateway' ? now : (snapshot.joinedAt ?? now),
      leftAt: null,
      backfilled: false,
      lastSeenAt: now,
      updatedAt: now,
      shard: this.shard,
    };
    if (snapshot.name) set.name = snapshot.name;
    if (snapshot.icon) set.icon = snapshot.icon;
    if (ownerHash) set.ownerHash = ownerHash;
    if (snapshot.memberCount != null) set.memberCount = snapshot.memberCount;
    const before = await this.registry.findOneAndUpdate(
      { _id: snapshot.id },
      { $set: set, $inc: { joins: 1 }, $setOnInsert: { firstSeenAt: now, leaves: 0 } },
      { upsert: true, returnDocument: 'before' },
    );
    await this.events.insertMany([{
      kind: 'join',
      guildId: snapshot.id,
      at: now,
      shard: this.shard,
      name: snapshot.name ?? before?.name ?? null,
      memberCount: snapshot.memberCount ?? before?.memberCount ?? null,
      ownerHash: ownerHash ?? before?.ownerHash ?? null,
      rejoin: Boolean(before),
      stayedSec: null,
      detectedBy,
    }]);
  }

  async recordLeave(guildId: string, fallback: Partial<GuildSnapshot> = {}, detectedBy: GuildEventDoc['detectedBy'] = 'gateway'): Promise<void> {
    if (!this.ownsGuild(guildId)) return;
    this.pending.delete(guildId);
    const now = this.now();
    const before = await this.registry.findOneAndUpdate(
      { _id: guildId },
      {
        $set: { active: false, leftAt: now, updatedAt: now, shard: this.shard },
        $inc: { leaves: 1 },
        $setOnInsert: {
          firstSeenAt: now,
          joinedAt: null,
          joins: 0,
          name: fallback.name ?? null,
          icon: null,
          ownerHash: null,
          memberCount: fallback.memberCount ?? null,
          lastSeenAt: now,
          backfilled: false,
        },
      },
      { upsert: true, returnDocument: 'before' },
    );
    const since = readDate(before?.joinedAt) ?? (before?.backfilled ? null : readDate(before?.firstSeenAt));
    await this.events.insertMany([{
      kind: 'leave',
      guildId,
      at: now,
      shard: this.shard,
      name: before?.name ?? fallback.name ?? null,
      memberCount: before?.memberCount ?? fallback.memberCount ?? null,
      ownerHash: before?.ownerHash ?? null,
      rejoin: false,
      stayedSec: since ? Math.max(0, Math.round((now.getTime() - since.getTime()) / 1000)) : null,
      detectedBy,
    }]);
  }

  reconcile(readyGuildIds: Iterable<string>): Promise<void> {
    if (this.reconciling) return this.reconciling;
    this.reconciling = this._reconcile(readyGuildIds).finally(() => {
      this.reconciling = null;
    });
    return this.reconciling;
  }

  async _reconcile(readyGuildIds: Iterable<string>): Promise<void> {
    const present = new Set<string>();
    for (const raw of readyGuildIds) {
      const guildId = String(raw ?? '').trim();
      if (/^\d+$/.test(guildId) && this.ownsGuild(guildId)) present.add(guildId);
    }
    if (!present.size) return;

    const known = await this.registry.find({ shard: this.shard }, { projection: { _id: 1, active: 1 } }).toArray();
    if (!known.length) {
      this.logger?.info?.('Guild registry seeded from ready', { guilds: present.size, shard: this.shard });
      return;
    }

    const active = new Set<string>();
    const inactive = new Set<string>();
    for (const doc of known) {
      const guildId = String(doc._id ?? '');
      if (doc.active) active.add(guildId);
      else inactive.add(guildId);
    }

    const missing = [...active].filter((guildId) => !present.has(guildId));
    const joined = [...present].filter((guildId) => !active.has(guildId));
    const guard = Math.max(MIN_SILENT_LEAVE_GUARD, Math.round(active.size * MAX_SILENT_LEAVE_RATIO));

    if (missing.length > guard) {
      this.logger?.warn?.('Guild registry skipped leaves found at ready, too many at once', {
        missing: missing.length,
        active: active.size,
        shard: this.shard,
      });
    } else {
      for (const guildId of missing) {
        await this.recordLeave(guildId, {}, 'ready').catch(() => null);
      }
    }

    if (joined.length > guard && !joined.some((guildId) => inactive.has(guildId))) {
      this.logger?.info?.('Guild registry took over unseen guilds at ready', { guilds: joined.length, shard: this.shard });
      return;
    }
    for (const guildId of joined) {
      await this.recordJoin({ id: guildId, name: null, icon: null, ownerId: null, memberCount: null, joinedAt: null }, 'ready')
        .catch(() => null);
    }
  }

  async countActive(): Promise<number> {
    return this.registry.countDocuments({ shard: this.shard, active: true });
  }

  stop(): void {
    if (!this.flushHandle) return;
    clearTimeout(this.flushHandle);
    this.flushHandle = null;
  }
}
