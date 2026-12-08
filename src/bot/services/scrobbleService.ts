import { LASTFM_INVALID_SESSION_CODE, LastFmApiError } from '../../integrations/lastfm/LastFmClient.ts';
import { ListenBrainzApiError } from '../../integrations/listenbrainz/ListenBrainzClient.ts';
import { toLastFmTrack, type LastFmTrackMetadata } from '../../integrations/lastfm/trackMetadata.ts';
import { createTranslator, resolveLocale, type Locale } from '../../i18n/index.ts';
import type { LastFmClient, LastFmScrobbleEntry } from '../../integrations/lastfm/LastFmClient.ts';
import type { ListenBrainzClient } from '../../integrations/listenbrainz/ListenBrainzClient.ts';
import type { LastFmAccountStore } from './lastFmAccountStore.ts';
import type { LoggerLike, MessagePayload } from '../../types/core.ts';
import { SUPPRESS_NOTIFICATIONS_FLAG } from '../messageFormatter.ts';

const TICK_INTERVAL_MS = 15_000;
const NOW_PLAYING_REFRESH_MS = 60_000;
const RETRY_FLUSH_INTERVAL_MS = 5 * 60_000;
const MAX_PARALLEL_SCROBBLES = 5;
const SCROBBLE_AFTER_SECONDS = 240;
const MILESTONES = [100, 500, 1_000, 2_500, 5_000, 10_000, 25_000, 50_000];
const STREAK_MILESTONES = [7, 30, 100, 365];

type SessionLike = {
  guildId?: string | null;
  sessionId?: string | null;
  textChannelId?: string | null;
  settings?: { musicLogChannelId?: string | null; minimalMode?: boolean } | null;
  connection?: { channelId?: string | null } | null;
};

type SessionEventPayload = {
  session?: SessionLike | null;
  track?: Record<string, unknown> | null;
  seekRestart?: boolean;
  sessionEnded?: boolean;
  restoredFromPersistentSession?: boolean;
};

type SessionEmitterLike = {
  on: (event: string, listener: (payload?: SessionEventPayload) => void) => unknown;
  off: (event: string, listener: (payload?: SessionEventPayload) => void) => unknown;
};

type VoiceStateStoreLike = {
  getUsersInChannel: (guildId: string, channelId: string) => string[];
  isDeafened?: (userId: string) => boolean;
};

type RestLike = {
  sendMessage?: (channelId: string, payload: MessagePayload) => Promise<unknown>;
};

type GuildConfigsLike = {
  get: (guildId: string) => Promise<{ settings?: { language?: string | null | undefined } } | null>;
};

type CounterLike = { inc: (value?: number, labels?: Record<string, string>) => void };
type GaugeLike = { set: (value: number) => void };

interface ScrobbleMetrics {
  scrobblesTotal?: CounterLike;
  scrobbleFailuresTotal?: CounterLike;
  nowPlayingTotal?: CounterLike;
  accountsLinked?: GaugeLike;
}

export interface ScrobbleTarget {
  service: string;
  label: string;
  accounts: LastFmAccountStore;
  announceMilestones: boolean;
  updateNowPlaying: (secret: string, entry: Omit<LastFmScrobbleEntry, 'timestamp'>) => Promise<void>;
  scrobble: (secret: string, entry: LastFmScrobbleEntry) => Promise<void>;
  isInvalidCredential: (err: unknown) => boolean;
}

export function createLastFmTarget(
  client: LastFmClient,
  accounts: LastFmAccountStore,
  options: { service?: string; label?: string; announceMilestones?: boolean } = {},
): ScrobbleTarget {
  return {
    service: options.service ?? 'lastfm',
    label: options.label ?? 'Last.fm',
    accounts,
    announceMilestones: options.announceMilestones !== false,
    updateNowPlaying: (secret, entry) => client.updateNowPlaying(secret, entry),
    scrobble: async (secret, entry) => {
      await client.scrobble(secret, [entry]);
    },
    isInvalidCredential: (err) => err instanceof LastFmApiError && err.lastfmCode === LASTFM_INVALID_SESSION_CODE,
  };
}

export function createListenBrainzTarget(client: ListenBrainzClient, accounts: LastFmAccountStore): ScrobbleTarget {
  return {
    service: 'listenbrainz',
    label: 'ListenBrainz',
    accounts,
    announceMilestones: false,
    updateNowPlaying: (token, entry) => client.updateNowPlaying(token, entry),
    scrobble: (token, entry) => client.submitListen(token, entry),
    isInvalidCredential: (err) => err instanceof ListenBrainzApiError && err.invalidToken,
  };
}

type ResolvedAccount = { target: ScrobbleTarget; userId: string; secret: string };

interface ScrobbleServiceOptions {
  client?: LastFmClient | null;
  accounts?: LastFmAccountStore | null;
  targets?: ScrobbleTarget[];
  voiceStateStore: VoiceStateStoreLike;
  rest?: RestLike | null;
  guildConfigs?: GuildConfigsLike | null;
  logger?: LoggerLike | undefined;
  metrics?: ScrobbleMetrics | null;
  botUserId?: string | null;
  minDurationSec?: number;
  fallbackLocale?: string | null;
  flushRetries?: boolean;
}

interface ActivePlayback {
  guildId: string;
  channelId: string;
  textChannelId: string | null;
  minimalMode: boolean;
  meta: LastFmTrackMetadata;
  startedAtMs: number;
  lastTickMs: number;
  listenedMs: Map<string, number>;
  nowPlayingSent: Set<string>;
  notified: Set<string>;
}

export class ScrobbleService {
  targets: ScrobbleTarget[];
  voiceStateStore: VoiceStateStoreLike;
  rest: RestLike | null;
  guildConfigs: GuildConfigsLike | null;
  logger: LoggerLike | undefined;
  metrics: ScrobbleMetrics | null;
  botUserId: string | null;
  minDurationSec: number;
  fallbackLocale: string | null;
  flushRetries: boolean;

  private active: Map<string, ActivePlayback>;
  private sessions: SessionEmitterLike | null;
  private listeners: Map<string, (payload?: SessionEventPayload) => void>;
  private tickHandle: NodeJS.Timeout | null;
  private retryHandle: NodeJS.Timeout | null;

  constructor(options: ScrobbleServiceOptions) {
    this.targets = [
      ...(options.client && options.accounts ? [createLastFmTarget(options.client, options.accounts)] : []),
      ...(options.targets ?? []),
    ];
    this.voiceStateStore = options.voiceStateStore;
    this.rest = options.rest ?? null;
    this.guildConfigs = options.guildConfigs ?? null;
    this.logger = options.logger ?? undefined;
    this.metrics = options.metrics ?? null;
    this.botUserId = options.botUserId ? String(options.botUserId) : null;
    this.minDurationSec = options.minDurationSec ?? 30;
    this.fallbackLocale = options.fallbackLocale ?? null;
    this.flushRetries = options.flushRetries !== false;

    this.active = new Map();
    this.sessions = null;
    this.listeners = new Map();
    this.tickHandle = null;
    this.retryHandle = null;
  }

  setBotUserId(botUserId: string | null): void {
    this.botUserId = botUserId ? String(botUserId) : null;
  }

  bind(sessions: SessionEmitterLike): void {
    if (this.sessions) return;
    this.sessions = sessions;

    const onTrackStart = (payload?: SessionEventPayload) => {
      this._onTrackStart(payload).catch((err: unknown) => this._logFailure('track start', err));
    };
    const onTrackEnd = (payload?: SessionEventPayload) => {
      this._onTrackEnd(payload).catch((err: unknown) => this._logFailure('track end', err));
    };
    const onDestroyed = (payload?: SessionEventPayload) => {
      const sessionId = String(payload?.session?.sessionId ?? '').trim();
      if (sessionId) this.active.delete(sessionId);
    };

    this.listeners.set('trackStart', onTrackStart);
    this.listeners.set('trackEnd', onTrackEnd);
    this.listeners.set('destroyed', onDestroyed);

    sessions.on('trackStart', onTrackStart);
    sessions.on('trackEnd', onTrackEnd);
    sessions.on('destroyed', onDestroyed);
  }

  start(): void {
    if (!this.tickHandle) {
      this.tickHandle = setInterval(() => {
        this._tick().catch((err: unknown) => this._logFailure('listener tick', err));
      }, TICK_INTERVAL_MS);
      this.tickHandle.unref?.();
    }

    if (this.flushRetries && !this.retryHandle) {
      this.retryHandle = setInterval(() => {
        this._flushRetries().catch((err: unknown) => this._logFailure('retry flush', err));
      }, RETRY_FLUSH_INTERVAL_MS);
      this.retryHandle.unref?.();
    }

    this._refreshAccountGauge().catch(() => null);
  }

  stop(): void {
    if (this.tickHandle) {
      clearInterval(this.tickHandle);
      this.tickHandle = null;
    }
    if (this.retryHandle) {
      clearInterval(this.retryHandle);
      this.retryHandle = null;
    }

    if (this.sessions) {
      for (const [event, listener] of this.listeners.entries()) {
        this.sessions.off(event, listener);
      }
      this.sessions = null;
    }

    this.listeners.clear();
    this.active.clear();
  }

  async countLinkedListeners(guildId: unknown, channelId: unknown): Promise<number> {
    const listeners = this._listeners(guildId, channelId);
    if (!listeners.length) return 0;

    const accounts = await this._resolveAccounts(listeners);
    return new Set(accounts.map((account) => account.userId)).size;
  }

  async _onTrackStart(payload?: SessionEventPayload): Promise<void> {
    const session = payload?.session ?? null;
    const sessionId = String(session?.sessionId ?? '').trim();
    const guildId = String(session?.guildId ?? '').trim();
    const channelId = String(session?.connection?.channelId ?? '').trim();
    if (!sessionId || !guildId || !channelId) return;

    this.active.delete(sessionId);

    const meta = toLastFmTrack(payload?.track ?? null, { minDurationSec: this.minDurationSec });
    if (!meta) return;

    const now = Date.now();
    const playback: ActivePlayback = {
      guildId,
      channelId,
      textChannelId: session?.settings?.musicLogChannelId ?? session?.textChannelId ?? null,
      minimalMode: session?.settings?.minimalMode === true,
      meta,
      startedAtMs: now,
      lastTickMs: now,
      listenedMs: new Map(),
      nowPlayingSent: new Set(),
      notified: new Set(),
    };

    for (const userId of this._listeners(guildId, channelId)) {
      playback.listenedMs.set(userId, 0);
    }

    this.active.set(sessionId, playback);
    await this._publishNowPlaying(playback, [...playback.listenedMs.keys()]);
  }

  async _onTrackEnd(payload?: SessionEventPayload): Promise<void> {
    const sessionId = String(payload?.session?.sessionId ?? '').trim();
    if (!sessionId) return;

    const playback = this.active.get(sessionId);
    if (!playback) return;
    if (payload?.seekRestart === true || payload?.sessionEnded === true) return;

    this.active.delete(sessionId);
    this._accumulate(playback, Date.now());

    const threshold = Math.min(
      Math.floor(playback.meta.durationSec / 2),
      SCROBBLE_AFTER_SECONDS,
    ) * 1_000;

    const eligible = [...playback.listenedMs.entries()]
      .filter(([, listened]) => listened >= threshold)
      .map(([userId]) => userId);
    if (!eligible.length) return;

    const accounts = await this._resolveAccounts(eligible);
    if (!accounts.length) return;

    const entry: LastFmScrobbleEntry = {
      artist: playback.meta.artist,
      track: playback.meta.track,
      timestamp: Math.floor(playback.startedAtMs / 1_000),
      album: playback.meta.album,
      duration: playback.meta.durationSec,
    };

    await this._runBatched(accounts, async (account) => {
      await this._scrobbleFor(account, entry, playback);
    });
  }

  async _tick(): Promise<void> {
    if (!this.active.size) return;

    const now = Date.now();
    for (const playback of this.active.values()) {
      this._accumulate(playback, now);

      const remaining = playback.meta.durationSec * 1_000 - (now - playback.startedAtMs);
      if (remaining < NOW_PLAYING_REFRESH_MS) continue;

      const fresh = [...playback.listenedMs.keys()].filter((userId) => !playback.nowPlayingSent.has(userId));
      if (fresh.length) {
        await this._publishNowPlaying(playback, fresh);
      }
    }
  }

  _accumulate(playback: ActivePlayback, now: number): void {
    const elapsed = Math.max(0, now - playback.lastTickMs);
    playback.lastTickMs = now;
    if (!elapsed) return;

    for (const userId of this._listeners(playback.guildId, playback.channelId)) {
      playback.listenedMs.set(userId, (playback.listenedMs.get(userId) ?? 0) + elapsed);
    }
  }

  _listeners(guildId: unknown, channelId: unknown): string[] {
    const guild = String(guildId ?? '').trim();
    const channel = String(channelId ?? '').trim();
    if (!guild || !channel) return [];

    return this.voiceStateStore
      .getUsersInChannel(guild, channel)
      .filter((userId) => userId && userId !== this.botUserId)
      .filter((userId) => !this.voiceStateStore.isDeafened?.(userId));
  }

  async _resolveAccounts(userIds: string[]): Promise<ResolvedAccount[]> {
    const resolved: ResolvedAccount[] = [];

    for (const target of this.targets) {
      for (const userId of userIds) {
        const account = await target.accounts.get(userId).catch(() => null);
        if (!account || !account.scrobblingEnabled) continue;

        const secret = await target.accounts.getSessionKey(userId).catch(() => null);
        if (!secret) continue;

        resolved.push({ target, userId, secret });
      }
    }

    return resolved;
  }

  async _publishNowPlaying(playback: ActivePlayback, userIds: string[]): Promise<void> {
    for (const userId of userIds) {
      playback.nowPlayingSent.add(userId);
    }

    const accounts = await this._resolveAccounts(userIds);
    if (!accounts.length) return;

    await this._runBatched(accounts, async ({ target, userId, secret }) => {
      try {
        await target.updateNowPlaying(secret, {
          artist: playback.meta.artist,
          track: playback.meta.track,
          album: playback.meta.album,
          duration: playback.meta.durationSec,
        });
        this.metrics?.nowPlayingTotal?.inc(1, { service: target.service });
      } catch (err: unknown) {
        await this._handleWriteError(target, userId, err, playback);
      }
    });
  }

  async _scrobbleFor(account: ResolvedAccount, entry: LastFmScrobbleEntry, playback: ActivePlayback): Promise<void> {
    const { target, userId, secret } = account;
    try {
      await target.scrobble(secret, entry);
      this.metrics?.scrobblesTotal?.inc(1, { service: target.service });

      const result = await target.accounts.recordScrobble(userId, new Date(playback.startedAtMs));
      if (result && target.announceMilestones) {
        await this._announceMilestone(playback, userId, result.scrobbleCount, result.streakDays, result.streakExtended);
      }
    } catch (err: unknown) {
      this.metrics?.scrobbleFailuresTotal?.inc(1, { service: target.service });
      const handled = await this._handleWriteError(target, userId, err, playback);
      if (!handled) await target.accounts.queueRetry(userId, entry);
    }
  }

  async _handleWriteError(
    target: ScrobbleTarget,
    userId: string,
    err: unknown,
    playback: ActivePlayback | null,
  ): Promise<boolean> {
    if (target.isInvalidCredential(err)) {
      await target.accounts.unlink(userId).catch(() => null);
      this.logger?.info?.('Unlinked scrobble account after rejected credentials', { userId, service: target.service });

      const notifyKey = `${target.service}:${userId}`;
      if (playback && !playback.notified.has(notifyKey)) {
        playback.notified.add(notifyKey);
        const t = await this._translator(playback.guildId);
        await this._say(playback, t('scrobble.sessionExpired', { user: `<@${userId}>`, service: target.label }));
      }
      return true;
    }

    this.logger?.debug?.('Scrobble write failed', {
      userId,
      service: target.service,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }

  async _announceMilestone(
    playback: ActivePlayback,
    userId: string,
    scrobbleCount: number,
    streakDays: number,
    streakExtended: boolean,
  ): Promise<void> {
    if (playback.minimalMode) return;

    const hitCount = MILESTONES.includes(scrobbleCount);
    const hitStreak = streakExtended && STREAK_MILESTONES.includes(streakDays);
    if (!hitCount && !hitStreak) return;

    const t = await this._translator(playback.guildId);
    const text = hitCount
      ? t('lastfm.milestoneScrobbles', { user: `<@${userId}>`, count: scrobbleCount.toLocaleString(t.locale) })
      : t('lastfm.milestoneStreak', { user: `<@${userId}>`, count: streakDays });

    await this._say(playback, text);
  }

  async _say(playback: ActivePlayback, content: string): Promise<void> {
    if (!playback.textChannelId || !this.rest?.sendMessage) return;

    await this.rest.sendMessage(playback.textChannelId, {
      content,
      allowed_mentions: { parse: [], users: [], roles: [], replied_user: false },
      flags: SUPPRESS_NOTIFICATIONS_FLAG,
    }).catch(() => null);
  }

  async _translator(guildId: string) {
    let guildLocale: string | null = null;
    if (this.guildConfigs) {
      const config = await this.guildConfigs.get(guildId).catch(() => null);
      guildLocale = config?.settings?.language ?? null;
    }

    const locale: Locale = resolveLocale({ guildLocale, fallbackLocale: this.fallbackLocale });
    return createTranslator(locale);
  }

  async _flushRetries(): Promise<void> {
    for (const target of this.targets) {
      await this._flushTargetRetries(target);
    }
  }

  async _flushTargetRetries(target: ScrobbleTarget): Promise<void> {
    const due = await target.accounts.listDueRetries(50);
    if (!due.length) return;

    for (const retry of due) {
      const secret = await target.accounts.getSessionKey(retry.userId).catch(() => null);
      if (!secret) {
        await target.accounts.resolveRetry(retry, true);
        continue;
      }

      try {
        await target.scrobble(secret, retry.entry);
        this.metrics?.scrobblesTotal?.inc(1, { service: target.service });
        await target.accounts.recordScrobble(retry.userId, new Date(retry.entry.timestamp * 1_000));
        await target.accounts.resolveRetry(retry, true);
      } catch (err: unknown) {
        const handled = await this._handleWriteError(target, retry.userId, err, null);
        await target.accounts.resolveRetry(retry, handled);
      }
    }
  }

  async _refreshAccountGauge(): Promise<void> {
    if (!this.metrics?.accountsLinked) return;
    const lastfm = this.targets.find((target) => target.service === 'lastfm');
    if (!lastfm) return;
    const count = await lastfm.accounts.countLinked().catch(() => 0);
    this.metrics.accountsLinked.set(count);
  }

  async _runBatched<T>(items: T[], worker: (item: T) => Promise<void>): Promise<void> {
    for (let index = 0; index < items.length; index += MAX_PARALLEL_SCROBBLES) {
      const slice = items.slice(index, index + MAX_PARALLEL_SCROBBLES);
      await Promise.all(slice.map((item) => worker(item).catch(() => undefined)));
    }
  }

  _logFailure(stage: string, err: unknown): void {
    this.logger?.warn?.('Scrobble service error', {
      stage,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
