import { createTranslator, resolveLocale } from '../../i18n/index.ts';
import type { LoggerLike, MessagePayload } from '../../types/core.ts';
import { SUPPRESS_NOTIFICATIONS_FLAG } from '../messageFormatter.ts';
import { maskedLink, subtext } from '../fluxerMarkdown.ts';

const MAX_TRACKED_USERS = 20_000;

type SessionLike = {
  guildId?: string | null;
  textChannelId?: string | null;
  settings?: { musicLogChannelId?: string | null; minimalMode?: boolean } | null;
};

type TrackEndPayload = {
  session?: SessionLike | null;
  track?: { requestedBy?: unknown } | null;
  skipped?: boolean;
  seekRestart?: boolean;
};

type SessionEmitterLike = {
  on: (event: string, listener: (payload?: TrackEndPayload) => void) => unknown;
  off: (event: string, listener: (payload?: TrackEndPayload) => void) => unknown;
};

type ReminderDoc = { userId: string; remindedAt: Date };

interface ReminderCollectionLike {
  createIndex?: (index: Record<string, number>, options?: Record<string, unknown>) => Promise<unknown> | unknown;
  updateOne: (
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options?: Record<string, unknown>,
  ) => Promise<unknown>;
}

interface VoteReminderServiceOptions {
  collection: ReminderCollectionLike;
  voteUrl: string;
  afterTracks: number;
  hasVoted: (userId: string) => boolean;
  rest?: { sendMessage?: (channelId: string, payload: MessagePayload) => Promise<unknown> } | null;
  guildConfigs?: { get: (guildId: string) => Promise<{ settings?: { language?: string | null | undefined } } | null> } | null;
  botUserId?: string | null;
  fallbackLocale?: string | null;
  logger?: LoggerLike | undefined;
}

export class VoteReminderService {
  collection: ReminderCollectionLike;
  voteUrl: string;
  afterTracks: number;
  hasVoted: (userId: string) => boolean;
  rest: VoteReminderServiceOptions['rest'];
  guildConfigs: VoteReminderServiceOptions['guildConfigs'];
  botUserId: string | null;
  fallbackLocale: string | null;
  logger: LoggerLike | undefined;

  private completed: Map<string, number>;
  private sessions: SessionEmitterLike | null;
  private listener: ((payload?: TrackEndPayload) => void) | null;

  constructor(options: VoteReminderServiceOptions) {
    this.collection = options.collection;
    this.voteUrl = options.voteUrl;
    this.afterTracks = Math.max(1, options.afterTracks);
    this.hasVoted = options.hasVoted;
    this.rest = options.rest ?? null;
    this.guildConfigs = options.guildConfigs ?? null;
    this.botUserId = options.botUserId ? String(options.botUserId) : null;
    this.fallbackLocale = options.fallbackLocale ?? null;
    this.logger = options.logger ?? undefined;
    this.completed = new Map();
    this.sessions = null;
    this.listener = null;
  }

  async init(): Promise<void> {
    await this.collection.createIndex?.({ userId: 1 }, { unique: true });
  }

  setBotUserId(botUserId: string | null): void {
    this.botUserId = botUserId ? String(botUserId) : null;
  }

  bind(sessions: SessionEmitterLike): void {
    if (this.sessions) return;
    this.sessions = sessions;
    this.listener = (payload?: TrackEndPayload) => {
      this._onTrackEnd(payload).catch((err: unknown) => {
        this.logger?.warn?.('Vote reminder failed', { error: err instanceof Error ? err.message : String(err) });
      });
    };
    sessions.on('trackEnd', this.listener);
  }

  stop(): void {
    if (this.sessions && this.listener) this.sessions.off('trackEnd', this.listener);
    this.sessions = null;
    this.listener = null;
    this.completed.clear();
  }

  async _onTrackEnd(payload?: TrackEndPayload): Promise<void> {
    if (!payload || payload.skipped === true || payload.seekRestart === true) return;

    const userId = String(payload.track?.requestedBy ?? '').trim();
    if (!/^\d{6,}$/.test(userId) || userId === this.botUserId) return;

    const count = (this.completed.get(userId) ?? 0) + 1;
    this.completed.delete(userId);
    this.completed.set(userId, count);
    this._trimTracked();
    if (count !== this.afterTracks) return;

    const session = payload.session ?? null;
    const guildId = String(session?.guildId ?? '').trim();
    const channelId = String(session?.settings?.musicLogChannelId ?? session?.textChannelId ?? '').trim();
    if (!guildId || !channelId || session?.settings?.minimalMode === true) return;
    if (this.hasVoted(userId)) return;
    if (!this.rest?.sendMessage) return;

    const claimed = await this._claim(userId);
    if (!claimed) return;

    const t = await this._translator(guildId);
    await this.rest.sendMessage(channelId, {
      content: [
        t('vote.reminder', { user: `<@${userId}>`, link: maskedLink(t('vote.reminderLink'), this.voteUrl) }),
        subtext(t('vote.reminderOnce')),
      ].join('\n'),
      allowed_mentions: { parse: [], users: [], roles: [], replied_user: false },
      flags: SUPPRESS_NOTIFICATIONS_FLAG,
    });
  }

  async _claim(userId: string): Promise<boolean> {
    const result = await this.collection.updateOne(
      { userId },
      { $setOnInsert: { userId, remindedAt: new Date() } satisfies ReminderDoc },
      { upsert: true },
    );
    return Number((result as { upsertedCount?: number } | null)?.upsertedCount ?? 0) > 0;
  }

  async _translator(guildId: string) {
    const config = this.guildConfigs ? await this.guildConfigs.get(guildId).catch(() => null) : null;
    return createTranslator(resolveLocale({
      guildLocale: config?.settings?.language ?? null,
      fallbackLocale: this.fallbackLocale,
    }));
  }

  _trimTracked(): void {
    while (this.completed.size > MAX_TRACKED_USERS) {
      const oldest = this.completed.keys().next().value as string | undefined;
      if (!oldest) break;
      this.completed.delete(oldest);
    }
  }
}
