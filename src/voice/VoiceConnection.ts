import type { EventEmitter } from 'node:events';
import {
  AudioStream,
  AudioFrame,
  AudioSource,
  DisconnectReason,
  EncryptionType,
  LocalAudioTrack,
  Room,
  RoomEvent,
  type RoomOptions,
  TrackKind,
  TrackPublishOptions,
  TrackSource,
} from '@livekit/rtc-node';
import {
  describeAudioFeatures,
  disposeHandle,
  describeConnectFailure,
  disposeParticipantHandles,
  toVoiceRoomUrl,
  type FfiClientEmitterLike,
  type InternalParticipantLike,
  type InternalRoomLike,
} from './livekitRoom.ts';
import { loadFluxerVoiceNative } from './fluxerVoice/native.ts';
import { FluxerVoiceAudioSource, FluxerVoiceRoom, FluxerVoiceTrack } from './fluxerVoice/room.ts';
import type { RemoteAudio } from './fluxerVoice/session.ts';
import { audioPriority } from './audioPriority.ts';
import { stereoSignal } from './stereoSignal.ts';
import {
  CAPTURE_FRAME_MAX_RETRIES,
  CAPTURE_FRAME_RETRY_DELAY_MS,
  BYTES_PER_FRAME,
  CHANNELS,
  FRAME_DURATION_MS,
  MAX_QUEUE_MS,
  PUMP_IDLE_WAIT_MS,
  QUEUE_REFILL_HEADROOM_MS,
  SAMPLE_RATE,
  SAMPLES_PER_CHANNEL,
  SAMPLES_PER_FRAME,
  TARGET_QUEUE_MS,
  createPumpAbortedError,
  isClosedSourceError,
  isFatalCaptureError,
  isPcmReadableLike,
  isPumpShutdownError,
  toBufferChunk,
  type PcmReadableLike,
} from './pcmAudio.ts';
import {
  EARRAPE_CONFIDENCE_TRIGGER,
  EARRAPE_PROFILE_SYNC_INTERVAL_MS,
  computeFrameMetrics,
  createParticipantAudioState,
  evaluateParticipantFrame,
  toInt16Samples,
  type AudioFrameLike,
  type EarrapeDetectionEvent,
  type EarrapeDetectionHandler,
  type EarrapeFrameMetrics,
  type EarrapeParticipantState,
  type EarrapeTriggerDecision,
} from './earrapeDetection.ts';
import {
  collectTransportStats,
  createPumpStats,
  resolvePublisherPeerConnection,
  summarizePumpStats,
  type PumpStats,
} from './voiceStats.ts';
import {
  GATEWAY_OFFLINE_MESSAGE,
  STAGE_SPEAKER_TIMEOUT_MESSAGE,
  VOICE_P2P_CONSENT_REQUIRED,
  VOICE_SERVER_TIMEOUT_MESSAGE,
  isFinalVoiceJoinRefusal,
  isTrackPublishDenied,
  isVoiceJoinRefusal,
  p2pJoinRefusal,
  parseVoiceJoinRefusal,
  reportVoiceConnectFailure,
  voiceJoinQueueDelayMs,
  withVoiceJoinSlot,
  type GatewayErrorPayload,
  type VoiceJoinQueuedPayload,
  type VoiceP2pChannelState,
} from './voiceJoin.ts';
import type { LoggerLike } from '../types/core.ts';
import type { EarrapeProfileSnapshot, EarrapeProfileStoreLike } from '../types/domain.ts';
import { reportStabilitySignal } from '../monitoring/stabilitySignals.ts';

const VOICE_STATE_RESET_SETTLE_MS = 400;
const RECONNECT_MAX_ATTEMPTS = 5;
const RECONNECT_BASE_DELAY_MS = 1_000;
const RECONNECT_MAX_DELAY_MS = 30_000;
const GATEWAY_RECOVERY_MAX_WAIT_MS = 30 * 60_000;
const GATEWAY_RECOVERY_POLL_MS = 1_000;
const GATEWAY_RECOVERY_SETTLE_MIN_MS = 3_000;
const GATEWAY_RECOVERY_SETTLE_MAX_MS = 15_000;
const PLAYBACK_DRAIN_MAX_WAIT_MS = 3_000;
const PLAYBACK_DRAIN_POLL_MS = 20;
const SELF_MUTE_SETTLE_MS = 400;

export { toVoiceRoomUrl, FRAME_DURATION_MS };
export { VoiceJoinRefusedError, isVoiceJoinRefusal } from './voiceJoin.ts';
export type { EarrapeDetectionEvent };

export { GATEWAY_OFFLINE_MESSAGE, STAGE_SPEAKER_TIMEOUT_MESSAGE };

type VoiceConnectionOptions = {
  logger?: {
    warn?: (message: string, meta?: Record<string, unknown>) => void;
    info?: (message: string, meta?: Record<string, unknown>) => void;
    error?: (message: string, meta?: Record<string, unknown>) => void;
    debug?: (message: string, meta?: Record<string, unknown>) => void;
  } | null;
  connectTimeoutMs?: number;
  voiceMaxBitrate?: number;
  earrapeProtectionEnabled?: boolean;
  e2eeEnabled?: boolean;
  stereo?: boolean;
  botUserId?: string | null;
  onEarrapeDetected?: EarrapeDetectionHandler | null;
  earrapeProfileStore?: EarrapeProfileStoreLike | null;
  autoReconnectEnabled?: boolean;
  awaitSpeaker?: ((channelId: string) => Promise<boolean | 'promoted'>) | null;
  p2pChannelState?: ((channelId: string) => VoiceP2pChannelState | null) | null;
};

type VoiceServerUpdate = {
  guild_id?: string;
  channel_id?: string;
  connection_id?: string;
  endpoint?: string;
  token?: string;
  shard?: number | null;
  e2ee_key?: string;
  fluxer_voice?: boolean;
};

type VoiceRoom = Room | FluxerVoiceRoom;

type GatewayConnectionState = {
  socketOpen: boolean;
  readyState: number | null;
  hasSession: boolean;
  reconnectAttempts: number;
  heartbeatLatencyMs: number | null;
};

type GatewayLike = {
  joinVoice: (
    guildId: string,
    channelId: string,
    options?: { selfDeaf?: boolean; selfMute?: boolean; connectionId?: string | null },
  ) => boolean | void;
  leaveVoice: (guildId: string, connectionId?: string | null) => boolean | void;
  describeConnectionState?: () => GatewayConnectionState;
  on: (event: string, listener: (data: GatewayEventPayload) => void) => void;
  off: (event: string, listener: (data: GatewayEventPayload) => void) => void;
};

type GatewayEventPayload = VoiceServerUpdate & VoiceJoinQueuedPayload & GatewayErrorPayload;

type RemoteParticipantLike = {
  identity?: unknown;
};

export class VoiceConnection {
  [key: string]: unknown;
  gateway: GatewayLike;
  guildId: string;
  channelId: string | null;
  connectionId: string | null;
  awaitSpeaker: ((channelId: string) => Promise<boolean | 'promoted'>) | null;
  p2pChannelState: ((channelId: string) => VoiceP2pChannelState | null) | null;
  logger: VoiceConnectionOptions['logger'];
  connectTimeoutMs: number;
  voiceMaxBitrate: number;
  room: VoiceRoom | null;
  connectingPromise: Promise<void> | null;
  audioSource: AudioSource | FluxerVoiceAudioSource | null;
  audioTrack: LocalAudioTrack | FluxerVoiceTrack | null;
  audioTrackSid: string | null;
  publishDenied: boolean;
  currentAudioStream: PcmReadableLike | null;
  audioPumpToken: number;
  playbackPaused: boolean;
  selfMuted: boolean;
  _sentSelfMute: boolean;
  _selfMuteTimer: ReturnType<typeof setTimeout> | null;
  pauseWaiters: Array<() => void>;
  _transportStatsState: { bytesSent: number; tsMs: number } | null;
  _pumpStats: PumpStats;
  _pumpStatsSample: { tsMs: number; bytesIn: number; framesCaptured: number } | null;
  roomDisconnectedListener: ((reason?: unknown) => void) | null;
  roomTrackSubscribedListener: ((track: unknown, publication: unknown, participant: unknown) => void) | null;
  roomTrackUnsubscribedListener: ((track: unknown, publication: unknown, participant: unknown) => void) | null;
  roomParticipantDisconnectedListener: ((participant: unknown) => void) | null;
  earrapeProtectionEnabled: boolean;
  stereo: boolean;
  e2eeEnabled: boolean;
  botUserId: string | null;
  onEarrapeDetected: EarrapeDetectionHandler | null;
  remoteAudioMonitorToken: number;
  participantAudioStates: Map<string, EarrapeParticipantState>;
  earrapeProfileStore: EarrapeProfileStoreLike | null;
  onAudioPumpFatalError: (() => void) | null;
  onReconnected: (() => void) | null;
  onMoved: ((channelId: string, previousChannelId: string | null) => void) | null;
  _grantListener: ((data: GatewayEventPayload) => void) | null;
  _grantSwap: Promise<void> | null;
  _pendingGrant: VoiceServerUpdate | null;
  _activeGrantToken: string | null;
  lastEndpoint: string | null;
  _rejoinAfterGrantSwap: string | null;
  onReconnectFailed: ((lastError: unknown, channelId: string) => void) | null;
  autoReconnectEnabled: boolean;
  _hasConnectedBefore: boolean;
  _audioFeaturesLogged: boolean;
  _needsVoiceStateReset: boolean;
  _reconnectToken: number;
  _reconnectInProgress: boolean;
  _reconnectMaxAttempts: number;
  _reconnectBaseDelayMs: number;
  _reconnectMaxDelayMs: number;
  _gatewayRecoveryMaxWaitMs: number;
  _gatewayRecoveryPollMs: number;
  _gatewayRecoverySettleMinMs: number;
  _gatewayRecoverySettleMaxMs: number;
  constructor(gateway: GatewayLike, guildId: string, options: VoiceConnectionOptions = {}) {
    this.gateway = gateway;
    this.guildId = guildId;
    this.logger = options.logger;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 15_000;
    this.voiceMaxBitrate = Number.isFinite(options.voiceMaxBitrate)
      ? Math.max(24_000, Math.min(320_000, Math.trunc(options.voiceMaxBitrate ?? 192_000)))
      : 192_000;

    this.room = null;
    this.connectingPromise = null;
    this.channelId = null;
    this.connectionId = null;
    this.awaitSpeaker = options.awaitSpeaker ?? null;
    this.p2pChannelState = options.p2pChannelState ?? null;
    this.audioSource = null;
    this.audioTrack = null;
    this.audioTrackSid = null;
    this.publishDenied = false;

    this.currentAudioStream = null;
    this.audioPumpToken = 0;
    this.playbackPaused = false;
    this.selfMuted = false;
    this._sentSelfMute = false;
    this._selfMuteTimer = null;
    this.pauseWaiters = [];
    this._transportStatsState = null;
    this._pumpStats = this._createPumpStats();
    this._pumpStatsSample = null;
    this.roomDisconnectedListener = null;
    this.roomTrackSubscribedListener = null;
    this.roomTrackUnsubscribedListener = null;
    this.roomParticipantDisconnectedListener = null;
    this.earrapeProtectionEnabled = options.earrapeProtectionEnabled === true;
    this.e2eeEnabled = options.e2eeEnabled === true;
    this.stereo = options.stereo === true;
    this.botUserId = String(options.botUserId ?? '').trim() || null;
    this.onEarrapeDetected = options.onEarrapeDetected ?? null;
    this.earrapeProfileStore = options.earrapeProfileStore ?? null;
    this.remoteAudioMonitorToken = 0;
    this.participantAudioStates = new Map();
    this.onAudioPumpFatalError = null;
    this.onReconnected = null;
    this.onMoved = null;
    this._grantListener = null;
    this._grantSwap = null;
    this._pendingGrant = null;
    this._activeGrantToken = null;
    this.lastEndpoint = null;
    this._rejoinAfterGrantSwap = null;
    this.onReconnectFailed = null;
    this.autoReconnectEnabled = options.autoReconnectEnabled !== false;
    this._hasConnectedBefore = false;
    this._audioFeaturesLogged = false;
    this._needsVoiceStateReset = false;
    this._reconnectToken = 0;
    this._reconnectInProgress = false;
    this._reconnectMaxAttempts = RECONNECT_MAX_ATTEMPTS;
    this._reconnectBaseDelayMs = RECONNECT_BASE_DELAY_MS;
    this._reconnectMaxDelayMs = RECONNECT_MAX_DELAY_MS;
    this._gatewayRecoveryMaxWaitMs = GATEWAY_RECOVERY_MAX_WAIT_MS;
    this._gatewayRecoveryPollMs = GATEWAY_RECOVERY_POLL_MS;
    this._gatewayRecoverySettleMinMs = GATEWAY_RECOVERY_SETTLE_MIN_MS;
    this._gatewayRecoverySettleMaxMs = GATEWAY_RECOVERY_SETTLE_MAX_MS;
  }

  get connected() {
    return Boolean(this.room?.isConnected);
  }

  get engine(): 'fluxer_voice' | 'livekit' {
    return this.room instanceof FluxerVoiceRoom ? 'fluxer_voice' : 'livekit';
  }

  get isStreaming() {
    return Boolean(this.currentAudioStream);
  }

  setEarrapeProtectionEnabled(enabled: unknown) {
    const next = enabled === true;
    if (this.earrapeProtectionEnabled === next) return;

    this.earrapeProtectionEnabled = next;
    if (this.room instanceof FluxerVoiceRoom) this.room.setReceiveAudio(next);
    this._setRemoteAudioSubscribed(next);
    if (next) {
      this._monitorSubscribedRemoteAudio();
    } else {
      this.remoteAudioMonitorToken += 1;
      this._resetEarrapeStates();
    }

    this._syncVoiceDeafState();
  }

  _eachRemotePublication(visit: (publication: unknown) => void) {
    const room = this.room as {
      remoteParticipants?: Map<unknown, unknown> | Iterable<[unknown, unknown]>;
    } | null;
    const participants = room?.remoteParticipants;
    if (!participants) return;

    const entries = typeof (participants as Map<unknown, unknown>).values === 'function'
      ? Array.from((participants as Map<unknown, unknown>).values())
      : Array.from(participants as Iterable<[unknown, unknown]>, (entry) => entry?.[1]);

    for (const participant of entries) {
      const publications = (participant as {
        trackPublications?: Map<unknown, unknown>;
      } | null)?.trackPublications;
      if (!publications?.values) continue;
      for (const publication of publications.values()) {
        visit(publication);
      }
    }
  }

  _setRemoteAudioSubscribed(subscribed: boolean) {
    this._eachRemotePublication((publication) => {
      const setSubscribed = (publication as {
        setSubscribed?: (value: boolean) => unknown;
      } | null)?.setSubscribed;
      if (typeof setSubscribed !== 'function') return;
      try {
        setSubscribed.call(publication, subscribed);
      } catch (err) {
        this.logger?.debug?.('Changing the remote audio subscription failed', {
          guildId: this.guildId,
          subscribed,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });
  }

  _monitorSubscribedRemoteAudio() {
    const room = this.room as {
      remoteParticipants?: Map<unknown, unknown> | Iterable<[unknown, unknown]>;
    } | null;
    const participants = room?.remoteParticipants;
    if (!participants) return;

    const entries = typeof (participants as Map<unknown, unknown>).values === 'function'
      ? Array.from((participants as Map<unknown, unknown>).values())
      : Array.from(participants as Iterable<[unknown, unknown]>, (entry) => entry?.[1]);

    for (const participant of entries) {
      const publications = (participant as {
        trackPublications?: Map<unknown, unknown>;
      } | null)?.trackPublications;
      if (!publications?.values) continue;

      for (const publication of publications.values()) {
        const track = (publication as { track?: unknown } | null)?.track;
        if (!track) continue;
        this._monitorRemoteAudioTrack(track, participant).catch(() => null);
      }
    }
  }

  setBotUserId(botUserId: unknown) {
    this.botUserId = String(botUserId ?? '').trim() || null;
  }

  setEarrapeDetectionHandler(handler: EarrapeDetectionHandler | null | undefined) {
    this.onEarrapeDetected = handler ?? null;
  }

  async connect(channelId: string, options: { stayWhenPublishDenied?: boolean } = {}) {
    if (!channelId) {
      throw new Error('Missing voice channel id.');
    }

    if (!this._reconnectInProgress) {
      this._cancelAutoReconnect();
    }

    const stayWhenPublishDenied = options.stayWhenPublishDenied === true;
    if (this.connected && !(stayWhenPublishDenied && this.publishDenied)) {
      this.channelId = channelId;
      this._syncVoiceDeafState();
      return;
    }

    if (this.connectingPromise) {
      return this.connectingPromise;
    }

    const attempt = this._connect(channelId, stayWhenPublishDenied).catch((err: unknown) => {
      reportVoiceConnectFailure(err);
      throw err;
    }).finally(() => {
      this.connectingPromise = null;
    });
    this.connectingPromise = attempt;
    return attempt;
  }

  async _discardStaleRoom() {
    const room = this.room;
    if (!room) return false;
    this._detachRoomListeners();
    await room.disconnect?.().catch(() => null);
    this._detachRoomFfiListener(room);
    this._resetRoomPreConnectEvents(room);
    this._disposeRoomHandles(room);
    (room as EventEmitter | null)?.removeAllListeners?.();
    await this._closeAudioResources();
    this.room = null;
    return true;
  }

  _resetGatewayVoiceState(): boolean {
    try {
      return this._releaseGatewayVoiceState();
    } catch (err) {
      this.logger?.debug?.('Releasing the gateway voice state failed', {
        guildId: this.guildId,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  _releaseGatewayVoiceState(): boolean {
    const connectionId = this.connectionId;
    this.connectionId = null;

    if (!connectionId) {
      this.logger?.debug?.('Skipped a voice leave because no connection id is known', {
        guildId: this.guildId,
        channelId: this.channelId,
      });
      return false;
    }

    this.gateway.leaveVoice(this.guildId, connectionId);
    return true;
  }

  async _connect(channelId: string, stayWhenPublishDenied = false) {
    this._stopListeningForGrants();
    const p2pRefusal = p2pJoinRefusal(this.p2pChannelState?.(channelId));
    if (p2pRefusal) {
      this.logger?.warn?.('Skipped a voice join into a peer-to-peer channel', {
        guildId: this.guildId,
        channelId,
        rtcP2p: p2pRefusal.rtcP2p,
      });
      throw p2pRefusal;
    }

    const hadStaleRoom = await this._discardStaleRoom();

    if ((hadStaleRoom || this._needsVoiceStateReset) && this._resetGatewayVoiceState()) {
      await new Promise<void>((resolve) => setTimeout(resolve, VOICE_STATE_RESET_SETTLE_MS));
    }

    this._needsVoiceStateReset = true;
    this._audioFeaturesLogged = false;
    this.publishDenied = false;
    this._clearSelfMuteTimer();
    this.selfMuted = false;
    this._sentSelfMute = false;
    let update: VoiceServerUpdate;
    try {
      update = await withVoiceJoinSlot(this.gateway, () => this._sendJoinAndWait(channelId));
    } catch (err) {
      if (!(err instanceof Error && err.message === GATEWAY_OFFLINE_MESSAGE)) this._resetGatewayVoiceState();
      if (isVoiceJoinRefusal(err) && err.code === VOICE_P2P_CONSENT_REQUIRED) {
        err.rtcP2p = this.p2pChannelState?.(channelId)?.rtcP2p === true;
      }
      throw err;
    }

    this.connectionId = update.connection_id ?? null;
    const endpoint = update.endpoint;
    const token = update.token;

    if (!endpoint || !token) {
      this._resetGatewayVoiceState();
      throw new Error('Voice server response is missing endpoint or token.');
    }

    const roomUrl = toVoiceRoomUrl(endpoint);

    const room = this._createRoom(update);
    this.room = room;
    this._attachRoomListeners(room);
    const laterGrants: VoiceServerUpdate[] = [];
    const onLaterGrant = (data: VoiceServerUpdate) => {
      if (data?.guild_id === this.guildId && (!data.channel_id || data.channel_id === channelId)) laterGrants.push(data);
    };
    this.gateway.on('VOICE_SERVER_UPDATE', onLaterGrant);

    try {
      await this._joinRoom(room, update, channelId);
      this._activeGrantToken = token;
      this.lastEndpoint = endpoint;
      this.channelId = channelId;
      const speaker = this.awaitSpeaker ? await this.awaitSpeaker(channelId) : true;
      if (!speaker) throw new Error(STAGE_SPEAKER_TIMEOUT_MESSAGE);
      await this._adoptSpeakerGrant(channelId, update, laterGrants, speaker === 'promoted');
      if (stayWhenPublishDenied) await this.retryPublish();
      else await this._ensureAudioTrack();
      this._syncVoiceDeafState();
    } catch (err) {
      await this._cleanupFailedConnect(this.room ?? room);
      this._resetGatewayVoiceState();
      throw this._describeConnectFailure(err, endpoint, roomUrl);
    } finally {
      this.gateway.off('VOICE_SERVER_UPDATE', onLaterGrant);
    }

    this._listenForGrants();
    const wasConnectedBefore = this._hasConnectedBefore;
    this._hasConnectedBefore = true;

    this.logger?.info?.('Voice connection established', {
      guildId: this.guildId,
      endpoint,
      ...(update.fluxer_voice === true ? { engine: 'fluxer_voice' } : {}),
      encrypted: update.fluxer_voice === true || Boolean(this.e2eeEnabled && update.e2ee_key),
      ...(this.publishDenied ? { publishDenied: true } : {}),
    });

    if (wasConnectedBefore && !this.publishDenied) {
      try {
        this.onReconnected?.();
      } catch {
        // resume hook failures must not break the connect path
      }
    }
  }

  async _sendJoinAndWait(channelId: string): Promise<VoiceServerUpdate> {
    const join = () => this.gateway.joinVoice(this.guildId, channelId, {
      selfDeaf: !this.earrapeProtectionEnabled,
    });

    if (join() === false) {
      this._needsVoiceStateReset = false;
      this.logger?.warn?.('Voice join was not sent because the gateway socket is not open', {
        guildId: this.guildId,
        channelId,
        ...(this.gateway.describeConnectionState?.() ?? {}),
      });
      throw new Error(GATEWAY_OFFLINE_MESSAGE);
    }

    return this._waitForVoiceServer(channelId, join);
  }

  async forceRejoin(channelId: string) {
    this._cancelAutoReconnect();
    this.connectionId = null;
    this._needsVoiceStateReset = false;
    await this._discardStaleRoom();
    this.channelId = channelId;
    await this._runAutoReconnect(channelId);
  }

  async disconnect() {
    this._cancelAutoReconnect();
    this._stopListeningForGrants();
    this._pendingGrant = null;
    this._rejoinAfterGrantSwap = null;
    this._clearSelfMuteTimer();
    this._stopAudioPump();
    this._stopRemoteAudioMonitoring();
    this._releaseGatewayVoiceState();

    const room = this.room;
    this._detachRoomListeners();
    await room?.disconnect().catch(() => null);
    this._detachRoomFfiListener(room);
    this._resetRoomPreConnectEvents(room);
    this._disposeRoomHandles(room);
    (room as EventEmitter | null)?.removeAllListeners?.();
    await this._closeAudioResources();

    this.room = null;
    this.channelId = null;
    this._needsVoiceStateReset = false;
  }

  _describeConnectFailure(err: unknown, endpoint: string, roomUrl: string): Error {
    return describeConnectFailure(err, endpoint, roomUrl, (meta) => {
      this.logger?.error?.('Voice connection failed', { guildId: this.guildId, ...meta });
    });
  }

  async _adoptSpeakerGrant(channelId: string, initial: VoiceServerUpdate, laterGrants: VoiceServerUpdate[], promoted = false) {
    if (initial.fluxer_voice === true) return;
    for (let waited = 0; promoted && !laterGrants.length && waited < 3_000; waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
    if (initial.shard == null && !laterGrants.length) return;
    const grant = laterGrants.at(-1) ?? await this._waitForVoiceServer(channelId);
    await this._swapRoom(grant);
    this.logger?.info?.('Moved to the main stage room', { guildId: this.guildId, channelId });
  }

  async _signalUrl(roomUrl: string): Promise<string> {
    if (!this.stereo) return roomUrl;
    try {
      return await stereoSignal.urlFor(roomUrl);
    } catch (err) {
      this.logger?.warn?.('Stereo is not available, playing in mono', {
        guildId: this.guildId,
        error: err instanceof Error ? err.message : String(err),
      });
      return roomUrl;
    }
  }

  _roomOptions(grant: VoiceServerUpdate): RoomOptions {
    const options: RoomOptions = { autoSubscribe: this.earrapeProtectionEnabled, dynacast: false };
    const key = String(grant?.e2ee_key ?? '').trim();
    if (!this.e2eeEnabled || !key) return options;
    return {
      ...options,
      encryption: {
        keyProviderOptions: { sharedKey: new TextEncoder().encode(key) },
        encryptionType: EncryptionType.GCM,
      },
    };
  }

  async _swapRoom(grant: VoiceServerUpdate, beforeTeardown: (() => Promise<void>) | null = null) {
    if (!grant.endpoint || !grant.token) throw new Error('Voice server response is missing endpoint or token.');

    const previous = this.room;
    this._stopRemoteAudioMonitoring();
    this._detachRoomListeners();
    const room = this._createRoom(grant);
    this.room = room;
    this._attachRoomListeners(room);
    try {
      await this._joinRoom(room, grant, this.channelId);
      await beforeTeardown?.();
    } finally {
      await previous?.disconnect?.().catch(() => null);
      this._detachRoomFfiListener(previous);
      this._resetRoomPreConnectEvents(previous);
      this._disposeRoomHandles(previous);
      (previous as EventEmitter | null)?.removeAllListeners?.();
    }
    this.connectionId = grant.connection_id ?? this.connectionId;
    this._activeGrantToken = grant.token;
  }

  _listenForGrants() {
    this._stopListeningForGrants();
    const listener = (data: GatewayEventPayload) => this._onGrant(data);
    this._grantListener = listener;
    this.gateway.on('VOICE_SERVER_UPDATE', listener);
  }

  _stopListeningForGrants() {
    if (!this._grantListener) return;
    this.gateway.off('VOICE_SERVER_UPDATE', this._grantListener);
    this._grantListener = null;
  }

  _onGrant(data: VoiceServerUpdate) {
    if (data?.guild_id !== this.guildId) return;
    const connectionId = String(data.connection_id ?? '').trim();
    if (!connectionId || connectionId !== this.connectionId) return;
    if (!this.room || this._reconnectInProgress) return;
    if (this.connectingPromise && this.connectingPromise !== this._grantSwap) return;
    if (data.token && data.token === this._activeGrantToken) return;

    this._pendingGrant = data;
    if (this._grantSwap) return;
    const swap: Promise<void> = this._followGrants().finally(() => {
      if (this.connectingPromise === swap) this.connectingPromise = null;
      this._grantSwap = null;
      const rejoin = this._rejoinAfterGrantSwap;
      this._rejoinAfterGrantSwap = null;
      if (rejoin && this.autoReconnectEnabled) void this._runAutoReconnect(rejoin);
    });
    this._grantSwap = swap;
    this.connectingPromise = swap;
  }

  async _followGrants() {
    while (this._pendingGrant) {
      const grant = this._pendingGrant;
      this._pendingGrant = null;
      await this._followGrant(grant);
    }
  }

  followMove(channelId: string) {
    const next = String(channelId ?? '').trim();
    const previous = this.channelId;
    if (!next || next === previous) return;
    this.channelId = next;
    try {
      this.onMoved?.(next, previous);
    } catch (err) {
      this.logger?.warn?.('Voice move handler threw', {
        guildId: this.guildId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async _followGrant(grant: VoiceServerUpdate) {
    const previousChannelId = this.channelId;
    const channelId = String(grant.channel_id ?? '').trim() || previousChannelId;
    if (!grant.endpoint || !grant.token) {
      this.logger?.warn?.('Ignored a voice grant without a LiveKit endpoint', { guildId: this.guildId, channelId });
      return;
    }
    if (channelId) this.followMove(channelId);

    let previousTrack: LocalAudioTrack | FluxerVoiceTrack | null = null;
    try {
      if ((grant.fluxer_voice === true) !== (this.room instanceof FluxerVoiceRoom)) {
        throw new Error('The channel runs on the other voice system.');
      }
      await this._swapRoom(grant, async () => {
        previousTrack = await this._moveAudioTrack();
      });
      await (previousTrack as LocalAudioTrack | FluxerVoiceTrack | null)?.close(false).catch(() => null);
      if (this.publishDenied) await this.retryPublish();
      else await this._ensureAudioTrack();
      this._syncVoiceDeafState();
      this.logger?.info?.('Followed a new voice grant', {
        guildId: this.guildId,
        channelId,
        previousChannelId,
        moved: channelId !== previousChannelId,
      });
      reportStabilitySignal({ type: 'voice_grant_swap', kind: channelId !== previousChannelId ? 'move' : 'region', ok: true });
    } catch (err) {
      this.logger?.warn?.('Following a new voice grant failed, rejoining', {
        guildId: this.guildId,
        channelId,
        error: err instanceof Error ? err.message : String(err),
      });
      reportStabilitySignal({ type: 'voice_grant_swap', kind: channelId !== previousChannelId ? 'move' : 'region', ok: false });
      this._pendingGrant = null;
      if (channelId) this._rejoinAfterGrantSwap = channelId;
    }
  }

  async _moveAudioTrack(): Promise<LocalAudioTrack | FluxerVoiceTrack | null> {
    const source = this.audioSource;
    if (!source || !this.room?.localParticipant) return null;
    const previousTrack = this.audioTrack;
    this.audioTrackSid = null;
    await this._publishAudioSource(source);
    return previousTrack;
  }

  async _publishAudioSource(source: AudioSource | FluxerVoiceAudioSource) {
    if (this.room instanceof FluxerVoiceRoom) {
      if (!(source instanceof FluxerVoiceAudioSource)) throw new Error('The audio source belongs to LiveKit.');
      const track = new FluxerVoiceTrack(source);
      this.audioTrack = track;
      const publication = await this.room.localParticipant.publishTrack(track);
      this.audioTrackSid = publication.sid;
      return publication;
    }
    const track = LocalAudioTrack.createAudioTrack('music', source as AudioSource);
    this.audioTrack = track;
    const publication = await this.room!.localParticipant!.publishTrack(track, this._trackPublishOptions());
    this.audioTrackSid = String(publication?.sid ?? '') || null;
    return publication;
  }

  _createRoom(grant: VoiceServerUpdate): VoiceRoom {
    if (grant.fluxer_voice !== true) return new Room();
    const { native, error } = loadFluxerVoiceNative();
    if (!native) throw new Error(`The Fluxer Voice module is not available: ${error}`);
    return new FluxerVoiceRoom({
      native,
      bitrate: this.voiceMaxBitrate,
      receiveAudio: this.earrapeProtectionEnabled,
      connectTimeoutMs: this.connectTimeoutMs,
      logger: this.logger,
    });
  }

  async _joinRoom(room: VoiceRoom, grant: VoiceServerUpdate, channelId: string | null) {
    const endpoint = String(grant.endpoint ?? '');
    const token = String(grant.token ?? '');
    if (!(room instanceof FluxerVoiceRoom)) {
      await room.connect(await this._signalUrl(toVoiceRoomUrl(endpoint)), token, this._roomOptions(grant));
      return;
    }
    await room.join({
      guildId: this.guildId,
      channelId: String(grant.channel_id ?? channelId ?? ''),
      userId: String(this.botUserId ?? ''),
      connectionId: String(grant.connection_id ?? ''),
      token,
      endpoint: toVoiceRoomUrl(endpoint),
    });
  }

  async _cleanupFailedConnect(room: VoiceRoom) {
    this._stopAudioPump();
    this._stopRemoteAudioMonitoring();
    this._detachRoomListeners();

    try {
      await room.disconnect();
    } catch {
      // ignore failed room teardown during connect rollback
    }

    this._detachRoomFfiListener(room);
    this._resetRoomPreConnectEvents(room);
    this._disposeRoomHandles(room);
    (room as EventEmitter | null)?.removeAllListeners?.();
    await this._closeAudioResources();

    try {
      this._releaseGatewayVoiceState();
    } catch {
      // ignore gateway leave failures during connect rollback
    }

    this.room = null;
    this.channelId = null;
  }

  _cancelAutoReconnect() {
    this._reconnectToken += 1;
    this._reconnectInProgress = false;
  }

  _handleUnexpectedRoomDisconnect(room: VoiceRoom, reason?: unknown) {
    if (this.room !== room) return;

    const channelId = this.channelId;
    const willReconnect = Boolean(this.autoReconnectEnabled && channelId);

    this.logger?.warn?.('Voice room disconnected', {
      guildId: this.guildId,
      channelId,
      willReconnect,
      reason: typeof reason === 'number' ? DisconnectReason[reason] ?? reason : null,
    });

    if (!willReconnect) return;

    void this._runAutoReconnect(channelId!);
  }

  async _runAutoReconnect(channelId: string) {
    if (this._reconnectInProgress) return;

    this._reconnectToken += 1;
    const token = this._reconnectToken;
    this._reconnectInProgress = true;
    this._stopListeningForGrants();

    this._stopAudioPump();
    this._stopRemoteAudioMonitoring();
    await this._closeAudioResources();

    try {
      const gatewayWaitDeadline = Date.now() + this._gatewayRecoveryMaxWaitMs;
      let gaveUpWaitingForGateway = false;
      let refused = false;
      let lastError: unknown = null;
      for (let attempt = 1; attempt <= this._reconnectMaxAttempts; attempt += 1) {
        const delayMs = Math.min(
          this._reconnectBaseDelayMs * 2 ** (attempt - 1),
          this._reconnectMaxDelayMs,
        );
        await new Promise<void>((resolve) => setTimeout(resolve, delayMs));

        if (token !== this._reconnectToken) return;
        if (this.connected) return;

        try {
          await this.connect(channelId);
          if (token !== this._reconnectToken) return;

          this.logger?.info?.('Voice connection restored after unexpected disconnect', {
            guildId: this.guildId,
            channelId,
            attempt,
          });
          reportStabilitySignal({ type: 'voice_reconnect', outcome: 'restored', guildId: this.guildId, reason: null });
          return;
        } catch (err) {
          if (token !== this._reconnectToken) return;
          lastError = err;

          if (err instanceof Error && err.message === GATEWAY_OFFLINE_MESSAGE) {
            const recovered = await this._waitForGatewayRecovery(token, gatewayWaitDeadline - Date.now());
            if (token !== this._reconnectToken) return;
            if (!recovered) {
              gaveUpWaitingForGateway = true;
              break;
            }
            attempt -= 1;
            continue;
          }

          if (isFinalVoiceJoinRefusal(err)) {
            refused = true;
            break;
          }

          this.logger?.warn?.('Voice reconnect attempt failed', {
            guildId: this.guildId,
            channelId,
            attempt,
            maxAttempts: this._reconnectMaxAttempts,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      if (token !== this._reconnectToken) return;

      const gaveUpReason = refused ? 'join_refused' : gaveUpWaitingForGateway ? 'gateway_unavailable' : 'attempts_exhausted';
      this.logger?.error?.('Voice reconnect gave up', {
        guildId: this.guildId,
        channelId,
        attempts: this._reconnectMaxAttempts,
        reason: gaveUpReason,
      });
      reportStabilitySignal({ type: 'voice_reconnect', outcome: 'failed', guildId: this.guildId, reason: gaveUpReason });
      this._notifyReconnectFailed(lastError, channelId);
    } finally {
      if (token === this._reconnectToken) {
        this._reconnectInProgress = false;
      }
    }
  }

  _isGatewayReady() {
    const state = this.gateway.describeConnectionState?.();
    return Boolean(state?.socketOpen && state.hasSession && state.reconnectAttempts === 0);
  }

  async _waitForGatewayRecovery(token: number, maxWaitMs: number): Promise<boolean> {
    if (maxWaitMs <= 0) return false;

    this.logger?.warn?.('Voice reconnect is waiting for the gateway to come back', {
      guildId: this.guildId,
      channelId: this.channelId,
      maxWaitMs,
    });

    const recovered = await new Promise<boolean>((resolve) => {
      let finished = false;
      const finish = (value: boolean) => {
        if (finished) return;
        finished = true;
        clearTimeout(deadline);
        clearInterval(poll);
        this.gateway.off('READY', onRecovered);
        this.gateway.off('RESUMED', onRecovered);
        resolve(value);
      };
      const onRecovered = () => finish(true);
      const deadline = setTimeout(() => finish(false), maxWaitMs);
      const poll = setInterval(() => {
        if (token !== this._reconnectToken) finish(false);
        else if (this._isGatewayReady()) finish(true);
      }, this._gatewayRecoveryPollMs);
      deadline.unref?.();
      poll.unref?.();
      this.gateway.on('READY', onRecovered);
      this.gateway.on('RESUMED', onRecovered);
    });
    if (!recovered || token !== this._reconnectToken) return false;

    const settleSpanMs = Math.max(0, this._gatewayRecoverySettleMaxMs - this._gatewayRecoverySettleMinMs);
    const settleMs = this._gatewayRecoverySettleMinMs + Math.floor(Math.random() * (settleSpanMs + 1));
    this.logger?.info?.('Gateway is back, rejoining voice', {
      guildId: this.guildId,
      channelId: this.channelId,
      settleMs,
    });
    await new Promise<void>((resolve) => setTimeout(resolve, settleMs));
    return token === this._reconnectToken;
  }

  _notifyReconnectFailed(lastError: unknown, channelId: string) {
    const notify = this.onReconnectFailed;
    if (typeof notify !== 'function') return;

    try {
      notify(lastError, channelId);
    } catch (err) {
      this.logger?.error?.('Voice reconnect failure handler threw', {
        guildId: this.guildId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async _closeAudioResources() {
    const source = this.audioSource;
    const track = this.audioTrack;

    this.audioSource = null;
    this.audioTrack = null;
    this.audioTrackSid = null;

    try {
      source?.clearQueue();
    } catch {
      // ignore queue clear errors during teardown
    }

    try {
      await track?.close(false);
    } catch {
      // ignore track teardown failures during disconnect
    }

    try {
      await source?.close();
    } catch {
      // ignore source teardown failures during disconnect
    }
  }

  _attachRoomListeners(room: VoiceRoom) {
    this._detachRoomListeners();
    if (room instanceof FluxerVoiceRoom) {
      room.on('audio', (audio: RemoteAudio) => {
        this._monitorRemoteFrame(audio).catch((err) => {
          this.logger?.debug?.('Remote audio monitor failed', {
            guildId: this.guildId,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      });
      room.on('left', (userId: string) => this.roomTrackUnsubscribedListener?.(null, null, { identity: userId }));
    }
    const roomLike = room as {
      on?: (event: string | number, listener: (...args: unknown[]) => void) => unknown;
    };
    if (typeof roomLike.on !== 'function') return;

    this.roomDisconnectedListener = (reason) => {
      this._handleUnexpectedRoomDisconnect(room, reason);
    };
    this.roomTrackSubscribedListener = (track, _publication, participant) => {
      this._monitorRemoteAudioTrack(track, participant).catch((err) => {
        this.logger?.debug?.('Remote audio monitor failed', {
          guildId: this.guildId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    };
    this.roomTrackUnsubscribedListener = (_track, _publication, participant) => {
      const participantId = this._normalizeParticipantId(participant);
      if (!participantId) return;
      const state = this.participantAudioStates.get(participantId) ?? null;
      if (state) {
        this._syncParticipantProfile(participantId, state, {
          calmRmsSample: state.baselineRms,
        }, Date.now(), false);
      }
      this.participantAudioStates.delete(participantId);
    };
    this.roomParticipantDisconnectedListener = (participant) => {
      disposeParticipantHandles(participant as InternalParticipantLike | null, true);
    };

    roomLike.on(RoomEvent.Disconnected, this.roomDisconnectedListener);
    roomLike.on(RoomEvent.TrackSubscribed, this.roomTrackSubscribedListener);
    roomLike.on(RoomEvent.TrackUnsubscribed, this.roomTrackUnsubscribedListener);
    roomLike.on(RoomEvent.ParticipantDisconnected, this.roomParticipantDisconnectedListener);
  }

  _detachRoomListeners() {
    const room = this.room as {
      off?: (event: string | number, listener: (...args: unknown[]) => void) => unknown;
      removeListener?: (event: string | number, listener: (...args: unknown[]) => void) => unknown;
      removeAllListeners?: (event?: string | number) => unknown;
    } | null;
    if (!room) {
      this.roomDisconnectedListener = null;
      this.roomTrackSubscribedListener = null;
      this.roomTrackUnsubscribedListener = null;
      this.roomParticipantDisconnectedListener = null;
      return;
    }

    this._detachSingleRoomListener(room, RoomEvent.Disconnected, this.roomDisconnectedListener);
    this._detachSingleRoomListener(room, RoomEvent.TrackSubscribed, this.roomTrackSubscribedListener);
    this._detachSingleRoomListener(room, RoomEvent.TrackUnsubscribed, this.roomTrackUnsubscribedListener);
    this._detachSingleRoomListener(
      room,
      RoomEvent.ParticipantDisconnected,
      this.roomParticipantDisconnectedListener as ((...args: unknown[]) => void) | null,
    );
    this.roomDisconnectedListener = null;
    this.roomTrackSubscribedListener = null;
    this.roomTrackUnsubscribedListener = null;
    this.roomParticipantDisconnectedListener = null;
  }

  _detachSingleRoomListener(
    room: {
      off?: (event: string | number, listener: (...args: unknown[]) => void) => unknown;
      removeListener?: (event: string | number, listener: (...args: unknown[]) => void) => unknown;
      removeAllListeners?: (event?: string | number) => unknown;
    },
    event: string | number,
    listener: ((...args: unknown[]) => void) | null,
  ) {
    if (!listener) return;
    if (typeof room.off === 'function') {
      room.off(event, listener);
      return;
    }
    if (typeof room.removeListener === 'function') {
      room.removeListener(event, listener);
      return;
    }
    room.removeAllListeners?.(event);
  }

  _detachRoomFfiListener(room: VoiceRoom | null) {
    const ffiClient = (globalThis as typeof globalThis & {
      _ffiClientInstance?: FfiClientEmitterLike;
    })._ffiClientInstance;
    const listener = (room as unknown as InternalRoomLike | null)?.onFfiEvent;

    if (!ffiClient || typeof listener !== 'function') return;

    if (typeof ffiClient.off === 'function') {
      ffiClient.off('ffi_event', listener);
      return;
    }

    ffiClient.removeListener?.('ffi_event', listener);
  }

  _resetRoomPreConnectEvents(room: VoiceRoom | null) {
    const internalRoom = room as unknown as InternalRoomLike | null;
    if (!internalRoom || !Array.isArray(internalRoom.preConnectEvents)) return;
    internalRoom.preConnectEvents.length = 0;
  }

  _disposeRoomHandles(room: VoiceRoom | null) {
    if (room instanceof FluxerVoiceRoom) return;
    const internalRoom = room as unknown as InternalRoomLike | null;
    if (!internalRoom) return;

    disposeParticipantHandles(internalRoom.localParticipant, false);
    for (const participant of internalRoom.remoteParticipants?.values() ?? []) {
      disposeParticipantHandles(participant, true);
    }
    internalRoom.remoteParticipants?.clear();

    disposeHandle(internalRoom.ffiHandle);
    internalRoom.ffiHandle = undefined;
  }

  setSelfMute(muted: boolean) {
    const next = muted === true;
    if (this.selfMuted === next) return;
    this.selfMuted = next;
    this._clearSelfMuteTimer();
    this._selfMuteTimer = setTimeout(() => {
      this._selfMuteTimer = null;
      if (this._sentSelfMute !== this.selfMuted) this._syncVoiceDeafState();
    }, SELF_MUTE_SETTLE_MS);
    this._selfMuteTimer.unref?.();
  }

  _clearSelfMuteTimer() {
    if (!this._selfMuteTimer) return;
    clearTimeout(this._selfMuteTimer);
    this._selfMuteTimer = null;
  }

  _syncVoiceDeafState() {
    if (!this.connected || !this.channelId || !this.connectionId) return;
    try {
      const selfMute = this.selfMuted;
      const sent = this.gateway.joinVoice(this.guildId, this.channelId, {
        selfDeaf: !this.earrapeProtectionEnabled,
        selfMute,
        connectionId: this.connectionId,
      });
      if (sent !== false) this._sentSelfMute = selfMute;
    } catch (err) {
      this.logger?.debug?.('Failed to synchronize voice deaf state', {
        guildId: this.guildId,
        channelId: this.channelId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  _stopRemoteAudioMonitoring() {
    this.remoteAudioMonitorToken += 1;
    this._resetEarrapeStates();
  }

  _resetEarrapeStates() {
    const nowMs = Date.now();
    for (const [participantId, state] of this.participantAudioStates.entries()) {
      this._syncParticipantProfile(participantId, state, {
        calmRmsSample: state.baselineRms,
      }, nowMs, false);
    }
    this.participantAudioStates.clear();
  }

  _normalizeParticipantId(participant: unknown) {
    const normalized = String((participant as RemoteParticipantLike | null | undefined)?.identity ?? '').trim();
    if (!normalized) return null;

    // Fluxer identities can include a user tag prefix/suffix around the real snowflake.
    const snowflakeMatch = normalized.match(/\d{17,20}/);
    return snowflakeMatch?.[0] ?? normalized;
  }

  async _monitorRemoteFrame({ userId, samples }: RemoteAudio) {
    if (!this.earrapeProtectionEnabled || !userId || userId === this.botUserId) return;
    const state = this._ensureParticipantAudioState(userId);
    if (!state.profileLoaded) await this._hydrateParticipantProfile(userId, state).catch(() => null);
    const decision = this._ingestParticipantFrame(userId, this._computeFrameMetrics({ data: samples }));
    if (decision) await this._emitEarrapeDetection(userId, decision);
  }

  async _monitorRemoteAudioTrack(track: unknown, participant: unknown) {
    const trackKind = (track as { kind?: unknown } | null | undefined)?.kind;
    if (trackKind !== TrackKind.KIND_AUDIO) return;
    if (!this.earrapeProtectionEnabled) return;

    const participantId = this._normalizeParticipantId(participant);
    if (!participantId) return;
    if (this.botUserId && participantId === this.botUserId) return;

    const state = this._ensureParticipantAudioState(participantId);
    await this._hydrateParticipantProfile(participantId, state).catch(() => null);

    const monitorToken = this.remoteAudioMonitorToken;
    const stream = new AudioStream(track as ConstructorParameters<typeof AudioStream>[0]);
    try {
      for await (const frame of stream) {
        if (monitorToken !== this.remoteAudioMonitorToken) break;
        if (!this.earrapeProtectionEnabled) break;

        const metrics = this._computeFrameMetrics(frame);
        const decision = this._ingestParticipantFrame(participantId, metrics);
        if (!decision) continue;
        await this._emitEarrapeDetection(participantId, decision);
      }
    } finally {
      const closable = stream as { close?: () => void; destroy?: () => void };
      closable.close?.();
      closable.destroy?.();
    }
  }

  _computeFramePeak(frame: AudioFrameLike | null | undefined): number {
    return this._computeFrameMetrics(frame).peak;
  }

  _computeFrameMetrics(frame: AudioFrameLike | null | undefined): EarrapeFrameMetrics {
    return computeFrameMetrics(toInt16Samples(frame?.data));
  }

  _ensureParticipantAudioState(participantId: string): EarrapeParticipantState {
    const existing = this.participantAudioStates.get(participantId);
    if (existing) return existing;

    const created = createParticipantAudioState(Date.now());
    this.participantAudioStates.set(participantId, created);
    return created;
  }

  async _hydrateParticipantProfile(participantId: string, state: EarrapeParticipantState, nowMs = Date.now()) {
    if (!this.earrapeProfileStore || state.profileLoaded) return;
    const profile = await this.earrapeProfileStore.getProfile(this.guildId, participantId, nowMs);
    state.offenseScore = Math.max(0, Number(profile?.offenseScore ?? 0));
    if (profile?.calmRmsBaseline != null) {
      state.baselineRms = Math.max(0, Math.min(1, Number(profile.calmRmsBaseline)));
      state.baselineFrames = Math.max(state.baselineFrames, 100);
    }
    state.profileLoaded = true;
  }

  _syncParticipantProfile(
    participantId: string,
    state: EarrapeParticipantState,
    update: { offenseDetected?: boolean; calmRmsSample?: number | null },
    nowMs = Date.now(),
    wait = false
  ) {
    if (!this.earrapeProfileStore) return Promise.resolve(null);
    const hasOffense = update.offenseDetected === true;
    const calmSample = Number(update.calmRmsSample);
    const hasCalmSample = Number.isFinite(calmSample);
    if (!hasOffense && !hasCalmSample) return Promise.resolve(null);

    const shouldSyncCalmOnly = update.offenseDetected !== true;
    if (
      shouldSyncCalmOnly
      && state.lastProfileSyncAtMs > 0
      && (nowMs - state.lastProfileSyncAtMs) < EARRAPE_PROFILE_SYNC_INTERVAL_MS
    ) {
      return Promise.resolve(null);
    }

    state.lastProfileSyncAtMs = nowMs;
    const promise = this.earrapeProfileStore
      .updateProfile(this.guildId, participantId, update, nowMs)
      .then((profile: EarrapeProfileSnapshot) => {
        state.offenseScore = Math.max(0, Number(profile.offenseScore ?? state.offenseScore ?? 0));
        if (profile.calmRmsBaseline != null) {
          state.baselineRms = Math.max(0, Math.min(1, Number(profile.calmRmsBaseline)));
        }
        return profile;
      })
      .catch((err: unknown) => {
        this.logger?.debug?.('Failed to sync earrape participant profile', {
          guildId: this.guildId,
          participantId,
          error: err instanceof Error ? err.message : String(err),
        });
        return null;
      });

    return wait ? promise : Promise.resolve(null);
  }

  _ingestParticipantFrame(
    participantId: string,
    metrics: EarrapeFrameMetrics,
    nowMs = Date.now()
  ): EarrapeTriggerDecision | null {
    const safeParticipantId = String(participantId ?? '').trim();
    if (!safeParticipantId) return null;
    const state = this._ensureParticipantAudioState(safeParticipantId);
    return evaluateParticipantFrame(state, metrics, nowMs, () => {
      this._syncParticipantProfile(safeParticipantId, state, {
        calmRmsSample: state.baselineRms,
      }, nowMs, false);
    });
  }

  async _emitEarrapeDetection(participantId: string, decision: EarrapeTriggerDecision) {
    if (!this.onEarrapeDetected) return;
    const state = this.participantAudioStates.get(participantId) ?? null;
    const nowMs = Date.now();
    if (state) {
      await this._syncParticipantProfile(participantId, state, {
        offenseDetected: true,
        calmRmsSample: state.baselineRms,
      }, nowMs, true);
    }

    try {
      await this.onEarrapeDetected({
        guildId: this.guildId,
        channelId: this.channelId,
        participantId,
        peak: decision.peak,
        rms: decision.rms,
        clippedSampleRatio: decision.clippedSampleRatio,
        crestFactor: decision.crestFactor,
        sustainMs: decision.sustainMs,
        confidence: decision.confidence,
        baselineRms: decision.baselineRms,
        offenseScore: decision.offenseScore,
        threshold: EARRAPE_CONFIDENCE_TRIGGER,
      });
    } catch (err) {
      this.logger?.debug?.('Failed to handle earrape detection', {
        guildId: this.guildId,
        channelId: this.channelId,
        participantId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async sendAudio(pcmStream: unknown) {
    if (!this.connected) {
      throw new Error('Voice room is not connected.');
    }
    if (!isPcmReadableLike(pcmStream)) {
      throw new Error('Audio stream must be async-iterable PCM data.');
    }

    await this._ensureAudioTrack();
    if (!this.audioSource) {
      throw new Error('Audio source is not available.');
    }

    this._stopAudioPump();
    this.setSelfMute(false);
    audioPriority.raiseSoon(this.logger as LoggerLike | null);
    this.currentAudioStream = pcmStream;
    this._pumpStats = this._createPumpStats();
    this._pumpStats.startedAtMs = Date.now();
    this._pumpStatsSample = null;

    const token = ++this.audioPumpToken;
    this._pumpPcmStream(pcmStream, this.audioSource, token).catch((err) => {
      if (this._isExpectedPumpError(err, token)) {
        this.logger?.debug?.('Ignoring expected audio pump shutdown', {
          guildId: this.guildId,
          code: err?.code ?? null,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      const recoverableCapture = (
        token === this.audioPumpToken
        && this.connected
        && this._isFatalCaptureError(err)
      );

      if (recoverableCapture) {
        this.logger?.warn?.('Audio pump capture error, recovering track', {
          guildId: this.guildId,
          error: err instanceof Error ? err.message : String(err),
        });
        this._handleFatalCaptureError();
        return;
      }

      this.logger?.error?.('Audio pump failed', {
        guildId: this.guildId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  _isClosedSourceError(err: unknown) {
    return isClosedSourceError(err);
  }

  _isFatalCaptureError(err: unknown) {
    return isFatalCaptureError(err);
  }

  _handleFatalCaptureError() {
    this.logger?.warn?.('Audio source entered invalid state, resetting track', {
      guildId: this.guildId,
    });

    this._resetAudioTrack()
      .catch((err) => {
        this.logger?.error?.('Failed to reset audio track after capture error', {
          guildId: this.guildId,
          error: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => {
        const notify = this.onAudioPumpFatalError;
        if (typeof notify !== 'function') return;
        try {
          notify();
        } catch (err) {
          this.logger?.error?.('Audio pump fatal error handler threw', {
            guildId: this.guildId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
  }

  async _resetAudioTrack() {
    this.audioPumpToken += 1;
    this.playbackPaused = false;
    this._flushPauseWaiters();
    this.currentAudioStream = null;
    this._pumpStatsSample = null;
    await this._closeAudioResources();
  }

  stopAudio() {
    this._stopAudioPump();
  }

  async waitForPlaybackDrain(timeoutMs: number = PLAYBACK_DRAIN_MAX_WAIT_MS) {
    const source = this.audioSource;
    const token = this.audioPumpToken;
    if (!source || !this.connected) return;

    const budgetMs = Math.max(0, Number(timeoutMs) || 0);
    const deadline = Date.now() + budgetMs;

    while (this.currentAudioStream && token === this.audioPumpToken && Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, PLAYBACK_DRAIN_POLL_MS));
    }

    if (token !== this.audioPumpToken) return;

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return;

    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        Promise.resolve(source.waitForPlayout()).catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, remainingMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  _waitForVoiceServer(
    channelId: string | null = null,
    resendJoin: (() => boolean | void) | null = null,
  ): Promise<VoiceServerUpdate> {
    const startedAt = Date.now();

    return new Promise((resolve, reject) => {
      let timeout: ReturnType<typeof setTimeout> | null = null;
      let resendTimer: ReturnType<typeof setTimeout> | null = null;

      const finish = () => {
        if (timeout) clearTimeout(timeout);
        if (resendTimer) clearTimeout(resendTimer);
        timeout = null;
        resendTimer = null;
        this.gateway.off('VOICE_SERVER_UPDATE', onUpdate);
        if (!resendJoin) return;
        this.gateway.off('GATEWAY_ERROR', onGatewayError);
        this.gateway.off('VOICE_JOIN_QUEUED', onQueued);
      };

      const armTimeout = () => {
        timeout = setTimeout(() => {
          finish();
          this.logger?.warn?.('Timed out waiting for VOICE_SERVER_UPDATE', {
            guildId: this.guildId,
            channelId: this.channelId,
            waitedMs: Date.now() - startedAt,
            timeoutMs: this.connectTimeoutMs,
            ...(this.gateway.describeConnectionState?.() ?? {}),
          });
          reject(new Error(VOICE_SERVER_TIMEOUT_MESSAGE));
        }, this.connectTimeoutMs);
      };

      const onUpdate = (data: VoiceServerUpdate) => {
        if (data?.guild_id !== this.guildId) return;
        if (channelId && data.channel_id && data.channel_id !== channelId) return;

        finish();
        resolve(data);
      };

      const onGatewayError = (data: GatewayErrorPayload) => {
        const refusal = parseVoiceJoinRefusal(data);
        if (!refusal) return;

        finish();
        this.logger?.warn?.('Voice join was refused by the gateway', {
          guildId: this.guildId,
          channelId,
          code: refusal.code,
          retryable: refusal.retryable,
        });
        reject(refusal);
      };

      const onQueued = (data: VoiceJoinQueuedPayload) => {
        if (data?.guild_id !== this.guildId) return;
        if (channelId && data.channel_id && data.channel_id !== channelId) return;

        if (timeout) clearTimeout(timeout);
        if (resendTimer) clearTimeout(resendTimer);
        timeout = null;
        const delayMs = voiceJoinQueueDelayMs(data.retry_after_ms);
        this.logger?.info?.('Voice join was queued, sending it again', {
          guildId: this.guildId,
          channelId,
          retryAfterMs: data.retry_after_ms ?? null,
          delayMs,
        });
        resendTimer = setTimeout(() => {
          resendTimer = null;
          if (resendJoin?.() === false) {
            finish();
            reject(new Error(GATEWAY_OFFLINE_MESSAGE));
            return;
          }
          armTimeout();
        }, delayMs);
      };

      this.gateway.on('VOICE_SERVER_UPDATE', onUpdate);
      if (resendJoin) {
        this.gateway.on('GATEWAY_ERROR', onGatewayError);
        this.gateway.on('VOICE_JOIN_QUEUED', onQueued);
      }
      armTimeout();
    });
  }

  async _ensureAudioTrack() {
    if (this.audioSource && this.audioTrack && this.audioTrackSid) return;

    if (!this.room?.localParticipant) {
      throw new Error('No local participant available.');
    }

    if (this.audioSource || this.audioTrack) {
      await this._closeAudioResources();
    }

    this.audioSource = this.room instanceof FluxerVoiceRoom
      ? new FluxerVoiceAudioSource()
      : new AudioSource(SAMPLE_RATE, CHANNELS, MAX_QUEUE_MS);
    const publication = await this._publishAudioSource(this.audioSource);
    this.publishDenied = false;
    this._logAudioFeatures(publication);
  }

  async retryPublish(): Promise<void> {
    try {
      await this._ensureAudioTrack();
    } catch (err) {
      if (!isTrackPublishDenied(err)) throw err;
      await this._closeAudioResources();
      this.publishDenied = true;
    }
  }

  _trackPublishOptions(): TrackPublishOptions {
    return new TrackPublishOptions({
      source: TrackSource.SOURCE_MICROPHONE,
      dtx: false,
      red: false,
      audioEncoding: {
        maxBitrate: BigInt(this.voiceMaxBitrate),
      },
    });
  }

  _logAudioFeatures(publication: unknown) {
    if (this._audioFeaturesLogged) return;
    this._audioFeaturesLogged = true;
    const info = (publication as { info?: { audioFeatures?: unknown; mimeType?: unknown } } | null)?.info;
    this.logger?.info?.('Published audio track', {
      guildId: this.guildId,
      channelId: this.channelId,
      trackSid: this.audioTrackSid,
      mimeType: info?.mimeType ?? null,
      audioFeatures: describeAudioFeatures(info?.audioFeatures),
    });
  }

  _stopAudioPump() {
    this.audioPumpToken += 1;
    this.playbackPaused = false;
    this._flushPauseWaiters();

    if (this.currentAudioStream?.destroy) {
      try {
        this.currentAudioStream.destroy();
      } catch {
        // ignore stream teardown errors
      }
    }

    this.currentAudioStream = null;
    this._pumpStatsSample = null;

    try {
      this.audioSource?.clearQueue();
    } catch {
      // ignore queue clear errors
    }
  }

  pauseAudio() {
    if (this.playbackPaused) return false;
    this.playbackPaused = true;
    this.setSelfMute(true);
    return true;
  }

  resumeAudio() {
    if (!this.playbackPaused) return false;
    this.playbackPaused = false;
    this._flushPauseWaiters();
    this.setSelfMute(false);
    return true;
  }

  get playoutDelayMs(): number {
    const queued = Number(this.audioSource?.queuedDuration);
    if (!Number.isFinite(queued) || queued <= 0) return 0;
    return Math.min(MAX_QUEUE_MS, queued);
  }

  async getDiagnostics() {
    const base = {
      connected: this.connected,
      engine: this.engine,
      isStreaming: this.isStreaming,
      guildId: this.guildId,
      channelId: this.channelId ?? null,
      playbackPaused: this.playbackPaused,
      queuedDurationMs: this.audioSource && Number.isFinite(this.audioSource.queuedDuration)
        ? Number(this.audioSource.queuedDuration)
        : null,
      trackSid: this.audioTrackSid ?? null,
      voiceMaxBitrate: this.voiceMaxBitrate,
      earrapeProtectionEnabled: this.earrapeProtectionEnabled,
      trackedParticipants: this.participantAudioStates.size,
    };

    const transport = await this._collectTransportStats();
    const pump = this._collectPumpStatsSnapshot();
    return { ...base, transport, pump, timing: audioPriority.timing() };
  }

  _flushPauseWaiters() {
    if (!this.pauseWaiters.length) return;
    const waiters = this.pauseWaiters.splice(0, this.pauseWaiters.length);
    for (const resume of waiters) {
      try {
        resume();
      } catch {
        // ignore waiter completion errors
      }
    }
  }

  _waitWhilePaused(token: number) {
    if (!this.playbackPaused || token !== this.audioPumpToken) {
      return Promise.resolve();
    }

    return new Promise<void>((resolve) => {
      this.pauseWaiters.push(() => resolve());
    });
  }

  _assertPumpActive(token: number) {
    if (token !== this.audioPumpToken) throw createPumpAbortedError();
  }

  async _awaitPumpOperation<T>(promiseFactory: () => Promise<T>, token: number) {
    this._assertPumpActive(token);

    const operation = promiseFactory();
    while (true) {
      const result = await Promise.race([
        operation.then((value) => ({ done: true as const, value })),
        new Promise<{ done: false }>((resolve) => setTimeout(() => resolve({ done: false }), PUMP_IDLE_WAIT_MS)),
      ]);

      if (result.done) {
        this._assertPumpActive(token);
        return result.value;
      }

      this._assertPumpActive(token);
    }
  }

  async _captureFrameWithRetry(source: AudioSource | FluxerVoiceAudioSource, frame: AudioFrame, token: number) {
    let attempt = 0;
    while (true) {
      try {
        return await this._awaitPumpOperation(() => source.captureFrame(frame), token);
      } catch (err) {
        if (
          token !== this.audioPumpToken
          || !this.connected
          || !this._isFatalCaptureError(err)
          || this._isClosedSourceError(err)
          || attempt >= CAPTURE_FRAME_MAX_RETRIES
        ) {
          throw err;
        }

        attempt += 1;
        this.logger?.debug?.('Retrying audio frame capture after invalid state', {
          guildId: this.guildId,
          attempt,
        });
        await new Promise<void>((resolve) => setTimeout(resolve, CAPTURE_FRAME_RETRY_DELAY_MS));
      }
    }
  }

  _isExpectedPumpError(err: unknown, token: number) {
    if (token !== this.audioPumpToken) return true;
    if (!this.connected) return true;
    return isPumpShutdownError(err);
  }

  _createPumpStats(): PumpStats {
    return createPumpStats();
  }

  _collectPumpStatsSnapshot() {
    const stats = this._pumpStats ?? createPumpStats();
    const nowMs = Date.now();
    const snapshot = summarizePumpStats(stats, this._pumpStatsSample, nowMs);
    this._pumpStatsSample = {
      tsMs: nowMs,
      bytesIn: stats.bytesIn,
      framesCaptured: stats.framesCaptured,
    };
    return snapshot;
  }

  async _collectTransportStats() {
    const connection = this.room instanceof FluxerVoiceRoom ? this.room : resolvePublisherPeerConnection(this.room);
    const result = await collectTransportStats(connection, this._transportStatsState);
    if (!result) return null;
    this._transportStatsState = result.state;
    return result.stats;
  }

  async _pumpPcmStream(stream: PcmReadableLike, source: AudioSource | FluxerVoiceAudioSource, token: number) {
    let pending: Uint8Array = Buffer.alloc(0);
    const stats = this._pumpStats ?? this._createPumpStats();
    const targetPendingBytes = Math.max(BYTES_PER_FRAME, Math.round((TARGET_QUEUE_MS / FRAME_DURATION_MS) * BYTES_PER_FRAME));
    const maxPendingBytes = Math.max(targetPendingBytes, Math.round((MAX_QUEUE_MS / FRAME_DURATION_MS) * BYTES_PER_FRAME));
    let inputPaused = false;

    const pauseInput = () => {
      if (inputPaused || typeof stream.pause !== 'function') return;
      try {
        stream.pause();
        inputPaused = true;
      } catch {
        // ignore source pause failures
      }
    };

    const resumeInput = () => {
      if (!inputPaused || typeof stream.resume !== 'function') return;
      try {
        stream.resume();
        inputPaused = false;
      } catch {
        // ignore source resume failures
      }
    };

    try {
      for await (const chunk of stream) {
        if (token !== this.audioPumpToken) break;
        await this._waitWhilePaused(token);
        if (token !== this.audioPumpToken) break;

        const asBuffer = toBufferChunk(chunk);
        if (!asBuffer.length) continue;
        stats.bytesIn += asBuffer.length;

        pending = pending.length ? Buffer.concat([pending, asBuffer]) : asBuffer;
        stats.pendingBufferBytes = pending.length;
        if (pending.length >= maxPendingBytes || Number(source.queuedDuration) >= MAX_QUEUE_MS) {
          pauseInput();
        }

        while (pending.length >= BYTES_PER_FRAME && token === this.audioPumpToken) {
          await this._waitWhilePaused(token);
          if (token !== this.audioPumpToken) break;

          const frameBytes = pending.subarray(0, BYTES_PER_FRAME);
          pending = pending.subarray(BYTES_PER_FRAME);

          const samples = new Int16Array(frameBytes.buffer, frameBytes.byteOffset, SAMPLES_PER_FRAME);
          const frame = new AudioFrame(new Int16Array(samples), SAMPLE_RATE, CHANNELS, SAMPLES_PER_CHANNEL);

          if (source.queuedDuration > TARGET_QUEUE_MS) {
            stats.backpressureWaits += 1;
            const excessMs = Number(source.queuedDuration) - TARGET_QUEUE_MS;
            const waitMs = Math.min(
              MAX_QUEUE_MS,
              Math.max(1, Math.round(excessMs + QUEUE_REFILL_HEADROOM_MS)),
            );
            await this._awaitPumpOperation(
              () => new Promise<void>((resolve) => { setTimeout(resolve, waitMs); }),
              token,
            );
          }
          if (Number.isFinite(source.queuedDuration)) {
            stats.maxQueuedDurationMs = Math.max(stats.maxQueuedDurationMs, Number(source.queuedDuration));
          }

          await this._captureFrameWithRetry(source, frame, token);
          stats.framesCaptured += 1;
          stats.pendingBufferBytes = pending.length;
          if (inputPaused && pending.length <= targetPendingBytes && Number(source.queuedDuration) <= TARGET_QUEUE_MS) {
            resumeInput();
          }
        }
      }

      if (pending.length > 0 && token === this.audioPumpToken) {
        const padded = Buffer.alloc(BYTES_PER_FRAME);
        padded.set(pending.subarray(0, Math.min(pending.length, BYTES_PER_FRAME)), 0);

        const samples = new Int16Array(padded.buffer, padded.byteOffset, SAMPLES_PER_FRAME);
        const frame = new AudioFrame(new Int16Array(samples), SAMPLE_RATE, CHANNELS, SAMPLES_PER_CHANNEL);
        await this._captureFrameWithRetry(source, frame, token);
        stats.framesCaptured += 1;
        stats.pendingBufferBytes = 0;
      }
    } finally {
      resumeInput();
      if (token === this.audioPumpToken) {
        this.currentAudioStream = null;
      }
    }
  }
}
