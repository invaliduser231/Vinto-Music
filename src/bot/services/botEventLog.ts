import { randomUUID } from 'node:crypto';
import type { LoggerLike } from '../../types/core.ts';

export const BOT_EVENT_TYPES = [
  'process_start',
  'shutdown',
  'watchdog_exit',
  'gateway_disconnect',
  'gateway_reconnect',
  'gateway_invalid_session',
  'voice_reconnect_failed',
  'nodelink_down',
  'nodelink_up',
  'mongo_down',
  'mongo_up',
] as const;

export type BotEventType = typeof BOT_EVENT_TYPES[number];

export const LIFECYCLE_EVENT_TYPES: readonly BotEventType[] = ['process_start', 'shutdown', 'watchdog_exit'];

export type BotEventDetails = Record<string, string | number | boolean | null>;

export type BotEventDocument = {
  _id: string;
  type: BotEventType;
  shard: number;
  shardCount: number;
  version: string | null;
  at: Date;
  details: BotEventDetails;
  lastSeenAt?: Date;
};

type FindCursorLike = {
  sort(spec: Record<string, 1 | -1>): FindCursorLike;
  limit(count: number): FindCursorLike;
  toArray(): Promise<Array<Record<string, unknown>>>;
};

export type BotEventCollection = {
  createIndex?: (index: Record<string, number>, options?: Record<string, unknown>) => Promise<unknown>;
  insertMany: (docs: BotEventDocument[], options?: Record<string, unknown>) => Promise<unknown>;
  updateOne: (filter: Record<string, unknown>, update: Record<string, unknown>) => Promise<unknown>;
  find: (filter: Record<string, unknown>) => FindCursorLike;
};

interface BotEventLogOptions {
  collection: BotEventCollection;
  shard: number;
  shardCount: number;
  version: string | null;
  retentionDays?: number;
  logger?: LoggerLike | undefined;
  now?: () => Date;
  maxPerMinute?: number;
  maxQueued?: number;
  flushDelayMs?: number;
  retryDelayMs?: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const RATE_WINDOW_MS = 60_000;
const ALIVE_INTERVAL_MS = 5 * 60_000;
const UNLIMITED_TYPES: ReadonlySet<BotEventType> = new Set(LIFECYCLE_EVENT_TYPES);

function readDate(value: unknown): Date | null {
  return value instanceof Date && Number.isFinite(value.getTime()) ? value : null;
}

function readDetails(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

type WriteErrorLike = { index?: unknown; code?: unknown; err?: { index?: unknown; code?: unknown } };

export function retryableDocs<T>(err: unknown, batch: T[]): T[] {
  const raw = (err as { writeErrors?: unknown } | null)?.writeErrors;
  const writeErrors = (Array.isArray(raw) ? raw : raw ? [raw] : []) as WriteErrorLike[];
  if (!writeErrors.length) return batch;
  const retry = new Set<number>();
  for (const entry of writeErrors) {
    const index = Number(entry?.index ?? entry?.err?.index);
    const code = Number(entry?.code ?? entry?.err?.code);
    if (Number.isInteger(index) && code !== 11000) retry.add(index);
  }
  return batch.filter((_, index) => retry.has(index));
}

export function previousUptimeSeconds(
  previousStart: Record<string, unknown> | null | undefined,
  previousEnd: Record<string, unknown> | null | undefined,
): number | null {
  const reported = Number(readDetails(previousEnd?.details).uptimeSeconds);
  if (previousEnd && Number.isFinite(reported) && reported >= 0) return Math.round(reported);
  const startedAt = readDate(previousStart?.at);
  const lastSeenAt = readDate(previousStart?.lastSeenAt);
  if (!startedAt || !lastSeenAt) return null;
  return Math.max(0, Math.round((lastSeenAt.getTime() - startedAt.getTime()) / 1000));
}

export class BotEventLog {
  collection: BotEventCollection;
  shard: number;
  shardCount: number;
  version: string | null;
  retentionDays: number;
  logger: LoggerLike | undefined;
  now: () => Date;
  maxPerMinute: number;
  maxQueued: number;
  flushDelayMs: number;
  retryDelayMs: number;
  queue: BotEventDocument[];
  recentKeys: Map<string, { at: number; suppressed: number }>;
  windowStartedAt: number;
  windowCount: number;
  dropped: number;
  flushHandle: ReturnType<typeof setTimeout> | null;
  aliveHandle: ReturnType<typeof setInterval> | null;
  flushing: Promise<void> | null;
  startId: string | null;
  startedAt: Date;

  constructor(options: BotEventLogOptions) {
    this.collection = options.collection;
    this.shard = options.shard;
    this.shardCount = options.shardCount;
    this.version = options.version;
    this.retentionDays = Math.max(1, Math.trunc(options.retentionDays ?? 400));
    this.logger = options.logger ?? undefined;
    this.now = options.now ?? (() => new Date());
    this.maxPerMinute = Math.max(1, options.maxPerMinute ?? 60);
    this.maxQueued = Math.max(1, options.maxQueued ?? 200);
    this.flushDelayMs = Math.max(0, options.flushDelayMs ?? 1_000);
    this.retryDelayMs = Math.max(1_000, options.retryDelayMs ?? 30_000);
    this.queue = [];
    this.recentKeys = new Map();
    this.windowStartedAt = 0;
    this.windowCount = 0;
    this.dropped = 0;
    this.flushHandle = null;
    this.aliveHandle = null;
    this.flushing = null;
    this.startId = null;
    this.startedAt = this.now();
  }

  async init(): Promise<void> {
    if (!this.collection.createIndex) return;
    await Promise.all([
      this.collection.createIndex({ shard: 1, type: 1, at: -1 }),
      this.collection.createIndex({ type: 1, at: -1 }),
      this.collection.createIndex({ at: 1 }, { expireAfterSeconds: Math.round((this.retentionDays * DAY_MS) / 1000) }),
    ]);
  }

  uptimeSeconds(): number {
    return Math.max(0, Math.round((this.now().getTime() - this.startedAt.getTime()) / 1000));
  }

  async recordStart(): Promise<void> {
    let previousUptime: number | null = null;
    try {
      const [previousStart] = await this.collection
        .find({ shard: this.shard, type: 'process_start' })
        .sort({ at: -1 })
        .limit(1)
        .toArray();
      const previousStartAt = readDate(previousStart?.at);
      const [previousEnd] = previousStartAt
        ? await this.collection
          .find({ shard: this.shard, type: { $in: ['shutdown', 'watchdog_exit'] }, at: { $gte: previousStartAt } })
          .sort({ at: -1 })
          .limit(1)
          .toArray()
        : [];
      previousUptime = previousUptimeSeconds(previousStart, previousEnd);
    } catch (err) {
      this.logger?.debug?.('Previous process start lookup failed', { error: err instanceof Error ? err.message : String(err) });
    }

    const doc = this.record('process_start', { pid: process.pid, previousUptimeSeconds: previousUptime });
    this.startId = doc?._id ?? null;
    if (doc) doc.lastSeenAt = doc.at;
    this.startAliveUpdates();
  }

  startAliveUpdates(): void {
    if (this.aliveHandle) return;
    this.aliveHandle = setInterval(() => {
      this.markAlive().catch(() => null);
    }, ALIVE_INTERVAL_MS);
    this.aliveHandle.unref?.();
  }

  async markAlive(): Promise<void> {
    if (!this.startId) return;
    await this.collection.updateOne({ _id: this.startId }, { $set: { lastSeenAt: this.now() } });
  }

  record(type: BotEventType, details: BotEventDetails = {}): BotEventDocument | null {
    try {
      const nowDate = this.now();
      const nowMs = nowDate.getTime();
      const extra: BotEventDetails = {};

      if (!UNLIMITED_TYPES.has(type)) {
        const key = `${type}:${JSON.stringify(details)}`;
        const recent = this.recentKeys.get(key);
        if (recent && nowMs - recent.at < RATE_WINDOW_MS) {
          recent.suppressed += 1;
          return null;
        }
        if (nowMs - this.windowStartedAt >= RATE_WINDOW_MS) {
          this.windowStartedAt = nowMs;
          this.windowCount = 0;
        }
        if (this.windowCount >= this.maxPerMinute) {
          this.dropped += 1;
          return null;
        }
        this.windowCount += 1;
        if (recent?.suppressed) extra.suppressed = recent.suppressed;
        this.recentKeys.set(key, { at: nowMs, suppressed: 0 });
        this.pruneRecentKeys(nowMs);
      }

      const doc: BotEventDocument = {
        _id: randomUUID(),
        type,
        shard: this.shard,
        shardCount: this.shardCount,
        version: this.version,
        at: nowDate,
        details: { ...details, ...extra },
      };
      this.enqueue(doc);
      return doc;
    } catch {
      return null;
    }
  }

  enqueue(doc: BotEventDocument): void {
    this.queue.push(doc);
    while (this.queue.length > this.maxQueued) {
      this.queue.shift();
      this.dropped += 1;
    }
    this.scheduleFlush(this.flushDelayMs);
  }

  pruneRecentKeys(nowMs: number): void {
    if (this.recentKeys.size <= 500) return;
    for (const [key, entry] of this.recentKeys) {
      if (nowMs - entry.at >= RATE_WINDOW_MS) this.recentKeys.delete(key);
    }
  }

  scheduleFlush(delayMs: number): void {
    if (this.flushHandle) return;
    this.flushHandle = setTimeout(() => {
      this.flushHandle = null;
      this.flush().catch(() => null);
    }, delayMs);
    this.flushHandle.unref?.();
  }

  async flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    if (!this.queue.length) return;
    const batch = this.queue.splice(0, this.queue.length);
    this.flushing = (async () => {
      try {
        await this.collection.insertMany(batch, { ordered: false });
      } catch (err) {
        const failed = retryableDocs(err, batch);
        this.queue.unshift(...failed.slice(-this.maxQueued));
        while (this.queue.length > this.maxQueued) this.queue.shift();
        this.logger?.debug?.('Bot event write failed, retrying later', {
          queued: this.queue.length,
          error: err instanceof Error ? err.message : String(err),
        });
        this.scheduleFlush(this.retryDelayMs);
      } finally {
        this.flushing = null;
        if (this.queue.length) this.scheduleFlush(this.flushDelayMs);
      }
    })();
    return this.flushing;
  }

  async drain(timeoutMs: number): Promise<void> {
    if (this.flushHandle) {
      clearTimeout(this.flushHandle);
      this.flushHandle = null;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, Math.max(0, timeoutMs));
    });
    await Promise.race([
      (async () => {
        if (this.flushing) await this.flushing;
        await this.flush();
      })().catch(() => null),
      timeout,
    ]);
    if (timer) clearTimeout(timer);
  }

  stop(): void {
    if (this.aliveHandle) {
      clearInterval(this.aliveHandle);
      this.aliveHandle = null;
    }
    if (this.flushHandle) {
      clearTimeout(this.flushHandle);
      this.flushHandle = null;
    }
  }
}
