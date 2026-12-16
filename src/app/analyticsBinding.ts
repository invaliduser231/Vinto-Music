import type { LoggerLike } from '../types/core.ts';
import type { AnalyticsRecorder } from '../analytics/analyticsRecorder.ts';
import { guildSnapshotFromPayload, type GuildRegistry } from '../analytics/guildRegistry.ts';
import { dayKey, type SampleValues } from '../analytics/systemSampler.ts';

type EventSource = {
  on: (event: string, listener: (payload: any) => void) => unknown;
  off?: (event: string, listener: (payload: any) => void) => unknown;
};

type SessionLike = {
  guildId?: string | null;
  createdAt?: number;
  targetVoiceChannelId?: string | null;
  settings?: { stayInVoiceEnabled?: boolean } | null;
  connection?: { channelId?: string | null; lastEndpoint?: string | null } | null;
};

type GuildSummary = { id: string; name: string | null; ownerId: string | null; memberCount: number | null };

type DailyCollection = {
  updateOne: (filter: Record<string, unknown>, update: Record<string, unknown>, options?: Record<string, unknown>) => Promise<unknown>;
};

export interface AnalyticsBindingOptions {
  gateway: EventSource;
  sessions: EventSource & { sessions: Map<string, SessionLike> };
  guilds: {
    guildSummaries: () => GuildSummary[];
    guildName: (guildId: unknown) => string | null;
    memberCount: (guildId: unknown) => number | null;
  };
  usersInChannel: (guildId: string, channelId: string) => string[];
  botUserId: () => string | null;
  recorder: AnalyticsRecorder;
  registry: GuildRegistry;
  daily: DailyCollection;
  shard: number;
  logger?: LoggerLike | null | undefined;
  snapshotIntervalMs?: number;
  firstSnapshotDelayMs?: number;
  now?: () => Date;
}

type SessionStats = { tracks: number; peakListeners: number };

export function voiceRegion(endpoint: unknown): string | null {
  const raw = String(endpoint ?? '').trim();
  if (!raw) return null;
  let host = raw;
  try {
    host = new URL(raw.includes('://') ? raw : `wss://${raw}`).hostname;
  } catch {
    return null;
  }
  const parts = host.toLowerCase().split('.');
  return parts.length >= 3 ? parts[1]!.slice(0, 24) : null;
}

export function bindAnalytics(options: AnalyticsBindingOptions) {
  const { gateway, sessions, guilds, recorder, registry, daily, shard } = options;
  const logger = options.logger ?? null;
  const now = options.now ?? (() => new Date());
  const stats = new WeakMap<object, SessionStats>();
  const lastWritten = new Map<string, string>();

  const statsFor = (session: object): SessionStats => {
    let entry = stats.get(session);
    if (!entry) {
      entry = { tracks: 0, peakListeners: 0 };
      stats.set(session, entry);
    }
    return entry;
  };

  const sessionChannel = (session: SessionLike) => String(session.connection?.channelId ?? session.targetVoiceChannelId ?? '').trim() || null;

  const listenerGauges = (): SampleValues => {
    const botUserId = options.botUserId();
    let listeners = 0;
    let sessionsWithListeners = 0;
    for (const session of sessions.sessions.values()) {
      const guildId = String(session.guildId ?? '');
      const channelId = sessionChannel(session);
      if (!guildId || !channelId) continue;
      const count = options.usersInChannel(guildId, channelId).filter((userId) => String(userId) !== botUserId).length;
      listeners += count;
      if (count > 0) sessionsWithListeners += 1;
      const entry = statsFor(session);
      entry.peakListeners = Math.max(entry.peakListeners, count);
    }
    return { listeners, sessions_with_listeners: sessionsWithListeners };
  };

  const onReady = (payload: { guilds?: Array<{ id?: unknown }> } | null | undefined) => {
    const ids = (payload?.guilds ?? []).map((guild) => String(guild?.id ?? ''));
    registry.reconcile(ids).catch((err: unknown) => {
      logger?.warn?.('Guild registry reconcile failed', { error: err instanceof Error ? err.message : String(err) });
    });
  };

  const onGuildCreate = (payload: unknown) => {
    registry.noteGuild(guildSnapshotFromPayload(payload, options.botUserId()));
  };

  const onGuildJoined = (payload: { guildId?: string; guild?: unknown } | null | undefined) => {
    const snapshot = guildSnapshotFromPayload(payload?.guild ?? { id: payload?.guildId }, options.botUserId());
    registry.recordJoin(snapshot).catch((err: unknown) => {
      logger?.warn?.('Guild join record failed', { guildId: payload?.guildId, error: err instanceof Error ? err.message : String(err) });
    });
  };

  const onGuildLeft = (payload: { guildId?: string } | null | undefined) => {
    const guildId = String(payload?.guildId ?? '').trim();
    if (!guildId) return;
    const fallback = { name: guilds.guildName(guildId), memberCount: guilds.memberCount(guildId) };
    registry.recordLeave(guildId, fallback).catch((err: unknown) => {
      logger?.warn?.('Guild leave record failed', { guildId, error: err instanceof Error ? err.message : String(err) });
    });
  };

  const onTrackStart = (payload: { session?: SessionLike | null } | null | undefined) => {
    if (payload?.session) statsFor(payload.session).tracks += 1;
  };

  const onTrackError = (payload: { session?: SessionLike | null; track?: Record<string, unknown> | null; error?: unknown } | null | undefined) => {
    const guildId = String(payload?.session?.guildId ?? '').trim();
    if (!guildId) return;
    recorder.recordTrackError({
      guildId,
      source: payload?.track?.source,
      url: payload?.track?.url,
      title: payload?.track?.title,
      error: payload?.error,
      requestedBy: payload?.track?.requestedBy,
    });
  };

  const onDestroyed = (payload: { session?: SessionLike | null; reason?: unknown } | null | undefined) => {
    const session = payload?.session;
    const guildId = String(session?.guildId ?? '').trim();
    if (!session || !guildId) return;
    const entry = statsFor(session);
    const createdAt = Number(session.createdAt);
    recorder.recordSessionEnd({
      guildId,
      channelId: sessionChannel(session),
      reason: String(payload?.reason ?? 'unknown'),
      lifetimeSec: Number.isFinite(createdAt) && createdAt > 0 ? (now().getTime() - createdAt) / 1000 : null,
      stayInVoice: Boolean(session.settings?.stayInVoiceEnabled),
      tracks: entry.tracks,
      peakListeners: entry.peakListeners,
      voiceRegion: voiceRegion(session.connection?.lastEndpoint),
    });
  };

  const writeGuildSnapshot = async () => {
    const summaries = guilds.guildSummaries();
    const at = now();
    let members = 0;
    const set: Record<string, unknown> = {};
    for (const guild of summaries) {
      if (guild.memberCount != null) {
        members += guild.memberCount;
        set[`members.${guild.id}`] = guild.memberCount;
      }
      const signature = `${guild.name ?? ''}|${guild.memberCount ?? ''}|${guild.ownerId ?? ''}`;
      if (lastWritten.get(guild.id) === signature) continue;
      lastWritten.set(guild.id, signature);
      registry.noteGuild({ id: guild.id, name: guild.name, icon: null, ownerId: guild.ownerId, memberCount: guild.memberCount, joinedAt: null });
    }
    set[`shards.${shard}.guilds`] = summaries.length;
    set[`shards.${shard}.members`] = members;
    set[`shards.${shard}.updatedAt`] = at;
    await daily.updateOne({ _id: dayKey(at) }, { $set: set }, { upsert: true });
  };

  const runSnapshot = () => {
    writeGuildSnapshot().catch((err: unknown) => {
      logger?.debug?.('Daily guild snapshot failed', { error: err instanceof Error ? err.message : String(err) });
    });
  };

  gateway.on('READY', onReady);
  gateway.on('GUILD_CREATE', onGuildCreate);
  gateway.on('guild_joined', onGuildJoined);
  gateway.on('guild_left', onGuildLeft);
  sessions.on('trackStart', onTrackStart);
  sessions.on('trackError', onTrackError);
  sessions.on('destroyed', onDestroyed);

  const firstSnapshot = setTimeout(runSnapshot, Math.max(0, options.firstSnapshotDelayMs ?? 120_000));
  firstSnapshot.unref?.();
  const snapshotTimer = setInterval(runSnapshot, Math.max(1_000, options.snapshotIntervalMs ?? 60 * 60_000));
  snapshotTimer.unref?.();

  return {
    listenerGauges,
    writeGuildSnapshot,
    unbind() {
      clearTimeout(firstSnapshot);
      clearInterval(snapshotTimer);
      gateway.off?.('READY', onReady);
      gateway.off?.('GUILD_CREATE', onGuildCreate);
      gateway.off?.('guild_joined', onGuildJoined);
      gateway.off?.('guild_left', onGuildLeft);
      sessions.off?.('trackStart', onTrackStart);
      sessions.off?.('trackError', onTrackError);
      sessions.off?.('destroyed', onDestroyed);
    },
  };
}
