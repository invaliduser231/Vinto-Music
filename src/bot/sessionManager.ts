import { EventEmitter } from 'events';
import { guildBelongsToShard, shardAssignmentFromConfig } from '../core/sharding.ts';
import { VoiceConnection, type EarrapeDetectionEvent } from '../voice/VoiceConnection.ts';
import { MusicPlayer } from '../player/MusicPlayer.ts';
import { parseTrackDurationSeconds, trackEndReasonForDestroy } from '../player/trackEndReason.ts';
import { createTranslator, resolveLocale, type Translator } from '../i18n/index.ts';
import type {
  GuildConfig,
  GuildConfigStoreLike,
  EarrapeProfileStoreLike,
  LibraryStoreLike,
  RestAdapterLike,
  Session,
  SessionManagerOptions,
  SessionSnapshotDocument,
  SessionSelector,
  Track,
  VoiceStateChange,
  VoiceStateStoreLike,
} from '../types/domain.ts';
import { evaluateAutoPause } from './sessionManager/autoPause.ts';
import { SUPPRESS_NOTIFICATIONS_FLAG } from './messageFormatter.ts';
import {
  createSessionKey,
  hasPendingTracks,
  normalizeSessionChannelId,
  now,
  settingsFromGuildConfig,
  toChannelId,
} from './sessionManager/runtimeHelpers.ts';
import { runtimeMethods } from './sessionManager/runtimeMethods.ts';
import {
  VOICE_WATCHDOG_INTERVAL_MS,
  handleBotVoiceRemoval,
  queuePendingRestore,
  runVoiceWatchdogSweep,
  type PendingRestore,
  type WatchdogHost,
} from './sessionManager/voiceWatchdog.ts';

export function interruptedTrackEndPayload(session: Session, destroyReason: string): Record<string, unknown> | null {
  const player = session?.player as (Session['player'] & { trackStartedAtMs?: unknown }) | null | undefined;
  const track = player?.currentTrack as { duration?: unknown } | null | undefined;
  if (!player?.playing || !track || player.trackStartedAtMs == null) return null;

  let elapsedSeconds: number | null = null;
  try {
    const progress = Number(player.getProgressSeconds?.());
    elapsedSeconds = Number.isFinite(progress) ? progress : null;
  } catch {
    elapsedSeconds = null;
  }

  return {
    session,
    track,
    code: null,
    signal: null,
    skipped: true,
    seekRestart: false,
    sessionEnded: true,
    elapsedSeconds,
    durationSeconds: parseTrackDurationSeconds(track.duration),
    endReason: trackEndReasonForDestroy(destroyReason),
  };
}

const PERSISTENT_RESTORE_CONNECT_RETRY_ATTEMPTS = 3;
const PERSISTENT_RESTORE_CONNECT_RETRY_DELAY_MS = 2_000;
const PERSISTENT_RESTORE_CONNECT_RETRY_MAX_DELAY_MS = 8_000;

export function persistentRestoreRetryDelayMs(attempt: number): number {
  const parsed = Number(attempt);
  const step = Number.isFinite(parsed) ? Math.max(1, Math.floor(parsed)) : 1;
  return Math.min(
    PERSISTENT_RESTORE_CONNECT_RETRY_MAX_DELAY_MS,
    PERSISTENT_RESTORE_CONNECT_RETRY_DELAY_MS * step,
  );
}
const PERSISTENT_RESTORE_STAGGER_MS = 2500;
const PERSISTENT_SYNC_DEBOUNCE_MS = 5000;
const PERSISTENT_VOICE_RETRY_MS = 5 * 60_000;

function isRetryablePersistentRestoreConnectFailure(error: unknown): boolean {
  const message = String((error as { message?: unknown } | null | undefined)?.message ?? '').toLowerCase();
  return message.includes('timeout waiting for voice_server_update')
    || message.includes('gateway socket is not open');
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

type PersistentRestoreResult = {
  guildId: string;
  voiceChannelId: string;
  textChannelId: string | null;
  restored: boolean;
  permanent: boolean;
  reason: string;
};

type PlayerSessionListeners = {
  tracksAdded: (...args: unknown[]) => void;
  trackStart: (...args: unknown[]) => void;
  trackEnd: (...args: unknown[]) => void;
  trackError: (...args: unknown[]) => void;
  queueEmpty: (...args: unknown[]) => void;
};

type ProcessMemoryTelemetry = {
  rssBytes: number;
  heapTotalBytes: number;
  heapUsedBytes: number;
  externalBytes: number;
  arrayBuffersBytes: number;
};
type SessionManagerMemoryTelemetry = {
  memory: ProcessMemoryTelemetry;
  sessionsTotal: number;
  voiceConnectionsConnected: number;
  playersPlaying: number;
  snapshotDirty: number;
  diagnosticsActive: number;
  idleTimersActive: number;
  playerListenerEntries: number;
  pendingTracksTotal: number;
  voiceQueuedDurationMsMax: number;
};

function readProcessMemoryTelemetry(): ProcessMemoryTelemetry {
  const usage = process.memoryUsage();
  return {
    rssBytes: usage.rss,
    heapTotalBytes: usage.heapTotal,
    heapUsedBytes: usage.heapUsed,
    externalBytes: usage.external,
    arrayBuffersBytes: usage.arrayBuffers,
  };
}

export class SessionManager extends EventEmitter {
  [key: string]: unknown;
  declare _startSnapshotFlushLoop: () => void;
  declare _loadGuildConfig: (guildId: string) => Promise<GuildConfig | null>;
  declare _loadVoiceProfileSettings: (
    guildId: unknown,
    voiceChannelId: unknown
  ) => Promise<NonNullable<Session['voiceProfileSettings']>>;
  declare _hasSessionInstance: (session: unknown) => boolean;
  declare _isSessionPlaybackActive: (session: unknown) => boolean;
  declare _clearIdleTimer: (session: unknown) => void;
  declare _resetVoteState: (session: unknown, trackId?: string | null) => void;
  declare _startPlaybackDiagnostics: (session: unknown) => void;
  declare _stopPlaybackDiagnostics: (session: unknown) => void;
  declare _emitPlaybackDiagnosticsTick: (session: unknown) => Promise<void>;
  declare _hasHumanListeners: (session: unknown) => boolean;
  declare _countHumanListeners: (session: unknown) => number;
  declare markSnapshotDirty: (session: unknown, flushSoon?: boolean) => void;
  declare _scheduleIdleTimeout: (session: unknown) => void;
  declare flushDirtySnapshots: () => Promise<void>;
  declare buildSessionSnapshot: (session: unknown) => SessionSnapshotDocument | null;
  declare persistSessionSnapshot: (session: unknown, options?: Record<string, unknown>) => Promise<boolean>;
  declare restoreSessionSnapshot: (session: unknown) => Promise<boolean>;
  declare _restoreTrackFromSnapshot: (
    session: unknown,
    track: Partial<Track> | null | undefined,
    options?: Record<string, unknown>
  ) => Promise<unknown>;
  declare _inspectPersistentVoiceChannel: (
    guildId: string,
    voiceChannelId: string
  ) => Promise<'missing' | 'present' | 'unknown'>;
  declare _clearPersistentVoiceBinding: (guildId: string, voiceChannelId: string) => Promise<boolean>;
  declare _isPermanentPersistentVoiceFailure: (error: unknown) => boolean;
  declare _handleQueueEmpty: (session: unknown, event?: Record<string, unknown>) => Promise<void>;
  declare _isSnapshotTrackDirectlyPlayable: (track: unknown) => boolean;
  declare adoptVoiceChannel: (session: Session, channelId: unknown) => Session;
  gateway: SessionManagerOptions['gateway'];
  config: SessionManagerOptions['config'];
  logger: SessionManagerOptions['logger'] | undefined;
  guildConfigs: GuildConfigStoreLike | null;
  library: LibraryStoreLike | null;
  earrapeProfiles: EarrapeProfileStoreLike | null;
  rest: RestAdapterLike | null;
  voiceStateStore: VoiceStateStoreLike | null;
  botUserId: string | null;
  awaitStageSpeaker: ((guildId: string, channelId: string) => Promise<boolean | 'promoted'>) | null;
  isVoiceJoinBlocked: ((guildId: string) => boolean) | null;
  sessions: Map<string, Session>;
  snapshotFlushHandle: NodeJS.Timeout | null;
  playerSessionListeners: Map<string, PlayerSessionListeners>;
  persistentSyncTimers: Map<string, NodeJS.Timeout>;
  pendingRestores: Map<string, PendingRestore>;
  voiceWatchdogHandle: NodeJS.Timeout | null;

  constructor(options: SessionManagerOptions) {
    super();

    this.gateway = options.gateway;
    this.config = options.config;
    this.logger = options.logger;
    this.guildConfigs = options.guildConfigs ?? null;
    this.library = options.library ?? null;
    this.earrapeProfiles = options.earrapeProfiles ?? null;
    this.rest = options.rest ?? null;
    this.voiceStateStore = options.voiceStateStore ?? null;
    this.botUserId = options.botUserId ? String(options.botUserId) : null;
    this.awaitStageSpeaker = options.awaitStageSpeaker ?? null;
    this.isVoiceJoinBlocked = null;

    this.sessions = new Map();
    this.persistentSyncTimers = new Map();
    this.snapshotFlushHandle = null;
    this.playerSessionListeners = new Map();
    this.pendingRestores = new Map();
    this.voiceWatchdogHandle = null;
    this._startSnapshotFlushLoop();
    this._startVoiceWatchdog();
    this.voiceStateStore?.on?.('change', (change) => this.handleVoiceStateChange(change));
  }

  getMemoryTelemetry(): SessionManagerMemoryTelemetry {
    let voiceConnectionsConnected = 0;
    let playersPlaying = 0;
    let snapshotDirty = 0;
    let diagnosticsActive = 0;
    let idleTimersActive = 0;
    let pendingTracksTotal = 0;
    let voiceQueuedDurationMsMax = 0;

    for (const session of this.sessions.values()) {
      if (session?.connection?.connected) voiceConnectionsConnected += 1;
      if (session?.player?.playing) playersPlaying += 1;
      if (session?.snapshot?.dirty) snapshotDirty += 1;
      if (session?.diagnostics?.timer) diagnosticsActive += 1;
      if (session?.idleTimer) idleTimersActive += 1;

      const connection = session?.connection as {
        audioSource?: { queuedDuration?: unknown };
        _pumpStats?: { pendingBufferBytes?: unknown };
      } | undefined;
      const queuedDurationMs = Number(connection?.audioSource?.queuedDuration);
      const pendingBytes = Number(connection?._pumpStats?.pendingBufferBytes);
      const pendingMs = Number.isFinite(pendingBytes) ? (pendingBytes / 192) : 0;
      const totalLeadMs = (Number.isFinite(queuedDurationMs) ? queuedDurationMs : 0) + pendingMs;
      if (totalLeadMs > 0) {
        voiceQueuedDurationMsMax = Math.max(voiceQueuedDurationMsMax, totalLeadMs);
      }

      const queuePendingSize = Number.parseInt(String(session?.player?.queue?.pendingSize ?? ''), 10);
      if (Number.isFinite(queuePendingSize) && queuePendingSize > 0) {
        pendingTracksTotal += queuePendingSize;
      } else if (Array.isArray(session?.player?.pendingTracks)) {
        pendingTracksTotal += session.player.pendingTracks.length;
      }
    }

    return {
      memory: readProcessMemoryTelemetry(),
      sessionsTotal: this.sessions.size,
      voiceConnectionsConnected,
      playersPlaying,
      snapshotDirty,
      diagnosticsActive,
      idleTimersActive,
      playerListenerEntries: this.playerSessionListeners.size,
      pendingTracksTotal,
      voiceQueuedDurationMsMax,
    };
  }

  _isSessionRestartRecoverable(session: Session | null | undefined): boolean {
    const player = session?.player ?? null;
    return Boolean(
      player?.playing
      || player?.currentTrack
      || hasPendingTracks(player)
    );
  }

  _clearPersistentSyncTimer(guildId: string): void {
    const timer = this.persistentSyncTimers.get(guildId);
    if (!timer) return;
    clearTimeout(timer);
    this.persistentSyncTimers.delete(guildId);
  }

  _syncPersistentVoiceStateSoon(guildId: string, reason = 'state_change'): void {
    if (this.persistentSyncTimers.has(guildId)) return;

    const timer = setTimeout(() => {
      this.persistentSyncTimers.delete(guildId);
      this.syncPersistentVoiceState(guildId).catch((err) => {
        this.logger?.debug?.('Failed to sync persistent voice state', {
          guildId,
          reason,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }, PERSISTENT_SYNC_DEBOUNCE_MS);

    timer.unref?.();
    this.persistentSyncTimers.set(guildId, timer);
  }

  _isVoiceModerationPermissionError(error: unknown): boolean {
    const status = Number((error as { status?: unknown; statusCode?: unknown } | null | undefined)?.status ?? (
      error as { statusCode?: unknown } | null | undefined
    )?.statusCode ?? 0);
    const message = String((error as { message?: unknown } | null | undefined)?.message ?? '').toLowerCase();
    return (
      status === 403
      || message.includes('forbidden')
      || message.includes('missing permission')
      || message.includes('missing permissions')
      || message.includes('move members')
      || message.includes('insufficient permission')
    );
  }

  _resolveSessionNotificationChannel(session: Session | null | undefined): string | null {
    const channelId = String(session?.settings?.musicLogChannelId ?? session?.textChannelId ?? '').trim();
    return channelId || null;
  }

  async _notifySessionChannel(session: Session | null | undefined, message: string): Promise<boolean> {
    const rest = this.rest;
    const channelId = this._resolveSessionNotificationChannel(session);
    if (!channelId || typeof rest?.sendMessage !== 'function') return false;

    try {
      await rest.sendMessage(channelId, {
        content: message,
        allowed_mentions: { parse: [], users: [], roles: [], replied_user: false },
        flags: SUPPRESS_NOTIFICATIONS_FLAG,
      });
      return true;
    } catch (err) {
      this.logger?.debug?.('Failed to send session notification', {
        guildId: session?.guildId ?? null,
        channelId,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  async _guildTranslator(guildId: string): Promise<Translator> {
    const guildConfig = this.guildConfigs
      ? await this.guildConfigs.get(guildId).catch(() => null)
      : null;
    return createTranslator(resolveLocale({
      guildLocale: (guildConfig?.settings as { language?: string | null } | undefined)?.language ?? null,
      fallbackLocale: this.config?.defaultLanguage ?? null,
    }));
  }

  async _handleEarrapeDetected(event: EarrapeDetectionEvent): Promise<void> {
    const guildId = String(event?.guildId ?? '').trim();
    const userId = String(event?.participantId ?? '').trim();
    const channelId = String(event?.channelId ?? '').trim() || null;
    if (!guildId || !userId) return;
    if (this.botUserId && userId === this.botUserId) return;

    const session = channelId
      ? this.get(guildId, { voiceChannelId: channelId, allowAnyGuildSession: true })
      : this.get(guildId, { allowAnyGuildSession: true });
    if (!session?.settings?.earrapeProtectionEnabled) return;

    const rest = this.rest;
    if (!rest || typeof rest.disconnectMemberFromVoice !== 'function') {
      this.logger?.warn?.('Earrape protection triggered without a voice-disconnect REST adapter', {
        guildId,
        channelId,
        participantId: userId,
      });
      const t = await this._guildTranslator(guildId);
      await this._notifySessionChannel(session, t('earrape.moderationUnavailable', { user: `<@${userId}>` }));
      return;
    }

    try {
      await rest.disconnectMemberFromVoice(guildId, userId);
      this.logger?.warn?.('Disconnected member due to earrape protection trigger', {
        guildId,
        channelId,
        participantId: userId,
        peak: event.peak,
        threshold: event.threshold,
      });
      this.emit('earrapeDetected', { session, guildId, channelId, participantId: userId, peak: event.peak });
    } catch (err) {
      this.logger?.warn?.('Failed to disconnect member after earrape protection trigger', {
        guildId,
        channelId,
        participantId: userId,
        error: err instanceof Error ? err.message : String(err),
      });
      const t = await this._guildTranslator(guildId);
      const key = this._isVoiceModerationPermissionError(err) ? 'earrape.missingMoveMembers' : 'earrape.disconnectFailed';
      const delivered = await this._notifySessionChannel(session, t(key, { user: `<@${userId}>` }));
      if (!delivered) {
        this.logger?.warn?.('Earrape protection could not report the failed disconnect', {
          guildId,
          channelId,
          participantId: userId,
          reason: key,
        });
      }
    }
  }

  _scheduleVoiceRetry(session: Session, channelId: string): void {
    this._clearVoiceRetryTimer(session);
    session.voiceRetryTimer = setTimeout(() => {
      session.voiceRetryTimer = null;
      if (!this._hasSessionInstance(session)) return;
      const connection = session.connection as Session['connection'] & {
        _runAutoReconnect?: (targetChannelId: string) => Promise<void>;
      };
      if (connection.connected) return;
      void connection._runAutoReconnect?.(channelId);
    }, PERSISTENT_VOICE_RETRY_MS);
    (session.voiceRetryTimer as NodeJS.Timeout | null)?.unref?.();
  }

  _clearVoiceRetryTimer(session: Session | null | undefined): void {
    if (!session?.voiceRetryTimer) return;
    clearTimeout(session.voiceRetryTimer as NodeJS.Timeout);
    session.voiceRetryTimer = null;
  }

  _clearKickTimer(session: Session | null | undefined): void {
    if (!session?.kickTimer) return;
    clearTimeout(session.kickTimer as NodeJS.Timeout);
    session.kickTimer = null;
    session.kickTimerMeta = null;
  }

  getKickTimerInfo(session: Session | null | undefined): { remainingSec: number; durationSec: number; requestedBy: string | null } | null {
    const meta = session?.kickTimerMeta;
    if (!session?.kickTimer || !meta) return null;
    const remainingMs = Math.max(0, meta.firesAtMs - Date.now());
    return {
      remainingSec: Math.ceil(remainingMs / 1000),
      durationSec: meta.durationSec,
      requestedBy: meta.requestedBy ?? null,
    };
  }

  scheduleKickTimer(session: Session, durationSec: number, options: { requestedBy?: string | null } = {}): { durationSec: number } {
    this._clearKickTimer(session);
    const safeDurationSec = Math.max(1, Math.floor(durationSec));
    session.kickTimerMeta = {
      firesAtMs: Date.now() + safeDurationSec * 1000,
      durationSec: safeDurationSec,
      requestedBy: options.requestedBy ? String(options.requestedBy) : null,
    };
    session.kickTimer = setTimeout(() => {
      void this._executeKickTimer(session);
    }, safeDurationSec * 1000);
    (session.kickTimer as NodeJS.Timeout | null)?.unref?.();
    return { durationSec: safeDurationSec };
  }

  cancelKickTimer(session: Session | null | undefined): boolean {
    if (!session?.kickTimer) return false;
    this._clearKickTimer(session);
    return true;
  }

  async _executeKickTimer(session: Session): Promise<void> {
    const meta = session.kickTimerMeta;
    session.kickTimer = null;
    session.kickTimerMeta = null;

    const guildId = String(session?.guildId ?? '').trim();
    const channelId = String(session?.connection?.channelId ?? '').trim();
    if (!guildId || !channelId) return;

    const rest = this.rest;
    if (!rest || typeof rest.disconnectMemberFromVoice !== 'function') {
      await this._notifySessionChannel(
        session,
        'Kick timer fired, but I cannot disconnect members because the voice moderation API is unavailable.'
      );
      return;
    }

    const store = this.voiceStateStore;
    const members = typeof store?.getUsersInChannel === 'function'
      ? store.getUsersInChannel(guildId, channelId)
      : [];
    const targets = members.filter((userId) => Boolean(userId) && (!this.botUserId || userId !== this.botUserId));

    if (!targets.length) {
      await this._notifySessionChannel(
        session,
        'Kick timer fired, but nobody was left in the voice channel to disconnect.'
      );
      return;
    }

    let disconnected = 0;
    let permissionError = false;
    let otherError = false;
    for (const userId of targets) {
      try {
        await rest.disconnectMemberFromVoice(guildId, userId);
        disconnected += 1;
      } catch (err) {
        if (this._isVoiceModerationPermissionError(err)) {
          permissionError = true;
        } else {
          otherError = true;
        }
        this.logger?.warn?.('Failed to disconnect member during kick timer', {
          guildId,
          channelId,
          userId,
          botUserId: this.botUserId,
          requestedBy: meta?.requestedBy ?? null,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    this.logger?.info?.('Kick timer executed', {
      guildId,
      channelId,
      durationSec: meta?.durationSec ?? null,
      requestedBy: meta?.requestedBy ?? null,
      targets: targets.length,
      disconnected,
    });

    if (disconnected > 0) {
      const suffix = permissionError || otherError ? ' Some members could not be disconnected.' : '';
      await this._notifySessionChannel(
        session,
        `Kick timer fired: disconnected **${disconnected}** member${disconnected === 1 ? '' : 's'} from voice.${suffix}`
      );
    } else if (permissionError) {
      await this._notifySessionChannel(
        session,
        'Kick timer fired, but the disconnect was rejected (403). This uses the same action as earrape protection. If that can remove someone but this cannot, check that I still have **Move Members** in this channel.'
      );
    } else {
      await this._notifySessionChannel(
        session,
        'Kick timer fired, but disconnecting members failed due to an API error.'
      );
    }
  }

  setBotUserId(botUserId: string | null | undefined): void {
    this.botUserId = botUserId ? String(botUserId) : null;
    for (const session of this.sessions.values()) {
      session.connection.setBotUserId?.(this.botUserId);
    }
  }

  _startVoiceWatchdog(): void {
    if (this.voiceWatchdogHandle) return;
    this.voiceWatchdogHandle = setInterval(() => {
      runVoiceWatchdogSweep(this as unknown as WatchdogHost).catch((err: unknown) => {
        this.logger?.warn?.('Voice watchdog sweep failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }, VOICE_WATCHDOG_INTERVAL_MS);
    this.voiceWatchdogHandle.unref?.();
  }

  _stopVoiceWatchdog(): void {
    if (!this.voiceWatchdogHandle) return;
    clearInterval(this.voiceWatchdogHandle);
    this.voiceWatchdogHandle = null;
  }

  handleVoiceStateChange(change: VoiceStateChange): void {
    const isBot = this.botUserId != null && String(change.userId) === this.botUserId;
    if (isBot && !change.channelId) {
      handleBotVoiceRemoval(this as unknown as WatchdogHost, change).catch((err: unknown) => {
        this.logger?.warn?.('Handling bot voice removal failed', {
          guildId: change.guildId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
    for (const session of this.listByGuild(change.guildId)) {
      const channelId = toChannelId(session.connection?.channelId);
      if (!channelId) continue;
      if (isBot) {
        if (change.channelId && change.channelId !== channelId && this._isOwnVoiceConnection(session, change.connectionId)) {
          session.connection.followMove?.(change.channelId);
        } else if (change.channelId !== channelId) {
          continue;
        }
        this._applyAutoPause(session, change.mute);
        continue;
      }
      if (change.channelId !== channelId && change.previousChannelId !== channelId) continue;
      this._applyAutoPause(session);
    }
  }

  _isOwnVoiceConnection(session: Session, connectionId: string | null | undefined): boolean {
    const id = String(connectionId ?? '').trim();
    return Boolean(id && session.connection?.connectionId === id);
  }

  _followVoiceMove(session: Session, channelId: string, previousChannelId: string | null): void {
    if (!this._hasSessionInstance(session)) return;
    const guildId = session.guildId;
    const occupied = this.listByGuild(guildId).some((other) => other !== session && (
      toChannelId(other.connection?.channelId) === channelId || toChannelId(other.targetVoiceChannelId) === channelId
    ));
    if (occupied) {
      this.logger?.warn?.('Bot was moved into a channel that already has a session, closing the moved one', {
        guildId,
        channelId,
        previousChannelId,
      });
      this.destroy(guildId, 'moved_into_busy_channel', { sessionId: session.sessionId! }).catch(() => null);
      return;
    }

    this.logger?.info?.('Bot was moved to another voice channel, following', {
      guildId,
      channelId,
      previousChannelId,
      stayInVoice: session.settings?.stayInVoiceEnabled === true,
    });
    this.adoptVoiceChannel(session, channelId);
    if (previousChannelId) {
      this.library?.deleteSessionSnapshot?.(guildId, previousChannelId)?.catch?.(() => null);
    }
    this.markSnapshotDirty(session, true);
    this.syncPersistentVoiceState(guildId).catch((err) => {
      this.logger?.debug?.('Failed to sync persistent voice state after a voice move', {
        guildId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
    this._applyAutoPause(session);
  }

  _applyAutoPause(session: Session, botMuted: boolean | null = null): void {
    const outcome = evaluateAutoPause(this, session, botMuted);
    if (!outcome) return;
    this.logger?.info?.(outcome === 'paused' ? 'Auto-paused playback' : 'Auto-resumed playback', {
      guildId: session.guildId,
      sessionId: session.sessionId ?? null,
      reasons: [...(session.autoPause?.reasons ?? [])],
    });
  }

  listByGuild(guildId: string): Session[] {
    const safeGuildId = String(guildId ?? '').trim();
    if (!safeGuildId) return [];
    return [...this.sessions.values()].filter((session) => session?.guildId === safeGuildId);
  }

  has(guildId: string, selector: SessionSelector | string | null = null): boolean {
    if (!selector) {
      return this.listByGuild(guildId).length > 0;
    }
    return Boolean(this.get(guildId, selector));
  }

  get(guildId: string, selector: SessionSelector | string | null = null): Session | null {
    const safeGuildId = String(guildId ?? '').trim();
    if (!safeGuildId) return null;

    const sessions = this.listByGuild(safeGuildId);
    if (sessions.length === 0) return null;

    const selectorObject = selector && typeof selector === 'object' ? selector : null;

    if (selector && typeof selector === 'object' && selector.sessionId) {
      const bySessionId = this.sessions.get(String(selector.sessionId)) ?? null;
      return bySessionId?.guildId === safeGuildId ? bySessionId : null;
    }

    const voiceChannelId = typeof selector === 'string'
      ? normalizeSessionChannelId(selector)
      : normalizeSessionChannelId(selectorObject?.voiceChannelId);
    if (voiceChannelId) {
      return sessions.find((session) => (
        session?.connection?.channelId === voiceChannelId
        || session?.targetVoiceChannelId === voiceChannelId
      )) ?? null;
    }

    const textChannelId = normalizeSessionChannelId(selectorObject?.textChannelId);
    if (textChannelId) {
      const matches = sessions.filter((session) => session?.textChannelId === textChannelId);
      if (matches.length === 1) return matches[0] ?? null;
    }

    if (sessions.length === 1) return sessions[0] ?? null;
    if (selectorObject?.allowAnyGuildSession) return sessions[0] ?? null;
    return null;
  }

  async ensure(guildId: string, guildConfig: GuildConfig | null = null, options: SessionSelector | null = null): Promise<Session> {
    const voiceChannelId = normalizeSessionChannelId(options?.voiceChannelId);
    const textChannelId = normalizeSessionChannelId(options?.textChannelId);
    const existing = this.get(guildId, {
      voiceChannelId,
      textChannelId,
      allowAnyGuildSession: !voiceChannelId && !textChannelId,
    });
    if (existing) {
      if (guildConfig) {
        this.applyGuildConfig(guildId, guildConfig);
      }
      return existing;
    }

    const resolvedGuildConfig = guildConfig ?? await this._loadGuildConfig(guildId);
    const voiceProfileSettings = await this._loadVoiceProfileSettings(guildId, voiceChannelId);
    const initialSettings = settingsFromGuildConfig(this.config, resolvedGuildConfig, voiceProfileSettings);

    const connectionLogger = this.logger?.child?.('voice') ?? this.logger ?? null;
    const voiceMaxBitrate = initialSettings.channelBitrateEnabled === true
      ? this.voiceStateStore?.channelBitrate?.(voiceChannelId) ?? this.config.voiceMaxBitrate
      : this.config.voiceMaxBitrate;
    const connectionOptions: ConstructorParameters<typeof VoiceConnection>[2] = {
      ...(connectionLogger ? { logger: connectionLogger } : { logger: null }),
      ...(voiceMaxBitrate != null ? { voiceMaxBitrate } : {}),
      ...(this.config.voiceConnectTimeoutMs != null ? { connectTimeoutMs: this.config.voiceConnectTimeoutMs } : {}),
      earrapeProtectionEnabled: Boolean(initialSettings.earrapeProtectionEnabled),
      e2eeEnabled: this.config.voiceE2eeEnabled === true,
      stereo: this.config.voiceStereoEnabled === true,
      botUserId: this.botUserId,
      earrapeProfileStore: this.earrapeProfiles,
      onEarrapeDetected: (event: EarrapeDetectionEvent) => this._handleEarrapeDetected(event),
      awaitSpeaker: (channelId: string) => this.awaitStageSpeaker?.(guildId, channelId) ?? Promise.resolve(true),
      p2pChannelState: (channelId: string) => this.voiceStateStore?.p2pChannelState?.(guildId, channelId, [this.botUserId]) ?? null,
    };
    const connection = new VoiceConnection(this.gateway, guildId, connectionOptions);

    const playerLogger = this.logger?.child?.('player') ?? this.logger ?? null;
    const playerOptions: ConstructorParameters<typeof MusicPlayer>[1] = {
      ...(playerLogger ? { logger: playerLogger } : {}),
      ...(this.config.ffmpegBin != null ? { ffmpegBin: this.config.ffmpegBin } : {}),
      ...(this.config.ytdlpBin != null ? { ytdlpBin: this.config.ytdlpBin } : {}),
      ...(this.config.ytdlpCookiesFile != null ? { ytdlpCookiesFile: this.config.ytdlpCookiesFile } : {}),
      ...(this.config.ytdlpCookiesFromBrowser != null ? { ytdlpCookiesFromBrowser: this.config.ytdlpCookiesFromBrowser } : {}),
      ...(this.config.ytdlpYoutubeClient != null ? { ytdlpYoutubeClient: this.config.ytdlpYoutubeClient } : {}),
      ...(this.config.ytdlpExtraArgs != null ? { ytdlpExtraArgs: this.config.ytdlpExtraArgs } : {}),
      ...(this.config.ytdlpProxyUrl != null ? { ytdlpProxyUrl: this.config.ytdlpProxyUrl } : {}),
      ...(this.config.youtubePlaylistResolver != null ? { youtubePlaylistResolver: this.config.youtubePlaylistResolver } : {}),
      ...(this.config.maxQueueSize != null ? { maxQueueSize: this.config.maxQueueSize } : {}),
      ...(this.config.maxTrackLengthHours != null ? { maxTrackLengthHours: this.config.maxTrackLengthHours } : {}),
      ...(this.config.maxPlaylistTracks != null ? { maxPlaylistTracks: this.config.maxPlaylistTracks } : {}),
      ...((resolvedGuildConfig?.settings?.volumePercent ?? this.config.defaultVolumePercent) != null
        ? { defaultVolumePercent: resolvedGuildConfig?.settings?.volumePercent ?? this.config.defaultVolumePercent }
        : {}),
      ...(this.config.minVolumePercent != null ? { minVolumePercent: this.config.minVolumePercent } : {}),
      ...(this.config.maxVolumePercent != null ? { maxVolumePercent: this.config.maxVolumePercent } : {}),
      ...(this.config.enableYtSearch != null ? { enableYtSearch: this.config.enableYtSearch } : {}),
      ...(this.config.enableYtPlayback != null ? { enableYtPlayback: this.config.enableYtPlayback } : {}),
      ...(this.config.enableSpotifyImport != null ? { enableSpotifyImport: this.config.enableSpotifyImport } : {}),
      ...(this.config.enableDeezerImport != null ? { enableDeezerImport: this.config.enableDeezerImport } : {}),
      ...(this.config.enableTidalImport != null ? { enableTidalImport: this.config.enableTidalImport } : {}),
      ...(this.config.nodeLinkEnabled != null ? { nodeLinkEnabled: this.config.nodeLinkEnabled } : {}),
      ...(this.config.nodeLinkBaseUrl != null ? { nodeLinkBaseUrl: this.config.nodeLinkBaseUrl } : {}),
      ...(this.config.nodeLinkPassword != null ? { nodeLinkPassword: this.config.nodeLinkPassword } : {}),
      ...(this.config.nodeLinkDefaultSearch != null ? { nodeLinkDefaultSearch: this.config.nodeLinkDefaultSearch } : {}),
      ...(this.config.nodeLinkMirrorSearchOrder != null ? { nodeLinkMirrorSearchOrder: this.config.nodeLinkMirrorSearchOrder } : {}),
      ...(this.config.nodeLinkRoutingMode != null ? { nodeLinkRoutingMode: this.config.nodeLinkRoutingMode } : {}),
      ...(this.config.nodeLinkRequestTimeoutMs != null ? { nodeLinkRequestTimeoutMs: this.config.nodeLinkRequestTimeoutMs } : {}),
      ...(this.config.nodeLinkStreamStartTimeoutMs != null ? { nodeLinkStreamStartTimeoutMs: this.config.nodeLinkStreamStartTimeoutMs } : {}),
      ...(this.config.spotifyClientId != null ? { spotifyClientId: this.config.spotifyClientId } : {}),
      ...(this.config.spotifyClientSecret != null ? { spotifyClientSecret: this.config.spotifyClientSecret } : {}),
      ...(this.config.spotifyRefreshToken != null ? { spotifyRefreshToken: this.config.spotifyRefreshToken } : {}),
      ...(this.config.spotifyMarket != null ? { spotifyMarket: this.config.spotifyMarket } : {}),
      ...(this.config.tidalToken != null ? { tidalToken: this.config.tidalToken } : {}),
      ...(this.config.tidalCountryCode != null ? { tidalCountryCode: this.config.tidalCountryCode } : {}),
      ...(this.config.appleMusicMediaApiToken != null ? { appleMusicMediaApiToken: this.config.appleMusicMediaApiToken } : {}),
      ...(this.config.appleMusicAutoToken != null ? { appleMusicAutoToken: this.config.appleMusicAutoToken } : {}),
      ...(this.config.appleMusicMarket != null ? { appleMusicMarket: this.config.appleMusicMarket } : {}),
      ...(this.config.soundcloudClientId != null ? { soundcloudClientId: this.config.soundcloudClientId } : {}),
      ...(this.config.soundcloudAutoClientId != null ? { soundcloudAutoClientId: this.config.soundcloudAutoClientId } : {}),
      ...(this.config.deezerArl != null ? { deezerArl: this.config.deezerArl } : {}),
      ...(this.rest?.refreshAttachmentUrls ? { refreshAttachmentUrls: (urls: string[]) => this.rest!.refreshAttachmentUrls!(urls) } : {}),
    };
    const player = new MusicPlayer(connection, playerOptions);
    player.setNormalizeEnabled(initialSettings.normalizeEnabled === true);

    const session: Session = {
      sessionId: createSessionKey(guildId, voiceChannelId),
      guildId,
      targetVoiceChannelId: voiceChannelId,
      ...(voiceProfileSettings ? { voiceProfileSettings } : {}),
      connection,
      player,
      settings: initialSettings,
      votes: {
        trackId: null,
        voters: new Set(),
      },
      createdAt: now(),
      lastActivityAt: now(),
      textChannelId: null,
      idleTimer: null,
      idleTimeoutIgnoreListeners: false,
      diagnostics: {
        timer: null,
        inFlight: false,
      },
      snapshot: {
        dirty: false,
        lastPersistAt: 0,
        inFlight: false,
      },
    };

    const playerListeners: PlayerSessionListeners = {
      tracksAdded: (tracks) => {
      if (!this._hasSessionInstance(session)) return;
      this.touch(guildId, { sessionId: session.sessionId! });
      this.markSnapshotDirty(session);
      this._syncPersistentVoiceStateSoon(guildId, 'tracks_added');
      this.emit('tracksAdded', { session, tracks });
      },

      trackStart: (track) => {
      const currentTrack = track as { id?: string | null } | null | undefined;
      if (!this._hasSessionInstance(session)) return;
      const restoredFromPersistentSession = Boolean(session.restoreState?.inProgress);
      delete session.restoreState;
      session.idleTimeoutIgnoreListeners = false;
      this._clearIdleTimer(session);
      this._resetVoteState(session, currentTrack?.id ?? null);
      this._startPlaybackDiagnostics(session);
      this.touch(guildId, { sessionId: session.sessionId! });
      this.markSnapshotDirty(session, true);
      this._syncPersistentVoiceStateSoon(guildId, 'track_start');
      this._applyAutoPause(session);
      this.emit('trackStart', { session, track, restoredFromPersistentSession });
      },

      trackEnd: (event = {}) => {
      const eventPayload = (event && typeof event === 'object' ? event : {}) as Record<string, unknown>;
      if (!this._hasSessionInstance(session)) return;
      if (!this._isSessionPlaybackActive(session)) {
        this._stopPlaybackDiagnostics(session);
      }
      this.touch(guildId, { sessionId: session.sessionId! });
      this.markSnapshotDirty(session, true);
      this._syncPersistentVoiceStateSoon(guildId, 'track_end');
      this.emit('trackEnd', { session, ...eventPayload });
      },

      trackError: (payload) => {
      const { track, error } = (payload && typeof payload === 'object'
        ? payload as { track: unknown; error: unknown }
        : { track: null, error: null });
      if (!this._hasSessionInstance(session)) return;
      this.touch(guildId, { sessionId: session.sessionId! });
      this.markSnapshotDirty(session, true);
      this._syncPersistentVoiceStateSoon(guildId, 'track_error');
      const message = String((error as { message?: unknown } | null | undefined)?.message ?? '').toLowerCase();
      const playerState = session.player as { skipRequested?: unknown; pendingSeekTrack?: unknown } | null | undefined;
      if (
        session.restoreState?.suppressStartupErrors
        && message.includes('playback pipeline exited before audio output')
      ) {
        this.logger?.debug?.('Suppressing restore startup playback error emission', {
          guildId,
          sessionId: session.sessionId ?? null,
          trackTitle: String((track as { title?: unknown } | null | undefined)?.title ?? '').trim() || null,
          error: message,
        });
        return;
      }
      if (
        message.includes('playback pipeline exited before audio output')
        && (Boolean(playerState?.skipRequested) || Boolean(playerState?.pendingSeekTrack))
      ) {
        this.logger?.debug?.('Suppressing intentional restart startup playback error emission', {
          guildId,
          sessionId: session.sessionId ?? null,
          trackTitle: String((track as { title?: unknown } | null | undefined)?.title ?? '').trim() || null,
          skipRequested: Boolean(playerState?.skipRequested),
          hasPendingSeekTrack: Boolean(playerState?.pendingSeekTrack),
        });
        return;
      }
      this.emit('trackError', { session, track, error });
      },

      queueEmpty: (event = {}) => {
      const eventPayload = (event && typeof event === 'object' ? event : {}) as Record<string, unknown>;
      if (!this._hasSessionInstance(session)) return;
      const trackActive = Boolean(session?.player?.playing || session?.player?.currentTrack);
      if (trackActive) {
        this.logger?.debug?.('Ignoring queueEmpty event while playback is still active', {
          guildId,
          playing: Boolean(session?.player?.playing),
          hasCurrentTrack: Boolean(session?.player?.currentTrack),
        });
        return;
      }

      this._stopPlaybackDiagnostics(session);
      this.touch(guildId, { sessionId: session.sessionId! });
      this.markSnapshotDirty(session, true);
      this._syncPersistentVoiceStateSoon(guildId, 'queue_empty');
      this._handleQueueEmpty(session, eventPayload).catch((err: unknown) => {
        this.logger?.warn?.('Queue empty handler failed', {
          guildId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
      },
    };

    player.on('tracksAdded', playerListeners.tracksAdded);
    player.on('trackStart', playerListeners.trackStart);
    player.on('trackEnd', playerListeners.trackEnd);
    player.on('trackError', playerListeners.trackError);
    player.on('queueEmpty', playerListeners.queueEmpty);

    connection.onMoved = (movedChannelId: string, previousChannelId: string | null) => {
      this._followVoiceMove(session, movedChannelId, previousChannelId);
    };

    connection.onReconnectFailed = (lastError: unknown, failedChannelId: string) => {
      if (!this._hasSessionInstance(session)) return;
      const retryChannelId = toChannelId(failedChannelId) ?? toChannelId(session.targetVoiceChannelId);
      if (
        session.settings?.stayInVoiceEnabled
        && retryChannelId
        && !this._isPermanentPersistentVoiceFailure(lastError as Parameters<SessionManager['_isPermanentPersistentVoiceFailure']>[0])
      ) {
        this.logger?.warn?.('Keeping 24/7 session after voice reconnect gave up, retrying later', {
          guildId,
          sessionId: session.sessionId,
          channelId: retryChannelId,
          retryInMs: PERSISTENT_VOICE_RETRY_MS,
          error: lastError instanceof Error ? lastError.message : null,
        });
        this._scheduleVoiceRetry(session, retryChannelId);
        return;
      }
      this.logger?.warn?.('Destroying session after voice reconnect gave up', {
        guildId,
        sessionId: session.sessionId,
      });
      this.destroy(guildId, 'voice_reconnect_failed', { sessionId: session.sessionId! }).catch(() => null);
    };

    this.sessions.set(session.sessionId!, session);
    this.playerSessionListeners.set(session.sessionId!, playerListeners);
    this._scheduleIdleTimeout(session);

    return session;
  }

  applyGuildConfig(guildId: string, guildConfig: GuildConfig | null) {
    const sessions = this.listByGuild(guildId);
    if (!sessions.length) return null;

    let stayInVoiceChanged = false;
    for (const session of sessions) {
      const previous = session.settings;
      session.settings = settingsFromGuildConfig(this.config, guildConfig, session.voiceProfileSettings);
      const earrapeProtectionEnabled = Boolean(session.settings.earrapeProtectionEnabled);
      if (Boolean(previous.earrapeProtectionEnabled) !== earrapeProtectionEnabled) {
        session.connection.setEarrapeProtectionEnabled?.(earrapeProtectionEnabled);
      }
      session.player.setNormalizeEnabled?.(session.settings.normalizeEnabled === true);

      if (previous.stayInVoiceEnabled !== session.settings.stayInVoiceEnabled) {
        stayInVoiceChanged = true;
        if (session.settings.stayInVoiceEnabled) {
          this._clearIdleTimer(session);
        } else {
          this._scheduleIdleTimeout(session);
        }
      }

      if (previous.volumePercent !== session.settings.volumePercent && typeof session.settings.volumePercent === 'number') {
        session.player.setVolumePercent?.(session.settings.volumePercent);
        this.markSnapshotDirty(session, true);
      }
    }

    if (stayInVoiceChanged) {
      for (const session of sessions) {
        this.markSnapshotDirty(session, true);
      }
      this.syncPersistentVoiceState(guildId).catch((err) => {
        this.logger?.debug?.('Failed to sync persistent voice state after guild config apply', {
          guildId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }

    return sessions[0] ?? null;
  }

  async refreshVoiceProfileSettings(guildId: string, selector: SessionSelector | string | null = null) {
    const session = this.get(guildId, selector);
    if (!session) return null;

    const nextVoiceProfileSettings = await this._loadVoiceProfileSettings(
      session.guildId,
      session?.connection?.channelId ?? session?.targetVoiceChannelId ?? null
    );
    session.voiceProfileSettings = nextVoiceProfileSettings;
    const previous = session.settings;
    const guildConfig = await this._loadGuildConfig(session.guildId);
    session.settings = settingsFromGuildConfig(this.config, guildConfig, session.voiceProfileSettings);
    if (Boolean(previous.earrapeProtectionEnabled) !== Boolean(session.settings.earrapeProtectionEnabled)) {
      session.connection.setEarrapeProtectionEnabled?.(Boolean(session.settings.earrapeProtectionEnabled));
    }
    session.player.setNormalizeEnabled?.(session.settings.normalizeEnabled === true);

    if (previous.stayInVoiceEnabled !== session.settings.stayInVoiceEnabled) {
      if (session.settings.stayInVoiceEnabled) {
        this._clearIdleTimer(session);
      } else {
        this._scheduleIdleTimeout(session);
      }
      this.markSnapshotDirty(session, true);
      await this.syncPersistentVoiceState(session.guildId).catch(() => null);
    }

    return session;
  }

  bindTextChannel(guildId: string, channelId: string, selector: SessionSelector | string | null = null) {
    const session = this.get(guildId, selector);
    if (!session) return null;
    session.textChannelId = channelId;
    this.markSnapshotDirty(session);
    this.syncPersistentVoiceState(guildId).catch((err) => {
      this.logger?.debug?.('Failed to sync persistent voice state after text bind', {
        guildId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
    return session;
  }

  touch(guildId: string, selector: SessionSelector | string | null = null): void {
    const session = this.get(guildId, selector);
    if (!session) return;

    session.lastActivityAt = now();
  }

  async syncPersistentVoiceState(guildId: string): Promise<boolean> {
    this._clearPersistentSyncTimer(guildId);
    if (!this.library?.patchGuildFeatureConfig) return false;

    const guildSessions = this.listByGuild(guildId);
    const persistentVoiceConnections = guildSessions
      .filter((session) => Boolean(session?.settings?.stayInVoiceEnabled))
      .map((session) => ({
        voiceChannelId: toChannelId(session?.connection?.channelId),
        textChannelId: toChannelId(session?.textChannelId),
      }))
      .filter((entry) => Boolean(entry.voiceChannelId));
    const restartRecoveryConnections = guildSessions
      .filter((session) => !session?.settings?.stayInVoiceEnabled && this._isSessionRestartRecoverable(session))
      .map((session) => ({
        voiceChannelId: toChannelId(session?.connection?.channelId),
        textChannelId: toChannelId(session?.textChannelId),
      }))
      .filter((entry) => Boolean(entry.voiceChannelId));

    const primary = persistentVoiceConnections[0] ?? null;

    await this.library.patchGuildFeatureConfig(guildId, {
      persistentVoiceConnections,
      restartRecoveryConnections,
      persistentVoiceChannelId: primary?.voiceChannelId ?? null,
      persistentTextChannelId: primary?.textChannelId ?? null,
      persistentVoiceUpdatedAt: new Date(),
    });

    return persistentVoiceConnections.length > 0 || restartRecoveryConnections.length > 0;
  }

  clearVoteSkips(guildId: string, selector: SessionSelector | string | null = null): void {
    const session = this.get(guildId, selector);
    if (!session) return;
    const currentTrack = session.player.currentTrack as { id?: string | null } | null | undefined;
    this._resetVoteState(session, currentTrack?.id ?? null);
  }

  registerVoteSkip(guildId: string, userId: string, selector: SessionSelector | string | null = null) {
    const session = this.get(guildId, selector);
    if (!session) return null;

    const currentTrack = session.player.currentTrack as { id?: string | null } | null | undefined;
    const currentTrackId = currentTrack?.id ?? null;
    if (!currentTrackId) return null;

    if (session.votes!.trackId !== currentTrackId) {
      this._resetVoteState(session, currentTrackId);
    }

    const key = String(userId);
    const before = session.votes!.voters.size;
    session.votes!.voters.add(key);

    return {
      added: session.votes!.voters.size > before,
      votes: session.votes!.voters.size,
      trackId: currentTrackId,
    };
  }

  getVoteCount(guildId: string, selector: SessionSelector | string | null = null): number {
    const session = this.get(guildId, selector);
    if (!session) return 0;
    return session.votes!.voters.size;
  }

  async destroy(guildId: string, reason = 'manual', selector: SessionSelector | null = null): Promise<boolean> {
    const sessions = selector ? [this.get(guildId, selector)].filter((session): session is Session => session != null) : this.listByGuild(guildId);
    if (!sessions.length) return false;
    const skipSnapshotPersist = selector?.skipSnapshotPersist === true;

    for (const session of sessions) {
      if (reason === 'shutdown' && !skipSnapshotPersist) {
        await this.persistSessionSnapshot(session, { force: true }).catch(() => null);
      }

      const voiceChannelId = toChannelId(session?.connection?.channelId) ?? toChannelId(session?.targetVoiceChannelId);
      this.sessions.delete(session.sessionId!);
      this._stopPlaybackDiagnostics(session);
      this._clearIdleTimer(session);
      this._clearKickTimer(session);
      this._clearVoiceRetryTimer(session);

      const interruptedTrackEnd = interruptedTrackEndPayload(session, reason);

      try {
        session.player.stop?.();
      } catch {
        // ignore player stop errors during cleanup
      }

      this._detachPlayerListeners(session);

      await session.connection.disconnect?.().catch(() => null);
      if (interruptedTrackEnd) this.emit('trackEnd', interruptedTrackEnd);
      this.emit('destroyed', { session, reason });

      if (reason !== 'shutdown' && voiceChannelId) {
        await this.library?.deleteSessionSnapshot?.(session.guildId, voiceChannelId).catch(() => null);
      }
    }

    if (reason === 'shutdown') {
      return true;
    }

    await this.syncPersistentVoiceState(guildId).catch((err) => {
      this.logger?.debug?.('Failed to sync persistent voice state during session destroy', {
        guildId,
        reason,
        error: err instanceof Error ? err.message : String(err),
      });
    });

    return true;
  }

  _detachPlayerListeners(session: Session): void {
    const sessionId = String(session?.sessionId ?? '').trim();
    if (!sessionId) return;

    const listeners = this.playerSessionListeners.get(sessionId);
    this.playerSessionListeners.delete(sessionId);
    if (!listeners) return;

    const player = session.player as {
      off?: (event: string, listener: (...args: unknown[]) => void) => unknown;
      removeListener?: (event: string, listener: (...args: unknown[]) => void) => unknown;
      removeAllListeners?: (event?: string) => unknown;
    } | null | undefined;
    if (!player) return;

    const detach = (event: string, listener: (...args: unknown[]) => void) => {
      if (typeof player.off === 'function') {
        player.off(event, listener);
        return;
      }
      if (typeof player.removeListener === 'function') {
        player.removeListener(event, listener);
        return;
      }
      player.removeAllListeners?.(event);
    };

    detach('tracksAdded', listeners.tracksAdded);
    detach('trackStart', listeners.trackStart);
    detach('trackEnd', listeners.trackEnd);
    detach('trackError', listeners.trackError);
    detach('queueEmpty', listeners.queueEmpty);
  }

  async shutdown(): Promise<void> {
    this._stopVoiceWatchdog();
    this.pendingRestores.clear();
    const sessions = [...this.sessions.values()];
    const guildIds = [...new Set([
      ...sessions.map((session) => String(session?.guildId ?? '').trim()).filter(Boolean),
      ...this.persistentSyncTimers.keys(),
    ])];

    for (const session of sessions) {
      await this.persistSessionSnapshot(session, { force: true }).catch(() => null);
    }

    for (const guildId of guildIds) {
      await this.syncPersistentVoiceState(guildId).catch(() => null);
    }

    for (const session of sessions) {
      if (!this._hasSessionInstance(session)) continue;
      await this.destroy(session.guildId, 'shutdown', {
        sessionId: session.sessionId!,
        skipSnapshotPersist: true,
      });
    }
  }

  _ownsGuild(guildId: unknown) {
    return guildBelongsToShard(guildId, shardAssignmentFromConfig(this.config));
  }

  async restorePersistentVoiceSessions() {
    if (!this.library?.listPersistentVoiceConnections) return [];

    const bindings = await this.library.listPersistentVoiceConnections().catch((err) => {
      this.logger?.warn?.('Failed to load persistent voice bindings', {
        error: err instanceof Error ? err.message : String(err),
      });
      return [];
    });

    const results: PersistentRestoreResult[] = [];
    let restoreIndex = 0;
    for (const binding of bindings) {
      const guildId = String(binding?.guildId ?? '').trim();
      const voiceChannelId = toChannelId(binding?.voiceChannelId);
      const textChannelId = normalizeSessionChannelId(binding?.textChannelId);
      if (!guildId || !voiceChannelId) continue;
      if (!this._ownsGuild(guildId)) continue;

      if (restoreIndex > 0) await delay(PERSISTENT_RESTORE_STAGGER_MS);
      restoreIndex += 1;

      const result = await this._restorePersistentBinding({ guildId, voiceChannelId, textChannelId });
      results.push(result);
      if (!result.restored && !result.permanent) {
        queuePendingRestore(this as unknown as WatchdogHost, { guildId, voiceChannelId, textChannelId });
      }
    }

    return results;
  }

  async _restorePersistentBinding(binding: { guildId: string; voiceChannelId: string; textChannelId: string | null }): Promise<PersistentRestoreResult> {
    const { guildId, voiceChannelId, textChannelId } = binding;
    const guildConfig = await this._loadGuildConfig(guildId);

    const channelState = await this._inspectPersistentVoiceChannel(guildId, voiceChannelId);
    if (channelState === 'missing') {
      await this._clearPersistentVoiceBinding(guildId, voiceChannelId).catch(() => null);
      return { guildId, voiceChannelId, textChannelId, restored: false, permanent: true, reason: 'voice_channel_missing' };
    }

    if (this.isVoiceJoinBlocked?.(guildId)) {
      return { guildId, voiceChannelId, textChannelId, restored: false, permanent: false, reason: 'bot_timed_out' };
    }

    const hadSession = this.has(guildId, { voiceChannelId });
    const session = await this.ensure(guildId, guildConfig, { voiceChannelId, textChannelId });
    if (textChannelId) {
      session.textChannelId = textChannelId;
    }

    if (session.connection.connected && session.connection.channelId === voiceChannelId) {
      await this.restoreSessionSnapshot(session).catch((err: unknown) => {
        this.logger?.warn?.('Failed to restore persistent playback snapshot', {
          guildId,
          channelId: voiceChannelId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
      await this.syncPersistentVoiceState(guildId).catch(() => null);
      return { guildId, voiceChannelId, textChannelId, restored: true, permanent: false, reason: 'already_connected' };
    }

    try {
      if (typeof session.connection.connect !== 'function') {
        throw new Error('Session connection cannot connect.');
      }
      let lastConnectError: unknown = null;
      for (let attempt = 1; attempt <= PERSISTENT_RESTORE_CONNECT_RETRY_ATTEMPTS; attempt += 1) {
        try {
          await session.connection.connect(voiceChannelId);
          lastConnectError = null;
          break;
        } catch (err) {
          lastConnectError = err;
          const shouldRetry = (
            attempt < PERSISTENT_RESTORE_CONNECT_RETRY_ATTEMPTS
            && isRetryablePersistentRestoreConnectFailure(err)
          );
          if (!shouldRetry) {
            throw err;
          }
          this.logger?.warn?.('Retrying persistent voice session restore after transient voice connect failure', {
            guildId,
            channelId: voiceChannelId,
            attempt,
            maxAttempts: PERSISTENT_RESTORE_CONNECT_RETRY_ATTEMPTS,
            error: err instanceof Error ? err.message : String(err),
          });
          await session.connection.disconnect?.().catch(() => null);
          await delay(persistentRestoreRetryDelayMs(attempt));
        }
      }
      if (lastConnectError) {
        throw lastConnectError;
      }
      await this.restoreSessionSnapshot(session).catch((err: unknown) => {
        this.logger?.warn?.('Failed to restore persistent playback snapshot', {
          guildId,
          channelId: voiceChannelId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
      await this.syncPersistentVoiceState(guildId).catch(() => null);
      this.logger?.info?.('Restored persistent voice session', {
        guildId,
        channelId: voiceChannelId,
        textChannelId,
      });
      return { guildId, voiceChannelId, textChannelId, restored: true, permanent: false, reason: 'connected' };
    } catch (err) {
      this.logger?.warn?.('Failed to restore persistent voice session', {
        guildId,
        channelId: voiceChannelId,
        error: err instanceof Error ? err.message : String(err),
      });

      const permanent = this._isPermanentPersistentVoiceFailure(err);
      if (permanent) {
        await this._clearPersistentVoiceBinding(guildId, voiceChannelId).catch(() => null);
      }

      if (!hadSession) {
        await this.destroy(guildId, 'restore_failed', { sessionId: session.sessionId! }).catch(() => null);
      }
      return {
        guildId,
        voiceChannelId,
        textChannelId,
        restored: false,
        permanent,
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }

}

Object.assign(SessionManager.prototype, runtimeMethods);




