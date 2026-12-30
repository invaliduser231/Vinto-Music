import type { LoggerLike } from '../types/core.ts';
import { BufferedWriter, type InsertCollection } from './bufferedWriter.ts';
import type { UserHasher } from './userHash.ts';

export const ANALYTICS_EVENT_KINDS = ['command', 'session_end', 'track_error', 'admin_action'] as const;

export type AnalyticsEventKind = typeof ANALYTICS_EVENT_KINDS[number];

export type AnalyticsValue = string | number | boolean | null;

export type AnalyticsEvent = {
  kind: AnalyticsEventKind;
  at: Date;
  shard: number;
  version: string | null;
  guildId: string | null;
  userHash: string | null;
  data: Record<string, AnalyticsValue>;
};

export type AnalyticsEventCollection = InsertCollection<AnalyticsEvent> & {
  createIndex?: (index: Record<string, number>, options?: Record<string, unknown>) => Promise<unknown>;
};

export type ArgsShape = {
  argKind: 'none' | 'url' | 'number' | 'mention' | 'text';
  argCount: number;
  urlHost: string | null;
};

export type CommandRecord = {
  command: string;
  alias?: string | null;
  outcome: string;
  guildId?: string | null;
  userId?: unknown;
  args?: readonly unknown[] | null;
  durationMs?: number | null;
  locale?: string | null;
  prefixKind?: 'custom' | 'default' | 'mention' | 'dm' | null;
  error?: unknown;
};

export type SessionEndRecord = {
  guildId: string;
  channelId?: string | null;
  reason: string;
  lifetimeSec?: number | null;
  stayInVoice?: boolean;
  tracks?: number;
  peakListeners?: number;
  voiceRegion?: string | null;
};

export type TrackErrorRecord = {
  guildId: string;
  source?: unknown;
  url?: unknown;
  title?: unknown;
  error?: unknown;
  requestedBy?: unknown;
};

interface AnalyticsRecorderOptions {
  collection: AnalyticsEventCollection;
  shard: number;
  version: string | null;
  retentionDays?: number;
  hashUser: UserHasher;
  logger?: LoggerLike | null | undefined;
  now?: () => Date;
  flushDelayMs?: number;
}

const DAY_SECONDS = 24 * 60 * 60;
const URL_PATTERN = /https?:\/\/\S+/gi;
const MENTION_PATTERN = /^<[@#][!&]?\d+>$/;

export function urlHost(value: unknown): string | null {
  const raw = String(value ?? '').trim();
  if (!/^https?:\/\//i.test(raw)) return null;
  try {
    return new URL(raw).hostname.toLowerCase().replace(/^www\./, '') || null;
  } catch {
    return null;
  }
}

export function describeArgs(args: readonly unknown[] | null | undefined): ArgsShape {
  const list = (args ?? []).map((arg) => String(arg ?? '').trim()).filter(Boolean);
  if (!list.length) return { argKind: 'none', argCount: 0, urlHost: null };
  const first = list[0]!;
  const host = urlHost(first);
  if (host) return { argKind: 'url', argCount: list.length, urlHost: host };
  if (MENTION_PATTERN.test(first)) return { argKind: 'mention', argCount: list.length, urlHost: null };
  if (list.length === 1 && /^[+-]?\d+(?:[.:]\d+)*$/.test(first)) return { argKind: 'number', argCount: 1, urlHost: null };
  return { argKind: 'text', argCount: list.length, urlHost: null };
}

export function errorSummary(error: unknown): string | null {
  if (error == null) return null;
  const message = error instanceof Error ? error.message : String(error);
  const cleaned = message.replace(URL_PATTERN, '<url>').replace(/\s+/g, ' ').trim();
  return cleaned ? cleaned.slice(0, 160) : null;
}

export function refusalReason(error: unknown): string | null {
  const key = (error as { translationKey?: unknown } | null)?.translationKey;
  if (typeof key === 'string' && key) return key;
  return errorSummary(error)
    ?.replace(/`[^`]*`|"[^"]*"|\*\*[^*]*\*\*/g, '<text>')
    .replace(/<[#@][!&]?\d+>|\d{5,}/g, '<id>') ?? null;
}

function finiteOrNull(value: unknown): number | null {
  const number = Number(value);
  return Number.isFinite(number) ? Math.round(number) : null;
}

export class AnalyticsRecorder {
  collection: AnalyticsEventCollection;
  shard: number;
  version: string | null;
  retentionDays: number;
  hashUser: UserHasher;
  logger: LoggerLike | null;
  now: () => Date;
  writer: BufferedWriter<AnalyticsEvent>;

  constructor(options: AnalyticsRecorderOptions) {
    this.collection = options.collection;
    this.shard = options.shard;
    this.version = options.version;
    this.retentionDays = Math.max(1, Math.trunc(options.retentionDays ?? 400));
    this.hashUser = options.hashUser;
    this.logger = options.logger ?? null;
    this.now = options.now ?? (() => new Date());
    this.writer = new BufferedWriter<AnalyticsEvent>({
      collection: options.collection,
      logger: options.logger,
      flushDelayMs: options.flushDelayMs ?? 5_000,
    });
  }

  async init(): Promise<void> {
    if (!this.collection.createIndex) return;
    await Promise.all([
      this.collection.createIndex({ kind: 1, at: -1 }),
      this.collection.createIndex({ guildId: 1, kind: 1, at: -1 }),
      this.collection.createIndex({ at: 1 }, { expireAfterSeconds: this.retentionDays * DAY_SECONDS }),
    ]);
  }

  record(kind: AnalyticsEventKind, guildId: string | null, userId: unknown, data: Record<string, AnalyticsValue>): void {
    try {
      this.writer.push({
        kind,
        at: this.now(),
        shard: this.shard,
        version: this.version,
        guildId: guildId ? String(guildId) : null,
        userHash: this.hashUser(userId),
        data,
      });
    } catch (err) {
      this.logger?.debug?.('Analytics record failed', { kind, error: err instanceof Error ? err.message : String(err) });
    }
  }

  recordCommand(input: CommandRecord): void {
    const shape = describeArgs(input.args);
    const alias = String(input.alias ?? '').trim().toLowerCase();
    const command = String(input.command ?? '').trim().toLowerCase() || 'unknown';
    this.record('command', input.guildId ?? null, input.userId, {
      command,
      alias: alias && alias !== command ? alias.slice(0, 32) : null,
      outcome: String(input.outcome ?? 'unknown'),
      durationMs: finiteOrNull(input.durationMs),
      argKind: shape.argKind,
      argCount: shape.argCount,
      urlHost: shape.urlHost,
      locale: input.locale ? String(input.locale).slice(0, 12) : null,
      prefixKind: input.prefixKind ?? null,
      error: input.outcome === 'validation_error' ? refusalReason(input.error) : errorSummary(input.error),
    });
  }

  recordSessionEnd(input: SessionEndRecord): void {
    this.record('session_end', input.guildId, null, {
      channelId: input.channelId ?? null,
      reason: String(input.reason ?? 'unknown'),
      lifetimeSec: finiteOrNull(input.lifetimeSec),
      stayInVoice: Boolean(input.stayInVoice),
      tracks: finiteOrNull(input.tracks) ?? 0,
      peakListeners: finiteOrNull(input.peakListeners) ?? 0,
      voiceRegion: input.voiceRegion ?? null,
    });
  }

  recordTrackError(input: TrackErrorRecord): void {
    this.record('track_error', input.guildId, input.requestedBy, {
      source: String(input.source ?? '').trim() || null,
      urlHost: urlHost(input.url),
      title: String(input.title ?? '').trim().slice(0, 120) || null,
      error: errorSummary(input.error),
    });
  }

  async drain(timeoutMs: number): Promise<void> {
    await this.writer.drain(timeoutMs);
  }

  stop(): void {
    this.writer.stop();
  }
}
