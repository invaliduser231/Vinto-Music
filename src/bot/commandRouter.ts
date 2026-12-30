import { ValidationError } from '../core/errors.ts';
import { createTranslator, DEFAULT_LOCALE, resolveLocale, type Locale } from '../i18n/index.ts';
import { resolveLimits } from './services/votePerks.ts';
import { parseCommand } from '../utils/commandParser.ts';
import { postWebhookEvent, type WebhookFeedTrack } from './webhookFeed.ts';
import { buildFinalNowPlayingPayload, type NowPlayingMessageRecord } from './nowPlayingFinal.ts';
import { findFallbackAutoplayTrack, type AutoplayTrackLike } from './autoplayFallback.ts';
import { buildEmbed, makeResponder, sourceColor, SUPPRESS_NOTIFICATIONS_FLAG } from './messageFormatter.ts';
import { escapeMarkdown, maskedLink, subtext } from './fluxerMarkdown.ts';
import { buildCardDetails, buildNowPlayingCardFile, isCardEnabled, type CardTrack } from './cards/cardService.ts';
import { buildNowPlayingDetails, buildTrackAuthor, cleanTrackTitle } from './commands/helpers/formatting.ts';
import { SUPPORT_SERVER_URL } from './commands/helpers/constants.ts';
import { warnAboutMissingTextPermissions } from './commands/helpers/context.ts';
import { CommandRegistry } from './commandRegistry.ts';
import { registerCommands } from './commands/index.ts';
import { suggestCommand } from './commandSuggestions.ts';
import { CommandRateLimiter } from './services/commandRateLimiter.ts';
import {
  buildCommandReplyOptions,
  isDirectBotMention,
  isLeftEmoji,
  isRightEmoji,
  normalizeEmojiName,
  parseDirectMessageToken,
  parseMentionCommand,
  parseSearchPickIndex,
  SEND_PERMISSION_PREFLIGHT_BYPASS,
} from './commandRouterUtils.ts';
import { blockedStageChannel, isStageControlledCommand } from './stageAccess.ts';
import { NowPlayingThreads } from './nowPlayingThreads.ts';
import type { PlayLogStore } from './services/playLogStore.ts';
import type { StabilityReport } from './services/stabilityReport.ts';
import {
  applySearchReactionSelection,
  clearReactionControls,
  expireSearchSelection,
  gatewayReactionOptions,
  PAGINATION_EMOJIS,
  PAGINATION_IDLE_MS,
  searchPickEmojis,
  registerHelpPagination,
  registerSearchReactionSelection,
  runWeeklyRecapSweep,
  safeReply,
  sendPaginated,
} from './commandRouterOperations.ts';
import type { BivariantCallback, CommandDefinition, MessagePayload, ReplyOptions, ResponderEmbedOptions, LoggerLike } from '../types/core.ts';
import type { LastFmBundle, ScrobbleAccountsBundle } from './commands/helpers/types.ts';
import { toLastFmTrack, trackIdentity } from '../integrations/lastfm/trackMetadata.ts';
import { evaluateMirrorCandidate, normalizeMirrorText } from '../player/musicPlayer/mirrorMatch.ts';
import type { ShardTotals } from './services/shardRegistry.ts';
import type { AnalyticsRecorder, CommandRecord } from '../analytics/analyticsRecorder.ts';
import type { AdminControls } from '../monitoring/admin/adminControls.ts';

type RouterContextOptions = {
  prefix?: string;
  hasVoted?: boolean;
  guildConfig?: { prefix?: string; settings?: { minimalMode?: boolean; language?: string | null; commandChannelIds?: string[] } } | null;
  locale?: Locale;
};

type RouterConfig = {
  prefix: string;
  maxPlaylistTracks?: number | null;
  searchResultLimit?: number;
  playCommandCooldownMs?: number;
  maxFavoritesPerUser?: number;
  allowDefaultPrefixFallback?: boolean;
  commandRateLimitEnabled?: boolean;
  commandUserWindowMs?: number;
  commandUserMax?: number;
  commandGuildWindowMs?: number;
  commandGuildMax?: number;
  commandRateLimitBypass?: string[];
  enableEmbeds?: boolean;
  sessionIdleMs: number;
  searchPickTimeoutMs?: number;
  [key: string]: unknown;
};

type GuildConfigResolver = {
  get: (guildId: string) => Promise<{ prefix?: string; settings?: { minimalMode?: boolean; language?: string | null; commandChannelIds?: string[]; nowPlayingCard?: string | null } } | null>;
};

type RouterRest = {
  sendTyping: (channelId: string) => Promise<unknown>;
  startThread?: (channelId: string, body: { name: string; type: number; auto_archive_duration?: number }) => Promise<unknown>;
  modifyThread?: (threadId: string, body: { archived?: boolean }) => Promise<unknown>;
  getVoiceState?: (guildId: string, userId: string) => Promise<unknown>;
  editMessage: (channelId: string, messageId: string, payload: MessagePayload) => Promise<unknown>;
  addReactionToMessage?: (channelId: string, messageId: string, emoji: string, options?: { sessionId?: string }) => Promise<unknown>;
  removeUserReactionFromMessage?: (channelId: string, messageId: string, emoji: string, userId: string, options?: { sessionId?: string }) => Promise<unknown>;
  removeOwnReaction?: (channelId: string, messageId: string, emoji: string, options?: { sessionId?: string }) => Promise<unknown>;
  removeAllReactions?: (channelId: string, messageId: string) => Promise<unknown>;
  sendMessage: (channelId: string, payload: MessagePayload) => Promise<unknown>;
  deleteMessage?: (channelId: string, messageId: string) => Promise<unknown>;
  sendFile?: (
    channelId: string,
    file: { filename: string; contentType: string; data: Uint8Array; description?: string | null },
    payload?: MessagePayload,
  ) => Promise<unknown>;
  listCurrentUserGuilds?: (options?: { limit?: number; after?: string | null }) => Promise<unknown>;
};

type SessionLookup = {
  guildId?: string | null;
  sessionId?: string | null;
  textChannelId?: string | null;
  activeVoiceChannelId?: string | null;
  settings?: {
    musicLogChannelId?: string | null;
    stayInVoiceEnabled?: boolean;
    earrapeProtectionEnabled?: boolean;
    normalizeEnabled?: boolean;
    stageRadioEnabled?: boolean;
    nowPlayingThreadEnabled?: boolean;
    channelBitrateEnabled?: boolean;
    minimalMode?: boolean;
    dedupeEnabled?: boolean;
    voteSkipRatio?: number;
    voteSkipMinVotes?: number;
    autoplayEnabled?: boolean;
  };
  connection?: {
    channelId?: string | null;
  };
  player?: {
    playing?: boolean;
    currentTrack?: unknown;
    pendingTracks?: unknown[];
    historyTracks?: unknown[];
    previewTracks?: BivariantCallback<[string, { requestedBy?: string | null; limit?: number }], Promise<unknown[]>>;
    searchCandidates?: BivariantCallback<[string, number?, { requestedBy?: string | null }?], Promise<unknown[]>>;
    getProgressSeconds?: () => number;
    createTrackFromData?: (track: unknown, requestedBy?: string | null) => unknown;
    enqueueResolvedTracks?: (tracks: unknown[], options?: Record<string, unknown>) => unknown[];
    play?: () => Promise<unknown>;
  };
};

type SessionManagerLike = {
  has: (guildId: string, selector?: Record<string, unknown>) => boolean;
  bindTextChannel: (guildId: string, channelId: string, selector?: Record<string, unknown>) => unknown;
  get: (guildId: string, selector?: Record<string, unknown>) => SessionLookup | null;
  destroy: (guildId: string, reason?: string, selector?: Record<string, unknown>) => Promise<unknown>;
  on: (event: string, handler: BivariantCallback<unknown[], void | Promise<void>>) => unknown;
  sessions: Map<string, SessionLookup>;
};

type RouterMessage = Record<string, unknown> & {
  content?: string;
  channel_id?: string;
  guild_id?: string;
  user_id?: string;
  author?: { id?: string; bot?: boolean } | null;
  member?: { user?: { id?: string } | null; roles?: unknown[] } | null;
};

type RouterReactionPayload = Record<string, unknown> & {
  guild_id?: string;
  guildId?: string;
  channel_id?: string;
  channelId?: string;
  message_id?: string;
  messageId?: string;
  user_id?: string;
  userId?: string;
  emoji?: { name?: string | null } | null;
  emoji_name?: string | null;
  reaction?: string | null;
  member?: { user?: { id?: string } | null } | null;
};

type SessionEventPayload = {
  session?: SessionLookup | null;
  track?: { title?: string; url?: string | null; duration?: string; requestedBy?: string | null; source?: string | null; metadataDeferred?: boolean } | null;
  error?: { message?: string | null } | null;
  reason?: string | null;
  seekRestart?: boolean;
  skipped?: boolean;
  sessionEnded?: boolean;
  restoredFromPersistentSession?: boolean;
};

type VoiceStateStoreLike = {
  resolveMemberVoiceChannel?: (message: Record<string, unknown>) => string | null;
  countUsersInChannel: (guildId: string, channelId: string, excludedUserIds?: string[]) => number;
  resolveStageAudienceMember?: (message: Record<string, unknown>, rest: { getVoiceState?: (guildId: string, userId: string) => Promise<unknown> } | null | undefined) => Promise<string | null>;
  guildHasStageChannel?: (guildId: string) => boolean;
  isStageAudience?: (guildId: string, userId: string) => boolean;
  stageAudienceChannel?: (guildId: string, userId: string) => string | null;
  lookupVoiceChannel?: (guildId: string, userId: string, rest: { getVoiceState?: (guildId: string, userId: string) => Promise<unknown> } | null | undefined) => Promise<string | null>;
};

type LibraryLike = {
  recordUserSignal?: (guildId: string, userId: string, signal: string, track?: unknown) => Promise<unknown>;
  appendGuildHistory?: (guildId: string, track: unknown) => Promise<unknown>;
  getGuildFeatureConfig?: (guildId: string) => Promise<{ webhookUrl?: string | null; recapChannelId?: string | null; queueGuard?: unknown } | null>;
  buildGuildRecap?: (guildId: string, days?: number) => Promise<{ playCount: number; topTracks: Array<{ title: string; plays: number }>; topRequesters: Array<{ userId: string; plays: number }> } | null>;
  getRecapState?: (guildId: string) => Promise<{ lastWeeklyRecapAt?: string | Date | null } | null>;
  markRecapSent?: (guildId: string, sentAt?: Date) => Promise<unknown>;
};

type PermissionServiceLike = {
  canBotSendMessages: (guildId: string, channelId: string) => Promise<boolean | null>;
  canBotJoinAndSpeak?: (guildId: string, channelId: string) => Promise<boolean | null>;
  canBotMoveMembers?: (guildId: string, channelId: string) => Promise<boolean | null>;
  canMemberModerateStage?: (
    guildId: string,
    channelId: string,
    userId: string,
    roleIds?: readonly string[] | null,
  ) => Promise<boolean | null>;
  canBotStartThreads?: (guildId: string, channelId: string) => Promise<boolean | null>;
};

type MetricsLike = {
  commandsTotal?: {
    inc?: (value?: number, labels?: Record<string, string>) => void;
  };
};

type ErrorReporterLike = {
  captureException?: (error: unknown, context?: Record<string, unknown>) => void;
};

type HelpPaginationState = {
  channelId: string;
  messageId: string;
  pages: MessagePayload[];
  index: number;
  updatedAt: number;
};

type SearchReactionState = {
  guildId: string;
  channelId: string;
  messageId: string;
  userId: string;
  tracks: unknown[];
  expiresAt: number;
  expiredPayload?: MessagePayload | null;
};

const AUTOPLAY_RESOLVE_CANDIDATES = 8;
const COMMAND_CHANNEL_EXEMPT = new Set(['musicchannel', 'settings', 'prefix', 'language']);
const COMMAND_CHANNEL_NOTICE_COOLDOWN_MS = 30_000;
const COMMAND_CHANNEL_NOTICE_LIFETIME_MS = 10_000;
const DEGRADED_NOTICE_INTERVAL_MS = 10 * 60_000;
const SUGGESTION_INTERVAL_MS = 20_000;
const WEEKLY_SWEEP_START_DELAY_MS = 2 * 60_000;
const AUTOPLAY_RESOLVE_TIMEOUT_MS = 3000;
const DEFERRED_TRACK_START_MESSAGE_GRACE_MS = 1200;
const PAGER_REMOVAL_ECHO_MS = 10_000;

function delay(ms: number) {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

type RouterLogger = LoggerLike;

type CommandRouterOptions = {
  config: RouterConfig;
  logger?: RouterLogger;
  rest: RouterRest;
  gateway: Record<string, unknown>;
  sessions: SessionManagerLike;
  guildConfigs?: GuildConfigResolver | null;
  voiceStateStore: VoiceStateStoreLike;
  lyrics: unknown;
  library?: LibraryLike | null;
  permissionService?: PermissionServiceLike | null;
  guildStateCache?: unknown;
  shardTotals?: (() => Promise<ShardTotals | null>) | null;
  botUserId?: string | null;
  startedAt?: number | Date | null;
  metrics?: MetricsLike | null;
  errorReporter?: ErrorReporterLike | null;
  commandRateLimiter?: CommandRateLimiter | null;
  voteService?: { hasVoted: (userId: string) => boolean } | null;
  lastfm?: LastFmBundle | null;
  scrobbleAccounts?: ScrobbleAccountsBundle | null;
  playLog?: PlayLogStore | null;
  stability?: StabilityReport | null;
  botAvatarUrl?: string | null;
};

function plainTrackSummary(track: Record<string, unknown> | null | undefined): string {
  const title = String(track?.title ?? '').trim() || 'Unknown title';
  const duration = String(track?.duration ?? '').trim() || 'Unknown';
  const requester = String(track?.requestedBy ?? '').trim();
  return `${title} (${duration})${requester ? ` by <@${requester}>` : ''}`;
}

export class CommandRouter {
  config: RouterConfig;
  logger: RouterLogger | undefined;
  rest: RouterRest;
  gateway: Record<string, unknown>;
  sessions: SessionManagerLike;
  guildConfigs: GuildConfigResolver | null;
  voiceStateStore: VoiceStateStoreLike;
  lyrics: unknown;
  library: LibraryLike | null;
  permissionService: PermissionServiceLike | null;
  guildStateCache: unknown;
  shardTotals: (() => Promise<ShardTotals | null>) | null;
  botUserId: string | null;
  botAvatarUrl: string | null;
  startedAt: number | Date | null | undefined;
  metrics: MetricsLike | null;
  analytics: Pick<AnalyticsRecorder, 'recordCommand'> | null;
  adminControls: Pick<AdminControls, 'isGuildBlocked' | 'isUserBlocked' | 'maintenance'> | null;
  adminUserIds: Set<string>;
  errorReporter: ErrorReporterLike | null;
  guildOpLocks: Map<string, number>;
  helpPaginations: Map<string, HelpPaginationState>;
  removedPagerReactions: Map<string, number>;
  searchReactionSelections: Map<string, SearchReactionState>;
  degradedNoticeAt: Map<string, number>;
  suggestionAt: Map<string, number>;
  nowPlayingThreads: NowPlayingThreads;
  nowPlayingMessages: Map<string, NowPlayingMessageRecord>;
  sessionEndMessages: Map<string, NowPlayingMessageRecord>;
  channelLastMessageIds: Map<string, string>;
  restartingTrackUrls: Map<string, string>;
  commandChannelNotices: Map<string, number>;
  lastPlayedTracks: Map<string, Record<string, unknown>>;
  autoplaySeeds: Map<string, { artist: string; track: string; playedIdentity: string }>;
  weeklySweepHandle: NodeJS.Timeout | null;
  ephemeralCleanupHandle: NodeJS.Timeout | null;
  commandRateLimiter: CommandRateLimiter;
  voteService: { hasVoted: (userId: string) => boolean } | null;
  lastfm: LastFmBundle | null;
  scrobbleAccounts: ScrobbleAccountsBundle | null;
  playLog: PlayLogStore | null;
  stability: StabilityReport | null;
  responder: ReturnType<typeof makeResponder>;
  registry: CommandRegistry;
  constructor(options: CommandRouterOptions) {
    this.config = options.config;
    this.logger = options.logger;
    this.rest = options.rest;
    this.gateway = options.gateway;
    this.sessions = options.sessions;
    this.guildConfigs = options.guildConfigs ?? null;
    this.voiceStateStore = options.voiceStateStore;
    this.lyrics = options.lyrics;
    this.library = options.library ?? null;
    this.permissionService = options.permissionService ?? null;
    this.guildStateCache = options.guildStateCache ?? null;
    this.shardTotals = options.shardTotals ?? null;
    this.botUserId = options.botUserId ?? null;
    this.botAvatarUrl = options.botAvatarUrl ?? null;
    this.startedAt = options.startedAt;
    this.metrics = options.metrics ?? null;
    this.analytics = null;
    this.adminControls = null;
    this.adminUserIds = new Set();
    this.errorReporter = options.errorReporter ?? null;
    this.guildOpLocks = new Map();
    this.helpPaginations = new Map();
    this.removedPagerReactions = new Map();
    this.searchReactionSelections = new Map();
    this.degradedNoticeAt = new Map();
    this.suggestionAt = new Map();
    this.nowPlayingThreads = new NowPlayingThreads(this.rest, this.permissionService, this.logger);
    this.nowPlayingMessages = new Map();
    this.sessionEndMessages = new Map();
    this.channelLastMessageIds = new Map();
    this.restartingTrackUrls = new Map();
    this.commandChannelNotices = new Map();
    this.lastPlayedTracks = new Map();
    this.autoplaySeeds = new Map();
    this.weeklySweepHandle = null;
    this.ephemeralCleanupHandle = null;
    const rateLimiterOptions = {
      ...(this.logger?.child ? { logger: this.logger.child('rate-limit') } : {}),
      ...(this.config.commandRateLimitEnabled !== undefined ? { enabled: this.config.commandRateLimitEnabled } : {}),
      ...(this.config.commandUserWindowMs !== undefined ? { userWindowMs: this.config.commandUserWindowMs } : {}),
      ...(this.config.commandUserMax !== undefined ? { userMaxCommands: this.config.commandUserMax } : {}),
      ...(this.config.commandGuildWindowMs !== undefined ? { guildWindowMs: this.config.commandGuildWindowMs } : {}),
      ...(this.config.commandGuildMax !== undefined ? { guildMaxCommands: this.config.commandGuildMax } : {}),
      ...(this.config.commandRateLimitBypass !== undefined ? { bypassCommands: this.config.commandRateLimitBypass } : {}),
    };
    this.commandRateLimiter = options.commandRateLimiter ?? new CommandRateLimiter(rateLimiterOptions);
    this.voteService = options.voteService ?? null;
    this.lastfm = options.lastfm ?? null;
    this.scrobbleAccounts = options.scrobbleAccounts ?? null;
    this.playLog = options.playLog ?? null;
    this.stability = options.stability ?? null;

    this.responder = makeResponder(this.rest, this.config.enableEmbeds !== undefined
      ? { enableEmbeds: this.config.enableEmbeds }
      : {});

    this.registry = new CommandRegistry();
    registerCommands(this.registry);

    this._bindSessionEvents();
    this._startBackgroundTasks();
  }

  setBotUserId(botUserId: string | null | undefined) {
    this.botUserId = botUserId ? String(botUserId) : null;
  }

  async handleMessage(message: RouterMessage) {
    const content = String(message?.content ?? '');
    const channelId = String(message?.channel_id ?? '').trim();
    this._noteChannelMessage(channelId, message?.id);
    if (!content || !channelId) return;
    if (message.author?.bot) return;

    const guildId = message.guild_id ?? null;
    const guildConfig = await this._resolveGuildConfig(guildId);
    const configuredPrefix = guildConfig?.prefix ?? this.config.prefix;
    const fallbackPrefix = this.config.prefix;
    if (isDirectBotMention(content, this.botUserId)) {
      const mentionLocale = await this._resolveLocale(
        message.author?.id ?? message.user_id ?? message.member?.user?.id ?? null,
        guildConfig
      );
      await this._safeReply(
        channelId,
        'info',
        createTranslator(mentionLocale)('mention.help', { command: `${configuredPrefix}help` }),
        undefined,
        undefined
      );
      return;
    }

    let parsed = parseCommand(content, configuredPrefix);
    let prefixKind: CommandRecord['prefixKind'] = configuredPrefix === fallbackPrefix ? 'default' : 'custom';
    if (!parsed && this.config.allowDefaultPrefixFallback && configuredPrefix !== fallbackPrefix) {
      parsed = parseCommand(content, fallbackPrefix);
      prefixKind = 'default';
    }
    if (!parsed) {
      parsed = parseMentionCommand(content, this.botUserId);
      prefixKind = 'mention';
    }
    if (!parsed && !guildId) {
      parsed = parseDirectMessageToken(content);
      prefixKind = 'dm';
    }
    if (!parsed) return;

    const commandStartedAt = Date.now();
    const commandAuthorId = message.author?.id ?? message.user_id ?? message.member?.user?.id ?? null;
    let commandLocale: string | null = null;
    const countCommand = (name: string, outcome: string, error: unknown = null, suggestion: string | null = null) => {
      this.metrics?.commandsTotal?.inc?.(1, { command: name, outcome });
      this.analytics?.recordCommand({
        command: name,
        alias: name === 'unknown' ? suggestion : parsed.name,
        outcome,
        guildId,
        userId: commandAuthorId,
        args: name === 'unknown' ? null : parsed.args,
        durationMs: Date.now() - commandStartedAt,
        locale: commandLocale,
        prefixKind,
        error,
      });
    };

    const command = this.registry.resolve(parsed.name);
    if (!command) {
      const suggestion = guildId ? suggestCommand(this.registry, parsed.name) : null;
      countCommand('unknown', 'unknown', null, suggestion);
      if (guildId && suggestion) {
        await this._offerSuggestion(message, guildId, channelId, guildConfig, `${configuredPrefix}${suggestion}`);
      }
      return;
    }
    if (guildId && this._isBotTimedOut(guildId)) {
      countCommand(command.name, 'bot_timed_out');
      return;
    }
    if (this.adminControls?.isUserBlocked(commandAuthorId) || (guildId && this.adminControls?.isGuildBlocked(guildId))) {
      countCommand(command.name, 'blocked');
      return;
    }
    const maintenance = this.adminControls?.maintenance;
    if (maintenance?.enabled && !this.adminUserIds.has(String(commandAuthorId ?? ''))) {
      countCommand(command.name, 'maintenance');
      await this._safeReply(channelId, 'warning', maintenance.message || 'Vinto is under maintenance right now. Please try again later.', undefined, undefined);
      return;
    }

    const locale = await this._resolveLocale(
      message.author?.id ?? message.user_id ?? message.member?.user?.id ?? null,
      guildConfig
    );
    commandLocale = locale ?? null;

    const authorId = message.author?.id ?? message.user_id ?? message.member?.user?.id ?? null;
    await this.voiceStateStore.resolveStageAudienceMember?.(message, this.rest).catch(() => null);
    const context = this._buildContext(message, parsed, command, {
      prefix: configuredPrefix,
      guildConfig,
      locale,
      hasVoted: authorId ? Boolean(this.voteService?.hasVoted(authorId)) : false,
    });
    if (context.guildId && this._isOutsideCommandChannels(guildConfig, channelId, command.name)) {
      countCommand(command.name, 'wrong_channel');
      await this._redirectToCommandChannels(message, channelId, guildConfig?.settings?.commandChannelIds ?? [], context.t);
      return;
    }

    try {
      if (
        context.guildId
        && this.permissionService
        && !SEND_PERMISSION_PREFLIGHT_BYPASS.has(String(command.name ?? '').toLowerCase())
      ) {
        const canSend = await this.permissionService.canBotSendMessages(context.guildId, context.channelId);
        if (canSend === false) {
          this.logger?.warn?.('Bot lacks send permission in command channel', {
            guildId: context.guildId,
            channelId: context.channelId,
            command: command.name,
          });
          countCommand(command.name, 'blocked_bot_send_perm');
          return;
        }
      }

      const rateCheck = this.commandRateLimiter.consume({
        guildId: context.guildId,
        userId: context.authorId,
        commandName: command.name,
      });
      if (!rateCheck.allowed) {
        const retrySec = Math.max(0.1, (rateCheck.retryAfterMs ?? 1_000) / 1000).toFixed(1);
        throw new ValidationError(context.t('errors.rateLimit', { scope: String(rateCheck.scope), seconds: retrySec }));
      }

      const commandName = String(command.name ?? '').trim();
      if (!command.execute || !commandName) {
        throw new ValidationError(context.t('errors.notExecutable', { command: String(command.name) }));
      }
      if (isStageControlledCommand(String(command.name ?? ''), parsed.args)) {
        const stageChannelId = await blockedStageChannel({
          guildId: context.guildId,
          userId: context.authorId,
          roleIds: Array.isArray(message.member?.roles) ? message.member.roles.map((roleId) => String(roleId)) : null,
          voiceStateStore: this.voiceStateStore,
          permissionService: this.permissionService,
          rest: this.rest,
        });
        if (stageChannelId) {
          countCommand(String(command.name), 'stage_audience');
          await context.reply.warning([
            context.t('stage.audienceNoControl', { channel: `<#${stageChannelId}>` }),
            subtext(context.t('stage.audienceNoControlHint')),
          ].join('\n'));
          return;
        }
      }

      this._noticeDegradedGuild(context);
      await command.execute(context);
      countCommand(commandName, 'success');
      void warnAboutMissingTextPermissions(context, 'EMBED_LINKS');
    } catch (err) {
      const commandName = String(command.name ?? '').trim() || 'unknown';
      if (err instanceof ValidationError) {
        countCommand(commandName, 'validation_error', err);
        const localized = err.translationKey
          ? context.t.optional(err.translationKey, err.translationParams ?? undefined)
          : null;
        const hint = subtext(err.hint);
        await context.reply.warning(hint ? `${localized ?? err.message}\n${hint}` : (localized ?? err.message));
        return;
      }

      countCommand(commandName, 'internal_error', err);
      this.logger?.error?.('Command execution failed', {
        command: commandName,
        guildId: context.guildId,
        channelId: context.channelId,
        error: err instanceof Error ? err.message : String(err),
      });
      this.errorReporter?.captureException?.(err, {
        source: 'command_router',
        command: commandName,
        guildId: context.guildId,
        channelId: context.channelId,
      });

      const support = maskedLink(context.t('support.community'), SUPPORT_SERVER_URL);
      await context.reply.error([
        context.t('errors.unexpectedCommand', { command: `\`${context.prefix}${commandName}\`` }),
        subtext(context.t('errors.unexpectedHint', { support })),
      ].join('\n'));
    }
  }

  async handleReactionAdd(payload: RouterReactionPayload) {
    const guildId = payload?.guild_id ?? payload?.guildId ?? null;
    const channelId = payload?.channel_id ?? payload?.channelId ?? null;
    const messageId = payload?.message_id ?? payload?.messageId ?? null;
    const userId = payload?.user_id ?? payload?.userId ?? payload?.member?.user?.id ?? null;
    if (!guildId || !channelId || !messageId || !userId) return;
    if (this.botUserId && String(userId) === String(this.botUserId)) return;

    const emoji = normalizeEmojiName(payload);
    const pageState = this.helpPaginations.get(String(messageId));
    if (pageState) {
      const direction = isLeftEmoji(emoji) ? -1 : (isRightEmoji(emoji) ? 1 : 0);
      if (direction !== 0) {
        const reactionEmoji = direction < 0 ? '\u2B05\uFE0F' : '\u27A1\uFE0F';
        const removed = this.rest.removeUserReactionFromMessage
          ? await this.rest.removeUserReactionFromMessage(String(channelId), String(messageId), reactionEmoji, String(userId), gatewayReactionOptions(this)).then(() => true, () => false)
          : false;
        if (removed) this.removedPagerReactions.set(this._pagerReactionKey(String(messageId), String(userId), direction), Date.now());
        await this._flipPagination(pageState, direction);
      }
      return;
    }

    const searchState = this.searchReactionSelections.get(String(messageId));
    if (searchState) {
      if (Date.now() > searchState.expiresAt) {
        this.searchReactionSelections.delete(String(messageId));
        await expireSearchSelection(this, searchState);
        return;
      }

      if (String(userId) !== String(searchState.userId)) {
        return;
      }

      const pickedIndex = parseSearchPickIndex(emoji);
      if (!pickedIndex || pickedIndex > searchState.tracks.length) {
        return;
      }

      this.searchReactionSelections.delete(String(messageId));
      await clearReactionControls(this, searchState.channelId, searchState.messageId, searchPickEmojis(searchState.tracks.length));
      await this._applySearchReactionSelection(searchState, pickedIndex, userId);
      return;
    }

    return;
  }

  async handleReactionRemove(payload: RouterReactionPayload) {
    const channelId = payload?.channel_id ?? payload?.channelId ?? null;
    const messageId = payload?.message_id ?? payload?.messageId ?? null;
    const userId = payload?.user_id ?? payload?.userId ?? payload?.member?.user?.id ?? null;
    if (!channelId || !messageId || !userId) return;
    if (this.botUserId && String(userId) === String(this.botUserId)) return;

    const pageState = this.helpPaginations.get(String(messageId));
    if (!pageState || pageState.channelId !== String(channelId)) return;

    const emoji = normalizeEmojiName(payload);
    const direction = isLeftEmoji(emoji) ? -1 : (isRightEmoji(emoji) ? 1 : 0);
    if (direction === 0) return;

    const removalKey = this._pagerReactionKey(String(messageId), String(userId), direction);
    const removedAt = this.removedPagerReactions.get(removalKey);
    if (removedAt !== undefined) {
      this.removedPagerReactions.delete(removalKey);
      if (Date.now() - removedAt < PAGER_REMOVAL_ECHO_MS) return;
    }
    await this._flipPagination(pageState, direction);
  }

  _pagerReactionKey(messageId: string, userId: string, direction: number): string {
    return `${messageId}:${userId}:${direction}`;
  }

  async _flipPagination(pageState: HelpPaginationState, direction: number) {
    const nextIndex = Math.max(0, Math.min(pageState.pages.length - 1, pageState.index + direction));
    pageState.updatedAt = Date.now();
    if (nextIndex === pageState.index) return;
    pageState.index = nextIndex;
    const currentPage = pageState.pages[pageState.index];
    if (currentPage) {
      await this.rest.editMessage(pageState.channelId, pageState.messageId, currentPage).catch(() => null);
    }
  }

  _buildContext(message: RouterMessage, parsed: { name: string; args: string[]; rawArgs: string }, command: CommandDefinition, options: RouterContextOptions = {}) {
    const channelId = String(message.channel_id ?? '').trim();
    const commandReplyOptions = buildCommandReplyOptions(message);
    const activeVoiceChannelId = this.voiceStateStore.resolveMemberVoiceChannel?.(message) ?? null;

    return {
      config: {
        ...this.config,
        ...(options.guildConfig?.settings?.minimalMode === true ? { minimalMode: true } : {}),
        ...resolveLimits(this.config, options.hasVoted === true),
      },
      prefix: options.prefix ?? this.config.prefix,
      logger: this.logger,
      rest: this.rest,
      gateway: this.gateway,
      sessions: this.sessions,
      guildConfigs: this.guildConfigs,

      guildConfig: options.guildConfig ?? null,
      locale: options.locale ?? DEFAULT_LOCALE,
      t: createTranslator(options.locale ?? DEFAULT_LOCALE),
      voiceStateStore: this.voiceStateStore,
      lyrics: this.lyrics,
      library: this.library,
      lastfm: this.lastfm,
      scrobbleAccounts: this.scrobbleAccounts,
      playLog: this.playLog,
      stability: this.stability,
      permissionService: this.permissionService,
      guildStateCache: this.guildStateCache,
      shardTotals: this.shardTotals,
      botUserId: this.botUserId,
      registry: this.registry,
      startedAt: this.startedAt,
      withGuildOpLock: (key: string, fn: () => Promise<unknown>) => this._withGuildOpLock(message.guild_id ?? null, key, fn),
      registerHelpPagination: async (channelId: string, messageId: string, pages: MessagePayload[], index?: number) => {
        await this._registerHelpPagination(channelId, messageId, pages, index);
      },
      registerSearchReactionSelection: async (
        messageId: string,
        tracks: unknown[],
        timeoutMs: number | null = null,
        expiredPayload: MessagePayload | null = null,
      ) => {
        await this._registerSearchReactionSelection({
          guildId: message.guild_id ?? null,
          channelId,
          messageId,
          userId: message.author?.id ?? message.user_id ?? message.member?.user?.id ?? null,
          tracks,
          timeoutMs,
          expiredPayload,
        });
      },
      sendPaginated: async (pages: MessagePayload[]) => {
        await this._sendPaginated(channelId, pages, commandReplyOptions ?? null);
      },

      message,
      command,
      commandName: parsed.name,
      args: parsed.args,
      rawArgs: parsed.rawArgs,
      guildId: message.guild_id ?? null,
      channelId,
      activeVoiceChannelId,
      authorId: message.author?.id ?? message.user_id ?? message.member?.user?.id ?? null,

      safeTyping: async () => {
        this.rest.sendTyping(channelId).catch(() => {
          // typing indicator is optional
        });
      },

      reply: {
        info: async (text: string, fields: unknown = null, embedOptions: unknown = null) => this._safeReply(
          channelId, 'info', text, fields, commandReplyOptions ?? null, {
            ...(embedOptions && typeof embedOptions === 'object' ? embedOptions as Record<string, unknown> : {}),
            ...(options.guildConfig?.settings?.minimalMode === true ? { minimalMode: true } : {}),
          }
        ),
        success: async (text: string, fields: unknown = null, embedOptions: unknown = null) => this._safeReply(
          channelId, 'success', text, fields, commandReplyOptions ?? null, {
            ...(embedOptions && typeof embedOptions === 'object' ? embedOptions as Record<string, unknown> : {}),
            ...(options.guildConfig?.settings?.minimalMode === true ? { minimalMode: true } : {}),
          }
        ),
        warning: async (text: string, fields: unknown = null, embedOptions: unknown = null) => this._safeReply(
          channelId, 'warning', text, fields, commandReplyOptions ?? null, {
            ...(embedOptions && typeof embedOptions === 'object' ? embedOptions as Record<string, unknown> : {}),
            ...(options.guildConfig?.settings?.minimalMode === true ? { minimalMode: true } : {}),
          }
        ),
        error: async (text: string, fields: unknown = null, embedOptions: unknown = null) => this._safeReply(
          channelId, 'error', text, fields, commandReplyOptions ?? null, {
            ...(embedOptions && typeof embedOptions === 'object' ? embedOptions as Record<string, unknown> : {}),
            ...(options.guildConfig?.settings?.minimalMode === true ? { minimalMode: true } : {}),
          }
        ),
        plain: async (text: string) => this._safeReply(channelId, 'plain', text, null, commandReplyOptions ?? null),
      },
    };
  }

  _isBotTimedOut(guildId: string): boolean {
    const cache = this.guildStateCache as { isBotTimedOut?: (guildId: string) => boolean } | null;
    return cache?.isBotTimedOut?.(guildId) === true;
  }

  _isOutsideCommandChannels(
    guildConfig: RouterContextOptions['guildConfig'],
    channelId: string,
    commandName: string | undefined,
  ): boolean {
    const allowed = guildConfig?.settings?.commandChannelIds ?? [];
    if (!allowed.length || allowed.includes(channelId)) return false;
    return !COMMAND_CHANNEL_EXEMPT.has(String(commandName ?? '').toLowerCase());
  }

  async _redirectToCommandChannels(
    message: RouterMessage,
    channelId: string,
    allowed: string[],
    t: ReturnType<typeof createTranslator>,
  ) {
    const messageId = String(message.id ?? '').trim();
    if (messageId) {
      await this.rest.deleteMessage?.(channelId, messageId).catch(() => null);
    }

    const now = Date.now();
    const lastNotice = this.commandChannelNotices.get(channelId) ?? 0;
    if (now - lastNotice < COMMAND_CHANNEL_NOTICE_COOLDOWN_MS) return;
    this.commandChannelNotices.set(channelId, now);

    const authorId = String(message.author?.id ?? message.user_id ?? '').trim();
    const mention = authorId ? `<@${authorId}> ` : '';
    const sent = await this.rest.sendMessage(channelId, {
      content: `${mention}${t('musicchannel.redirect', { channels: allowed.map((id) => `<#${id}>`).join(', ') })}`,
      allowed_mentions: { parse: [], users: authorId ? [authorId] : [], roles: [], replied_user: false },
    }).catch(() => null);

    const noticeId = String((sent as { id?: unknown } | null)?.id ?? '').trim();
    if (!noticeId || !this.rest.deleteMessage) return;
    const timer = setTimeout(() => {
      this.rest.deleteMessage?.(channelId, noticeId).catch(() => null);
    }, COMMAND_CHANNEL_NOTICE_LIFETIME_MS);
    timer.unref?.();
  }

  async _withGuildOpLock(guildId: string | null, key: string, fn: () => Promise<unknown>) {
    if (!guildId) return fn();
    const lockKey = `${String(guildId)}:${String(key ?? 'default')}`;
    if (this.guildOpLocks.has(lockKey)) {
      throw new ValidationError('This action is already running. Please retry in a moment.', { translationKey: 'errors.actionRunning' });
    }
    this.guildOpLocks.set(lockKey, Date.now());
    try {
      return await fn();
    } finally {
      this.guildOpLocks.delete(lockKey);
    }
  }

  async _resolveLocale(
    userId: string | null,
    guildConfig?: { settings?: { language?: string | null } } | null
  ): Promise<Locale> {
    let userLocale: string | null = null;

    const library = this.library as { getUserLocale?: (userId: string) => Promise<string | null> } | null;
    if (userId && typeof library?.getUserLocale === 'function') {
      try {
        userLocale = await library.getUserLocale(userId);
      } catch (err) {
        this.logger?.debug?.('Failed to resolve user locale', {
          userId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return resolveLocale({
      userLocale,
      guildLocale: guildConfig?.settings?.language ?? null,
      fallbackLocale: this.config.defaultLanguage,
    });
  }

  async _resolveGuildLocale(guildId: string | null): Promise<Locale> {
    const guildConfig = await this._resolveGuildConfig(guildId);
    return resolveLocale({
      guildLocale: guildConfig?.settings?.language ?? null,
      fallbackLocale: this.config.defaultLanguage,
    });
  }

  async _resolveGuildConfig(guildId: string | null) {
    if (!guildId || !this.guildConfigs) return null;

    try {
      return await this.guildConfigs.get(guildId);
    } catch (err) {
      this.logger?.warn?.('Failed to resolve guild config', {
        guildId,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  _bindSessionEvents() {
    this.sessions.on('trackStart', async (payload?: SessionEventPayload) => {
      const { session, track, restoredFromPersistentSession } = payload ?? {};
      const channelId = this._resolveEventChannelId(session);
      if (!channelId || !track) return;
      if (this._isRestartOfShownTrack(session, track)) return;
      if (restoredFromPersistentSession) {
        return;
      }
      const voiceChannelId = String(session?.connection?.channelId ?? '').trim();
      const voiceChannelTag = voiceChannelId ? ` in <#${voiceChannelId}>` : '';
      const isYouTubeMixPlaceholder = String(track?.source ?? '').trim().toLowerCase() === 'youtube'
        && String(track?.title ?? '').trim() === 'YouTube Mix Track'
        && String(track?.duration ?? '').trim().toLowerCase() === 'unknown';
      if (isYouTubeMixPlaceholder) {
        return;
      }
      if (track?.metadataDeferred === true) {
        await delay(DEFERRED_TRACK_START_MESSAGE_GRACE_MS);
        if (track?.metadataDeferred === true) {
          this.logger?.debug?.('Skipping deferred trackStart popup until metadata is available', {
            channelId,
            voiceChannelId: voiceChannelId || null,
            title: String(track?.title ?? '').trim() || null,
            duration: String(track?.duration ?? '').trim() || null,
          });
          return;
        }
      }

      const eventT = createTranslator(await this._resolveGuildLocale(session?.guildId ?? null));
      const localizedChannelTag = voiceChannelId ? eventT('events.inChannel', { channel: `<#${voiceChannelId}>` }) : '';
      const targetChannelId = await this.nowPlayingThreads.target(
        this._nowPlayingKey(session),
        String(session?.guildId ?? ''),
        channelId,
        session?.settings?.nowPlayingThreadEnabled === true,
        eventT('npthread.name'),
      );
      const published = await this._publishNowPlaying(session, track, targetChannelId, localizedChannelTag, eventT, targetChannelId !== channelId);
      const nowPlayingText = eventT('events.nowPlaying', { channel: localizedChannelTag, title: escapeMarkdown(String(track.title)), duration: String(track.duration) });
      if (!published) {
        await this._safeReply(
          targetChannelId,
          'info',
          nowPlayingText,
          null,
          null,
          this._eventEmbedOptions(session)
        );
      }
      const requester = String(track?.requestedBy ?? '').trim();
      await this._emitWebhookEvent(session, 'track_start', `Now playing${voiceChannelTag}: ${plainTrackSummary(track)}`, {
        markdown: requester ? `${nowPlayingText}, <@${requester}>` : nowPlayingText,
        track,
      });
    });

    this.sessions.on('trackError', async (payload?: SessionEventPayload) => {
      const { session, track, error } = payload ?? {};
      const channelId = this._resolveEventChannelId(session);
      if (!channelId) return;
      const eventT = createTranslator(await this._resolveGuildLocale(session?.guildId ?? null));
      const trackErrorText = eventT('events.trackError', { title: escapeMarkdown(String(track?.title ?? eventT('common.unknown'))), error: escapeMarkdown(String(error?.message ?? eventT('errors.unknown'))) });
      await this._safeReply(
        channelId,
        'error',
        trackErrorText,
        null,
        null,
        this._eventEmbedOptions(session)
      );
      await this._emitWebhookEvent(session, 'track_error', `Playback error: ${error?.message ?? 'unknown error'}`, {
        markdown: trackErrorText,
        track: track ?? null,
      });
    });

    this.sessions.on('queueEmpty', async (payload?: SessionEventPayload) => {
      const { session, reason = null } = payload ?? {};
      if (!session?.guildId) return;
      const lastNowPlaying = this.nowPlayingMessages.get(this._nowPlayingKey(session)) ?? null;
      this.nowPlayingMessages.delete(this._nowPlayingKey(session));
      this.restartingTrackUrls.delete(this._nowPlayingKey(session));
      const activeSession = this.sessions.get(session.guildId, { sessionId: session?.sessionId });
      if (activeSession && activeSession !== session) return;
      const player = session?.player ?? null;
      if (player?.playing || player?.currentTrack) {
        this.logger?.debug?.('Skipping queueEmpty announcement while playback is still active', {
          guildId: session?.guildId ?? null,
          playing: Boolean(player?.playing),
          hasCurrentTrack: Boolean(player?.currentTrack),
        });
        return;
      }
      if (reason === 'startup_error' || reason === 'startup_error_limit') {
        this.logger?.debug?.('Skipping queueEmpty announcement for startup playback failure', {
          guildId: session?.guildId ?? null,
          reason,
        });
        return;
      }

      const autoplayedTitle = await this._tryAutoplay(session);
      if (autoplayedTitle) {
        const autoplayChannelId = this._resolveEventChannelId(session);
        if (autoplayChannelId) {
          const autoplayT = createTranslator(await this._resolveGuildLocale(session?.guildId ?? null));
          await this._safeReply(
            this.nowPlayingThreads.current(this._nowPlayingKey(session), autoplayChannelId),
            'info',
            autoplayT('autoplay.queued', { track: escapeMarkdown(autoplayedTitle) }),
            null,
            null,
            this._eventEmbedOptions(session)
          );
        }
        return;
      }

      const channelId = this._resolveEventChannelId(session);
      if (!channelId) return;

      const idleSeconds = Math.floor(this.config.sessionIdleMs / 1000);
      const eventT = createTranslator(await this._resolveGuildLocale(session?.guildId ?? null));
      const suffix = session.settings?.stayInVoiceEnabled
        ? eventT('events.queueEmptyStay')
        : eventT('events.queueEmptyDisconnect', { seconds: idleSeconds });
      const queueEmptyText = eventT('events.queueEmpty', { suffix });
      if (await this._finalizeNowPlaying(lastNowPlaying, channelId, queueEmptyText, eventT)) {
        this.sessionEndMessages.set(this._nowPlayingKey(session), lastNowPlaying!);
      } else {
        await this._safeReply(
          channelId,
          'info',
          queueEmptyText,
          null,
          null,
          this._eventEmbedOptions(session)
        );
      }
      await this._emitWebhookEvent(session, 'queue_empty', 'Queue is now empty.', { markdown: queueEmptyText });
    });

    this.sessions.on('destroyed', async (payload?: SessionEventPayload) => {
      const { session, reason } = payload ?? {};
      const destroyedSessionId = String(session?.sessionId ?? '').trim();
      if (destroyedSessionId) {
        this.lastPlayedTracks.delete(destroyedSessionId);
        this.autoplaySeeds.delete(destroyedSessionId);
      }
      await this.nowPlayingThreads.close(this._nowPlayingKey(session)).catch(() => null);
      const endKey = this._nowPlayingKey(session);
      const lastNowPlaying = this.sessionEndMessages.get(endKey) ?? this.nowPlayingMessages.get(endKey) ?? null;
      this.sessionEndMessages.delete(endKey);
      this.nowPlayingMessages.delete(endKey);
      const channelId = this._resolveEventChannelId(session);
      if (!channelId) {
        this._forgetUntrackedChannels();
        return;
      }
      if (reason === 'manual_command' || reason === 'shutdown') {
        this._forgetUntrackedChannels();
        return;
      }

      const eventT = createTranslator(await this._resolveGuildLocale(session?.guildId ?? null));
      const reasonText = reason === 'idle_timeout'
        ? eventT('events.sessionClosedIdle')
        : reason === 'removed_from_voice'
          ? eventT('events.sessionClosedRemoved')
          : reason === 'removed_from_voice_repeatedly'
            ? eventT('events.sessionClosedRemovedRepeatedly')
            : eventT('events.sessionClosed', { reason: String(reason) });

      if (!await this._finalizeNowPlaying(lastNowPlaying, channelId, reasonText, eventT)) {
        await this._safeReply(channelId, 'warning', reasonText, null, null, this._eventEmbedOptions(session));
      }
      this._forgetUntrackedChannels();
      await this._emitWebhookEvent(session, 'session_closed', reasonText);
    });

    this.sessions.on('trackEnd', async (payload?: SessionEventPayload) => {
      const { session, track, seekRestart, skipped, sessionEnded } = payload ?? {};
      if (!session?.guildId || !track || sessionEnded) return;
      if (seekRestart) {
        const url = String(track.url ?? '').trim();
        if (url) this.restartingTrackUrls.set(this._nowPlayingKey(session), url);
        return;
      }

      const sessionId = String(session.sessionId ?? '').trim();
      if (sessionId) this.lastPlayedTracks.set(sessionId, track as Record<string, unknown>);
      if (!this.library) return;

      await this.library.appendGuildHistory?.(session.guildId, track).catch((err) => {
        this.logger?.warn?.('Failed to persist guild history entry', {
          guildId: session.guildId,
          error: err instanceof Error ? err.message : String(err),
        });
      });

      if (this.library.recordUserSignal && track?.requestedBy && /^\d{6,}$/.test(String(track.requestedBy))) {
        await this.library
          .recordUserSignal(session.guildId, String(track.requestedBy), skipped ? 'skip' : 'play', track)
          .catch(() => null);
      }
    });
  }

  async _buildScrobbleFooter(
    session: SessionLookup | null | undefined,
    eventT: ReturnType<typeof createTranslator>,
  ): Promise<string | null> {
    const scrobbler = this.lastfm?.scrobbler;
    const guildId = String(session?.guildId ?? '').trim();
    const voiceChannelId = String(session?.connection?.channelId ?? '').trim();
    if (!scrobbler || !guildId || !voiceChannelId) return null;

    const count = await scrobbler.countLinkedListeners(guildId, voiceChannelId).catch(() => 0);
    if (count <= 0) return null;

    return eventT('lastfm.nowPlayingFooter', { count });
  }

  _skipAutoplay(session: SessionLookup | null | undefined, reason: string, context: Record<string, unknown> = {}): null {
    this.logger?.info?.('Autoplay found nothing to queue', {
      guildId: session?.guildId ?? null,
      reason,
      ...context,
    });
    return null;
  }

  _artistKey(value: unknown): string {
    const primary = String(value ?? '').split(/[,;&/]| x | vs /i)[0] ?? '';
    return normalizeMirrorText(primary)
      .split(' ')
      .filter((token) => token && token !== 'the')
      .join(' ');
  }

  _rateAutoplayArtist(wanted: string, found: string): number {
    if (!wanted || !found) return 1;
    if (wanted === found) return 0;

    const wantedTokens = new Set(wanted.split(' ').filter(Boolean));
    const shared = found.split(' ').filter((token) => wantedTokens.has(token));
    return shared.length ? 1 : 2;
  }

  _verifyAutoplayMatch(candidate: { artist: string; track: string }, tracks: unknown): unknown | null {
    const list = Array.isArray(tracks) ? tracks : [];
    const wantedArtist = this._artistKey(candidate.artist);
    let best: { track: unknown; rank: number } | null = null;

    for (const track of list) {
      if (!track) continue;

      const evaluation = evaluateMirrorCandidate(
        { title: candidate.track, artist: candidate.artist },
        track as Record<string, unknown>,
      );
      if (evaluation.confidence === 'reject') continue;

      const rank = this._rateAutoplayArtist(wantedArtist, this._artistKey((track as { artist?: unknown }).artist));
      if (rank >= 2) continue;
      if (rank === 0) return track;
      if (!best || rank < best.rank) best = { track, rank };
    }

    return best?.track ?? null;
  }

  async _tryAutoplay(session: SessionLookup | null | undefined): Promise<string | null> {
    if (session?.settings?.autoplayEnabled !== true) return null;

    const guildId = String(session?.guildId ?? '').trim();
    const voiceChannelId = String(session?.connection?.channelId ?? '').trim();
    if (guildId && voiceChannelId) {
      const listeners = this.voiceStateStore.countUsersInChannel(
        guildId,
        voiceChannelId,
        this.botUserId ? [this.botUserId] : [],
      );
      if (listeners <= 0) return this._skipAutoplay(session, 'nobody is listening');
    }

    const player = session?.player;
    if (!player?.previewTracks || !player.enqueueResolvedTracks || !player.play) {
      return this._skipAutoplay(session, 'player cannot queue');
    }

    const sessionId = String(session?.sessionId ?? '').trim();
    const previous = sessionId ? this.lastPlayedTracks.get(sessionId) : null;

    const fromLastFm = this.lastfm?.client ? await this._tryLastFmAutoplay(session, previous ?? null) : null;
    if (fromLastFm) return fromLastFm;

    const startedAt = Date.now();
    const fallback = await findFallbackAutoplayTrack(
      player,
      previous as AutoplayTrackLike | null,
      (Array.isArray(player.historyTracks) ? player.historyTracks : []) as AutoplayTrackLike[],
    );
    if (!fallback) {
      return this._skipAutoplay(session, 'no related track found', {
        title: String((previous as { title?: unknown } | null)?.title ?? '').trim() || null,
        resolveMs: Date.now() - startedAt,
      });
    }

    const added = player.enqueueResolvedTracks([fallback.track], { dedupe: false });
    if (!added?.length) return this._skipAutoplay(session, 'queue rejected the related track');
    if (!player.playing) await player.play().catch(() => null);
    this.logger?.info?.('Autoplay queued a related track', {
      guildId: session?.guildId ?? null,
      strategy: fallback.strategy,
      resolveMs: Date.now() - startedAt,
    });
    return String((added[0] as { title?: unknown })?.title ?? '');
  }

  async _tryLastFmAutoplay(session: SessionLookup | null | undefined, previous: Record<string, unknown> | null): Promise<string | null> {
    const client = this.lastfm?.client;
    const player = session?.player;
    if (!client || !player?.previewTracks || !player.enqueueResolvedTracks || !player.play) return null;

    const sessionId = String(session?.sessionId ?? '').trim();
    const resolvedMeta = toLastFmTrack(previous as never, { minDurationSec: 1 });

    const suggested = sessionId ? this.autoplaySeeds.get(sessionId) : null;
    const meta = suggested && resolvedMeta && trackIdentity(resolvedMeta) === suggested.playedIdentity
      ? { artist: suggested.artist, track: suggested.track }
      : resolvedMeta;
    if (!meta) return null;

    let source = 'similar tracks';
    let similar = await client.trackGetSimilar(meta.artist, meta.track, 25).catch(() => []);
    if (!similar.length) {
      source = 'artist top tracks';
      similar = await client.artistGetTopTracks(meta.artist, 15).catch(() => []);
    }
    if (!similar.length) {
      this.logger?.debug?.('Last.fm knows no similar tracks for autoplay', { seed: `${meta.artist} - ${meta.track}` });
      return null;
    }

    const recent = new Set(
      (Array.isArray(player.historyTracks) ? player.historyTracks : [])
        .map((entry) => toLastFmTrack(entry as never, { minDurationSec: 1 }))
        .filter((entry): entry is NonNullable<typeof entry> => entry != null)
        .map((entry) => trackIdentity(entry))
    );
    recent.add(trackIdentity(meta));

    const picks = similar
      .filter((candidate) => !recent.has(trackIdentity({ artist: candidate.artist, track: candidate.track })))
      .slice(0, AUTOPLAY_RESOLVE_CANDIDATES);
    const queries = picks.map((candidate) => `${candidate.artist} - ${candidate.track}`);
    if (!queries.length) return null;

    const previewTracks = player.previewTracks.bind(player);
    const startedAt = Date.now();
    const matches: Array<unknown | null> = new Array(picks.length).fill(null);
    const lookups = picks.map((pick, index) => previewTracks(queries[index] as string, { requestedBy: null, limit: 3 })
      .then((tracks) => {
        matches[index] = this._verifyAutoplayMatch(pick, tracks);
      })
      .catch(() => undefined));

    await Promise.race([Promise.all(lookups), delay(AUTOPLAY_RESOLVE_TIMEOUT_MS)]);

    for (let index = 0; index < matches.length; index += 1) {
      const match = matches[index];
      if (!match) continue;

      const added = player.enqueueResolvedTracks([match], { dedupe: false });
      if (!added?.length) continue;

      const playedMeta = toLastFmTrack(added[0] as never, { minDurationSec: 1 });
      if (sessionId && playedMeta) {
        const pick = picks[index] as { artist: string; track: string };
        this.autoplaySeeds.set(sessionId, {
          artist: pick.artist,
          track: pick.track,
          playedIdentity: trackIdentity(playedMeta),
        });
      }

      if (!player.playing) await player.play().catch(() => null);
      this.logger?.info?.('Autoplay queued a Last.fm recommendation', {
        guildId: session?.guildId ?? null,
        query: queries[index],
        source,
        rank: index + 1,
        candidates: queries.length,
        resolveMs: Date.now() - startedAt,
      });
      return String((added[0] as { title?: unknown })?.title ?? queries[index]);
    }

    return null;
  }

  _eventEmbedOptions(session: SessionLookup | null | undefined): ResponderEmbedOptions {
    return session?.settings?.minimalMode ? { minimalMode: true, silent: true } : { silent: true };
  }

  _resolveEventChannelId(session: SessionLookup | null | undefined) {
    return session?.settings?.musicLogChannelId ?? session?.textChannelId ?? null;
  }

  async _publishNowPlaying(
    session: SessionLookup | null | undefined,
    track: Record<string, unknown>,
    channelId: string,
    voiceChannelTag: string,
    eventT: ReturnType<typeof createTranslator>,
    keepPrevious = false,
  ): Promise<boolean> {
    if (session?.settings?.minimalMode === true) return false;
    if (this.config.enableEmbeds === false) return false;

    const guildId = String(session?.guildId ?? '').trim();
    if (!guildId) return false;
    const messageKey = this._nowPlayingKey(session);

    const url = String(track?.url ?? '').trim();
    const requestedBy = String(track?.requestedBy ?? '').trim();
    const scrobblerFooter = await this._buildScrobbleFooter(session, eventT);

    const cardSent = await this._publishNowPlayingCard(session, track, channelId, messageKey, requestedBy, scrobblerFooter, eventT, keepPrevious);
    if (cardSent) return true;

    const embed = buildEmbed({
      title: escapeMarkdown(cleanTrackTitle(track as never)),
      url,
      description: subtext(buildNowPlayingDetails(eventT, track as never, {
        voiceChannelId: String(session?.connection?.channelId ?? '').trim(),
        scrobbling: scrobblerFooter,
      })),
      color: sourceColor(track?.source as string | null | undefined),
      thumbnailUrl: (track?.thumbnailUrl as string | null | undefined) ?? null,
      author: buildTrackAuthor(track as never),
    });

    const payload: MessagePayload = {
      embeds: [embed],
      allowed_mentions: { parse: [], users: [], roles: [], replied_user: false },
      flags: SUPPRESS_NOTIFICATIONS_FLAG,
    };

    const existing = keepPrevious ? null : this.nowPlayingMessages.get(messageKey);
    if (existing && existing.channelId === channelId && !existing.isCard) {
      const edited = await this.rest.editMessage(channelId, existing.messageId, payload).catch(() => null);
      if (edited) {
        existing.payload = payload;
        return true;
      }
      this.nowPlayingMessages.delete(messageKey);
    }
    if (existing?.isCard) {
      await this.rest.deleteMessage?.(existing.channelId, existing.messageId).catch(() => null);
      this.nowPlayingMessages.delete(messageKey);
    }

    const sent = await this.rest.sendMessage(channelId, payload).catch((error: unknown) => {
      this.logger?.debug?.('Failed to publish now playing message', {
        guildId,
        channelId,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    });
    if (!sent) return false;

    const messageId = String((sent as { id?: unknown })?.id ?? '').trim();
    if (messageId) {
      this.nowPlayingMessages.set(messageKey, { channelId, messageId, payload });
      this.channelLastMessageIds.set(channelId, messageId);
    }
    return true;
  }

  async _publishNowPlayingCard(
    session: SessionLookup | null | undefined,
    track: Record<string, unknown>,
    channelId: string,
    messageKey: string,
    requestedBy: string,
    scrobblerFooter: string | null,
    eventT: ReturnType<typeof createTranslator>,
    keepPrevious = false,
  ): Promise<boolean> {
    if (!this.rest.sendFile) return false;
    const guildConfig = await this._resolveGuildConfig(String(session?.guildId ?? '').trim() || null);
    if (!isCardEnabled(guildConfig?.settings?.nowPlayingCard, this.config.nowPlayingCardEnabled !== false)) return false;

    const pending = Array.isArray(session?.player?.pendingTracks) ? session.player.pendingTracks : [];
    const card = await buildNowPlayingCardFile(track as CardTrack, {
      upNext: (pending[0] as CardTrack | undefined) ?? null,
      labels: {
        upNext: eventT('card.upNext'),
        live: eventT('card.live'),
      },
    });
    if (!card) return false;

    const details = buildCardDetails(eventT, {
      requestedBy,
      voiceChannelId: String(session?.connection?.channelId ?? '').trim(),
      source: track?.source,
      extra: [scrobblerFooter],
    });

    const cardPayload: MessagePayload = {
      content: subtext(details),
      allowed_mentions: { parse: [], users: [], roles: [], replied_user: false },
      flags: SUPPRESS_NOTIFICATIONS_FLAG,
    };
    const sent = await this.rest.sendFile(channelId, {
      ...card,
      description: String(track?.title ?? '').slice(0, 1000) || null,
    }, cardPayload).catch((error: unknown) => {
      this.logger?.debug?.('Failed to publish now playing card', {
        channelId,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    });
    if (!sent) return false;

    const previous = this.nowPlayingMessages.get(messageKey);
    if (previous && !keepPrevious) {
      await this.rest.deleteMessage?.(previous.channelId, previous.messageId).catch(() => null);
    }
    const messageId = String((sent as { id?: unknown })?.id ?? '').trim();
    if (messageId) {
      this.nowPlayingMessages.set(messageKey, { channelId, messageId, isCard: true, payload: cardPayload });
      this.channelLastMessageIds.set(channelId, messageId);
    } else {
      this.nowPlayingMessages.delete(messageKey);
    }
    return true;
  }

  _isRestartOfShownTrack(session: SessionLookup | null | undefined, track: Record<string, unknown>): boolean {
    const messageKey = this._nowPlayingKey(session);
    const restartingUrl = this.restartingTrackUrls.get(messageKey);
    if (!restartingUrl) return false;
    this.restartingTrackUrls.delete(messageKey);
    if (String(track?.url ?? '').trim() !== restartingUrl) return false;
    return this.nowPlayingMessages.has(messageKey);
  }

  _noteChannelMessage(channelId: string, messageId: unknown) {
    const id = String(messageId ?? '').trim();
    if (!channelId || !id || !this._tracksChannel(channelId)) return;
    const current = this.channelLastMessageIds.get(channelId);
    if (current && /^\d+$/.test(current) && /^\d+$/.test(id) && BigInt(id) <= BigInt(current)) return;
    this.channelLastMessageIds.set(channelId, id);
  }

  _tracksChannel(channelId: string): boolean {
    for (const entry of this.nowPlayingMessages.values()) {
      if (entry.channelId === channelId) return true;
    }
    for (const entry of this.sessionEndMessages.values()) {
      if (entry.channelId === channelId) return true;
    }
    return false;
  }

  _forgetUntrackedChannels() {
    for (const channelId of this.channelLastMessageIds.keys()) {
      if (!this._tracksChannel(channelId)) this.channelLastMessageIds.delete(channelId);
    }
  }

  async _finalizeNowPlaying(
    entry: NowPlayingMessageRecord | null,
    channelId: string,
    statusText: string,
    eventT: ReturnType<typeof createTranslator>,
  ): Promise<boolean> {
    if (!entry?.payload || entry.channelId !== channelId) return false;
    if (this.channelLastMessageIds.get(channelId) !== entry.messageId) return false;
    const payload = buildFinalNowPlayingPayload(entry, statusText);
    if (!payload) return false;
    return this.rest.editMessage(channelId, entry.messageId, payload).then(() => true, () => false);
  }

  _nowPlayingKey(session: SessionLookup | null | undefined): string {
    const sessionId = String(session?.sessionId ?? '').trim();
    return sessionId || String(session?.guildId ?? '').trim();
  }

  async _emitWebhookEvent(
    session: SessionLookup | null | undefined,
    type: string,
    text: string,
    options: { markdown?: string | null; track?: WebhookFeedTrack | null } = {},
  ) {
    const guildId = String(session?.guildId ?? '').trim();
    if (!this.library || !guildId) return;
    const cfg = await this.library.getGuildFeatureConfig?.(guildId).catch(() => null);
    const webhookUrl = cfg?.webhookUrl ?? null;
    if (!webhookUrl || !/^https?:\/\//.test(String(webhookUrl))) return;

    await postWebhookEvent(String(webhookUrl), {
      type,
      guildId,
      voiceChannelId: String(session?.connection?.channelId ?? '').trim() || null,
      text,
      markdown: options.markdown ?? null,
      track: options.track ?? null,
    }, {
      apiBase: typeof this.config.apiBase === 'string' ? this.config.apiBase : null,
      avatarUrl: this.botAvatarUrl,
    });
  }

  _startBackgroundTasks() {
    const cleanup = () => {
      const now = Date.now();
      for (const [key, state] of this.helpPaginations.entries()) {
        if ((now - state.updatedAt) > PAGINATION_IDLE_MS) {
          this.helpPaginations.delete(key);
          void clearReactionControls(this, state.channelId, state.messageId, PAGINATION_EMOJIS);
        }
      }
      for (const [key, removedAt] of this.removedPagerReactions.entries()) {
        if ((now - removedAt) > PAGER_REMOVAL_ECHO_MS) {
          this.removedPagerReactions.delete(key);
        }
      }
      for (const [key, state] of this.searchReactionSelections.entries()) {
        if (now > state.expiresAt) {
          this.searchReactionSelections.delete(key);
          void expireSearchSelection(this, state);
        }
      }
      for (const [key, sentAt] of this.commandChannelNotices.entries()) {
        if ((now - sentAt) > COMMAND_CHANNEL_NOTICE_COOLDOWN_MS) {
          this.commandChannelNotices.delete(key);
        }
      }
      for (const [key, startedAt] of this.guildOpLocks.entries()) {
        if ((now - startedAt) > (5 * 60 * 1000)) {
          this.guildOpLocks.delete(key);
        }
      }
    };
    cleanup();
    this.ephemeralCleanupHandle = setInterval(cleanup, 5 * 60 * 1000);
    this.ephemeralCleanupHandle.unref?.();

    if (!this.library?.buildGuildRecap || !this.library?.getRecapState) return;
    const run = () => {
      this._runWeeklyRecapSweep().catch((err) => {
        this.logger?.warn?.('Weekly recap sweep failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    };
    this.weeklySweepHandle = setInterval(run, 60 * 60 * 1000);
    this.weeklySweepHandle.unref?.();
    setTimeout(run, WEEKLY_SWEEP_START_DELAY_MS).unref?.();
  }

  async _registerHelpPagination(channelId: string, messageId: string, pages: MessagePayload[], index?: number) {
    return registerHelpPagination(this, channelId, messageId, pages, index);
  }

  async _runWeeklyRecapSweep() {
    return runWeeklyRecapSweep(this);
  }

  async _sendPaginated(channelId: string, pages: MessagePayload[], replyOptions: ReplyOptions | null = null) {
    return sendPaginated(this as Parameters<typeof sendPaginated>[0], channelId, pages, replyOptions);
  }

  async _registerSearchReactionSelection({
    guildId,
    channelId,
    messageId,
    userId,
    tracks,
    timeoutMs = null,
    expiredPayload = null,
  }: {
    guildId: string | null;
    channelId: string;
    messageId: string;
    userId: string | null;
    tracks: unknown[];
    timeoutMs?: number | null;
    expiredPayload?: MessagePayload | null;
  }) {
    return registerSearchReactionSelection(this as Parameters<typeof registerSearchReactionSelection>[0], {
      guildId: guildId ?? '',
      channelId,
      messageId,
      userId: userId ?? '',
      tracks,
      timeoutMs,
      expiredPayload,
    });
  }

  async _offerSuggestion(
    message: RouterMessage,
    guildId: string,
    channelId: string,
    guildConfig: Awaited<ReturnType<CommandRouter['_resolveGuildConfig']>>,
    command: string,
  ) {
    const userId = message.author?.id ?? message.user_id ?? message.member?.user?.id ?? null;
    if (this._isBotTimedOut(guildId) || this.adminControls?.maintenance?.enabled) return;
    if (this.adminControls?.isUserBlocked(userId) || this.adminControls?.isGuildBlocked(guildId)) return;
    if (this._isOutsideCommandChannels(guildConfig, channelId, 'help')) return;
    const now = Date.now();
    if (now - (this.suggestionAt.get(channelId) ?? 0) < SUGGESTION_INTERVAL_MS) return;
    for (const [entry, sentAt] of this.suggestionAt) {
      if (now - sentAt >= SUGGESTION_INTERVAL_MS) this.suggestionAt.delete(entry);
    }
    this.suggestionAt.set(channelId, now);
    if (await this.permissionService?.canBotSendMessages(guildId, channelId) === false) return;
    const t = createTranslator(await this._resolveLocale(userId, guildConfig));
    await this._safeReply(channelId, 'info', t('errors.didYouMean', { command: `\`${command}\`` }), undefined, buildCommandReplyOptions(message));
  }

  _noticeDegradedGuild(context: { guildId: string | null; t: (key: 'errors.guildDegraded') => string; reply: { warning: (text: string) => Promise<unknown> } }) {
    const guildId = context.guildId;
    const isDegraded = (this.gateway as { isGuildDegraded?: (guildId: string) => boolean }).isGuildDegraded;
    if (!guildId || typeof isDegraded !== 'function' || !isDegraded.call(this.gateway, guildId)) return;
    const now = Date.now();
    if (now - (this.degradedNoticeAt.get(guildId) ?? 0) < DEGRADED_NOTICE_INTERVAL_MS) return;
    this.degradedNoticeAt.set(guildId, now);
    context.reply.warning(context.t('errors.guildDegraded')).catch(() => null);
  }

  async _applySearchReactionSelection(state: SearchReactionState, pickedIndex: number, userId: string) {
    return applySearchReactionSelection(this, state, pickedIndex, userId);
  }

  async _safeReply(
    channelId: string,
    type: string,
    text: string,
    fields: unknown = null,
    replyOptions: ReplyOptions | null = null,
    embedOptions: unknown = null
  ) {
    return safeReply(
      this as Parameters<typeof safeReply>[0],
      channelId,
      type,
      text,
      fields as Parameters<typeof safeReply>[4],
      replyOptions,
      embedOptions as Parameters<typeof safeReply>[6]
    );
  }

}





