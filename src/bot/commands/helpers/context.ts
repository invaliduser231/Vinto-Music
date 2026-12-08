import { ValidationError } from '../../../core/errors.ts';
import { describePermissionFailure, ensurePermissionCheck } from '../../permissions/require.ts';
import type { PermissionFlag } from '../../permissions/flags.ts';
import { applyMoodPreset } from '../advancedCommands.ts';
import { isVoiceJoinRefusal } from '../../../voice/voiceJoin.ts';
import type { TranslationKey } from '../../../i18n/index.ts';
import type { CommandContextLike, GuildConfigLike, LibraryLike, SessionLike } from './types.ts';

type VoiceStateLike = {
  self_deaf?: boolean;
  selfDeaf?: boolean;
};

type MemberLike = {
  voice_state?: VoiceStateLike;
  voiceState?: VoiceStateLike;
  voice?: VoiceStateLike;
  member?: {
    voice_state?: VoiceStateLike;
    voiceState?: VoiceStateLike;
    voice?: VoiceStateLike;
  };
  deaf?: boolean;
  mute?: boolean;
};

export function ensureGuild(ctx: Pick<CommandContextLike, 'guildId' | 't'>): void {
  if (!ctx.guildId) {
    throw new ValidationError(ctx.t('errors.guildOnly'));
  }
}

export function getSessionOrThrow(ctx: CommandContextLike): SessionLike {
  const session = ctx.sessions.get(ctx.guildId, {
    voiceChannelId: ctx.activeVoiceChannelId,
    textChannelId: ctx.channelId,
  });
  if (!session) {
    throw new ValidationError(ctx.t('errors.noActivePlayer'));
  }
  return session;
}

export async function getGuildConfigOrThrow(ctx: CommandContextLike): Promise<GuildConfigLike> {
  ensureGuild(ctx);
  if (!ctx.guildConfigs) {
    throw new ValidationError(ctx.t('errors.guildConfigUnavailable'));
  }

  if (ctx.guildConfig && ctx.guildConfig.guildId === ctx.guildId) {
    return ctx.guildConfig;
  }

  const loaded = await ctx.guildConfigs.get(ctx.guildId);
  ctx.guildConfig = loaded;
  return loaded;
}

export async function updateGuildConfig(ctx: CommandContextLike, patch: Record<string, unknown>): Promise<GuildConfigLike> {
  ensureGuild(ctx);
  if (!ctx.guildConfigs) {
    throw new ValidationError(ctx.t('errors.guildConfigUnavailable'));
  }

  const updated = await ctx.guildConfigs.update(ctx.guildId, patch);
  ctx.guildConfig = updated;
  ctx.sessions.applyGuildConfig(ctx.guildId, updated);
  return updated;
}

function extractVoiceStateFromMemberPayload(member: MemberLike | null | undefined): VoiceStateLike | null {
  if (!member || typeof member !== 'object') return null;

  for (const candidate of [
    member.voice_state,
    member.voiceState,
    member.voice,
    member?.member?.voice_state,
    member?.member?.voiceState,
    member?.member?.voice,
  ]) {
    if (candidate && typeof candidate === 'object') return candidate;
  }

  return null;
}

function isVoiceStateDeafened(voiceState: VoiceStateLike | null | undefined): boolean {
  if (!voiceState || typeof voiceState !== 'object') return false;

  return [
    voiceState.self_deaf,
    voiceState.selfDeaf,
  ].some((value) => value === true);
}

async function isBotCurrentlyDeafened(ctx: CommandContextLike): Promise<boolean> {
  if (!ctx?.guildId || !ctx?.botUserId) {
    return false;
  }

  if (typeof ctx?.rest?.getGuildMember !== 'function') {
    return false;
  }

  try {
    const botMember = await ctx.rest.getGuildMember(ctx.guildId, ctx.botUserId) as MemberLike | null | undefined;
    return botMember?.deaf ?? isVoiceStateDeafened(extractVoiceStateFromMemberPayload(botMember));
  } catch {
    return false;
  }
}

async function tryLiftBotServerDeafen(ctx: CommandContextLike): Promise<boolean> {
  if (!ctx.botUserId || typeof ctx?.rest?.setGuildMemberDeaf !== 'function') return false;

  try {
    await ctx.rest.setGuildMemberDeaf(ctx.guildId, ctx.botUserId, false);
  } catch {
    return false;
  }
  return !(await isBotCurrentlyDeafened(ctx));
}

export async function ensureBotNotDeafened(ctx: CommandContextLike): Promise<void> {
  if (!(await isBotCurrentlyDeafened(ctx))) return;
  if (await tryLiftBotServerDeafen(ctx)) return;
  throw new ValidationError(ctx.t('errors.botDeafened'));
}

export async function resolveActiveVoiceChannelOrThrow(ctx: CommandContextLike, options: { fallbackCommand?: string | null } = {}) {
  const fallbackCommand = String(options.fallbackCommand ?? 'play').trim() || 'play';
  let resolvedVoice = ctx.voiceStateStore.resolveMemberVoiceChannel(ctx.message);
  if (!resolvedVoice && ctx.voiceStateStore.resolveMemberVoiceChannelWithFallback) {
    resolvedVoice = await ctx.voiceStateStore.resolveMemberVoiceChannelWithFallback(ctx.message, ctx.rest, 2_500);
  }
  if (resolvedVoice) return resolvedVoice;

  const prefix = ctx.prefix ?? ctx.config.prefix;
  throw new ValidationError(
    `You are not connected to a voice channel. Join one first, or target one explicitly with \`${prefix}${fallbackCommand} <#voice-channel> <query>\`.`
  );
}

type PreparedSessionConnection = {
  hadSession: boolean;
  hasUsablePlayer: boolean;
  resolvedVoice: string;
  selector: { voiceChannelId: string };
  session: SessionLike;
};

type PrepareSessionConnectionOptions = {
  bindTextChannel?: boolean;
};

const VOICE_PLAYBACK_PERMISSIONS: readonly PermissionFlag[] = ['VIEW_CHANNEL', 'CONNECT', 'SPEAK'];

export async function prepareSessionConnection(
  ctx: CommandContextLike,
  explicitChannelId: string | null = null,
  options: PrepareSessionConnectionOptions = {},
): Promise<PreparedSessionConnection> {
  const resolvedVoice = explicitChannelId ?? await resolveActiveVoiceChannelOrThrow(ctx, { fallbackCommand: 'play' });

  if (ctx.permissionService?.checkBotPermissions) {
    const check = await ctx.permissionService.checkBotPermissions(
      ctx.guildId,
      resolvedVoice,
      VOICE_PLAYBACK_PERMISSIONS
    );
    if (check.known && !check.ok) {
      ensurePermissionCheck(ctx.t, check, { channelMention: `<#${resolvedVoice}>` });
    }
  }

  await ensureBotNotDeafened(ctx);

  const selector = { voiceChannelId: resolvedVoice };
  const hadSession = ctx.sessions.has(ctx.guildId, selector);
  const concurrentGuildSessions = Array.isArray(ctx.sessions.listByGuild?.(ctx.guildId))
    ? ctx.sessions.listByGuild(ctx.guildId).filter((session) => {
      const hasTargetChannel = Boolean(session?.targetVoiceChannelId);
      const hasConnectedChannel = Boolean(session?.connection?.channelId);
      return hasTargetChannel || hasConnectedChannel;
    })
    : [];
  const maxConcurrentVoiceChannels = Number.parseInt(
    String(ctx.config?.maxConcurrentVoiceChannelsPerGuild ?? 5),
    10
  ) || 5;
  if (!hadSession && concurrentGuildSessions.length >= maxConcurrentVoiceChannels) {
    throw new ValidationError(
      `This guild already has the maximum number of active voice sessions (${maxConcurrentVoiceChannels}).`
    );
  }

  const session = await ctx.sessions.ensure(ctx.guildId, ctx.guildConfig, {
    voiceChannelId: resolvedVoice,
    textChannelId: ctx.channelId,
  });

  const hasUsablePlayer = typeof session.connection?.hasUsablePlayer === 'function'
    ? session.connection.hasUsablePlayer()
    : true;

  if (options.bindTextChannel === true) {
    ctx.sessions.bindTextChannel(ctx.guildId, ctx.channelId, selector);
  }
  return {
    hadSession,
    hasUsablePlayer,
    resolvedVoice,
    selector,
    session,
  };
}

const VOICE_CONNECT_ATTEMPTS = 3;
const VOICE_CONNECT_RETRY_DELAY_MS = 1_200;

export function isGatewayOfflineVoiceFailure(error: unknown): boolean {
  const message = String((error as { message?: unknown } | null | undefined)?.message ?? '')
    .toLowerCase();
  return message.includes('gateway socket is not open');
}

const VOICE_REFUSAL_MESSAGE_KEYS: Readonly<Record<string, TranslationKey>> = {
  VOICE_CHANNEL_FULL: 'errors.voiceChannelFull',
  STAGE_FULL: 'errors.voiceStageFull',
  VOICE_PERMISSION_DENIED: 'errors.voicePermissionDenied',
  VOICE_MEMBER_TIMED_OUT: 'errors.voiceMemberTimedOut',
  VOICE_CONNECTION_LIMIT_REACHED: 'errors.voiceConnectionLimit',
  VOICE_TOKEN_FAILED: 'errors.voiceTokenFailed',
  STAGE_CHANNELS_UNAVAILABLE: 'errors.voiceStagesUnavailable',
};

export function describeVoiceJoinRefusal(t: CommandContextLike['t'], error: unknown): string | null {
  if (!isVoiceJoinRefusal(error)) return null;
  const key = VOICE_REFUSAL_MESSAGE_KEYS[error.code];
  return key ? t(key) : t('errors.voiceJoinRefused', { code: error.code });
}

export function isRetryableVoiceConnectFailure(error: unknown): boolean {
  if (isVoiceJoinRefusal(error)) return error.retryable;
  const message = String((error as { message?: unknown } | null | undefined)?.message ?? '')
    .toLowerCase();
  return message.includes('timeout waiting for voice_server_update')
    || message.includes('gateway socket is not open');
}

async function connectWithRetry(
  session: SessionLike,
  resolvedVoice: string,
): Promise<void> {
  let lastError: unknown = null;

  for (let attempt = 1; attempt <= VOICE_CONNECT_ATTEMPTS; attempt += 1) {
    try {
      await session.connection.connect?.(resolvedVoice);
      return;
    } catch (err) {
      lastError = err;
      if (attempt >= VOICE_CONNECT_ATTEMPTS || !isRetryableVoiceConnectFailure(err)) break;
      await new Promise((resolve) => {
        setTimeout(resolve, VOICE_CONNECT_RETRY_DELAY_MS * attempt);
      });
    }
  }

  throw lastError;
}

const JOIN_TEXT_PERMISSIONS: readonly PermissionFlag[] = ['EMBED_LINKS', 'ADD_REACTIONS', 'READ_MESSAGE_HISTORY', 'ATTACH_FILES'];
const PERMISSION_WARNING_COOLDOWN_MS = 6 * 60 * 60_000;
const permissionWarningsSent = new Map<string, number>();

export function _resetPermissionWarnings(): void {
  permissionWarningsSent.clear();
}

export async function warnAboutMissingTextPermissions(ctx: CommandContextLike): Promise<boolean> {
  const check = ctx.permissionService?.checkBotPermissions;
  if (!check || !ctx.guildId || !ctx.channelId) return false;

  const key = `${ctx.guildId}:${ctx.channelId}`;
  const now = Date.now();
  const lastSent = permissionWarningsSent.get(key) ?? 0;
  if (now - lastSent < PERMISSION_WARNING_COOLDOWN_MS) return false;

  const result = await check.call(ctx.permissionService, ctx.guildId, ctx.channelId, JOIN_TEXT_PERMISSIONS).catch(() => null);
  if (!result?.known || !result.missing.length) return false;

  permissionWarningsSent.set(key, now);
  for (const [entry, sentAt] of permissionWarningsSent) {
    if (now - sentAt > PERMISSION_WARNING_COOLDOWN_MS) permissionWarningsSent.delete(entry);
  }
  const summary = describePermissionFailure(ctx.t, result, { channelMention: `<#${ctx.channelId}>` });
  await ctx.reply.warning(`${summary}
${ctx.t('permcheck.joinHint')}`).catch(() => null);
  return true;
}

export async function connectPreparedSession(
  ctx: CommandContextLike,
  prepared: PreparedSessionConnection,
): Promise<SessionLike> {
  const { hadSession, hasUsablePlayer, resolvedVoice, session } = prepared;

  if (session.connection.connected && hasUsablePlayer) return session;

  try {
    await connectWithRetry(session, resolvedVoice);
    ctx.sessions.adoptVoiceChannel?.(session, resolvedVoice);
    await ctx.sessions.syncPersistentVoiceState?.(ctx.guildId);
    void warnAboutMissingTextPermissions(ctx);
  } catch (err: unknown) {
    const message = String((err as { message?: string })?.message ?? '').toLowerCase();
    const shouldResetSession = (
      !hadSession
      || !hasUsablePlayer
      || message.includes('already been destroyed')
      || message.includes('wait_pc_connection timed out')
      || message.includes('timeout waiting for voice_server_update')
    );
    if (shouldResetSession) {
      await ctx.sessions.destroy(ctx.guildId, 'connect_failed', { sessionId: session.sessionId }).catch(() => null);
    }
    const refusal = describeVoiceJoinRefusal(ctx.t, err);
    if (refusal) {
      throw new ValidationError(refusal);
    }
    if (await isBotCurrentlyDeafened(ctx)) {
      throw new ValidationError(ctx.t('errors.botDeafened'));
    }
    if (isGatewayOfflineVoiceFailure(err)) {
      throw new ValidationError(ctx.t('errors.voiceGatewayOffline'));
    }
    if (message.includes('not allowed to speak on this stage')) {
      throw new ValidationError(ctx.t('stage.notSpeaker'));
    }
    if (isRetryableVoiceConnectFailure(err)) {
      throw new ValidationError(ctx.t('errors.voiceConnectTimeout'));
    }
    throw err;
  }

  return session;
}

export async function ensureConnectedSession(ctx: CommandContextLike, explicitChannelId: string | null = null): Promise<SessionLike> {
  const prepared = await prepareSessionConnection(ctx, explicitChannelId);
  return connectPreparedSession(ctx, prepared);
}

export async function applyVoiceProfileIfConfigured(ctx: CommandContextLike, session: SessionLike, explicitChannelId: string | null = null) {
  if (!ctx.library?.getVoiceProfile) return;
  const channelId = explicitChannelId ?? session?.connection?.channelId ?? null;
  if (!channelId || !ctx.guildId) return;

  const profile = await ctx.library.getVoiceProfile(ctx.guildId, channelId).catch(() => null);
  const moodPreset = String(profile?.moodPreset ?? '').trim().toLowerCase();
  if (moodPreset) {
    applyMoodPreset(session.player, moodPreset, ctx.t);
  }
}

export async function resolveQueueGuard(ctx: CommandContextLike) {
  if (!ctx.library?.getGuildFeatureConfig || !ctx.guildId) return null;
  const cfg = await ctx.library.getGuildFeatureConfig(ctx.guildId).catch(() => null);
  return cfg?.queueGuard ?? null;
}

export function requireLibrary(ctx: CommandContextLike): LibraryLike {
  if (!ctx.library) {
    throw new ValidationError(ctx.t('errors.libraryUnavailable'));
  }
  return ctx.library;
}

export function ensureSessionTrack(ctx: CommandContextLike, session: SessionLike): void {
  const current = session?.player?.displayTrack ?? session?.player?.currentTrack ?? null;
  if (!current) {
    throw new ValidationError(ctx.t('errors.nothingPlaying'));
  }
}

export function computeVoteSkipRequirement(ctx: CommandContextLike, session: SessionLike): number {
  const channelId = session.connection.channelId;
  if (!channelId) return 1;

  const listeners = ctx.voiceStateStore.countUsersInChannel(
    ctx.guildId,
    channelId,
    ctx.botUserId ? [ctx.botUserId] : []
  );

  if (listeners <= 1) return 1;
  const ratio = Number.isFinite(session.settings.voteSkipRatio) ? session.settings.voteSkipRatio : (ctx.config.voteSkipRatio ?? 0.5);
  const minVotes = Number.isFinite(session.settings.voteSkipMinVotes) ? session.settings.voteSkipMinVotes : (ctx.config.voteSkipMinVotes ?? 2);
  return Math.max(minVotes, Math.ceil(listeners * ratio));
}

export function isUserInPlaybackChannel(ctx: CommandContextLike, session: SessionLike): boolean {
  const userChannelId = ctx.voiceStateStore.resolveMemberVoiceChannel(ctx.message);
  return Boolean(userChannelId && session.connection.channelId && userChannelId === session.connection.channelId);
}




