import { monitorEventLoopDelay } from 'node:perf_hooks';
import { MetricsRegistry } from '../monitoring/metrics.ts';
import type { BivariantCallback } from '../types/core.ts';
import { onStabilitySignal } from '../monitoring/stabilitySignals.ts';
import { VOICE_JOIN_REFUSAL_CODES } from '../voice/voiceJoin.ts';
import {
  isEarlyTrackEnd,
  isTrackEndReason,
  parseTrackDurationSeconds,
} from '../player/trackEndReason.ts';

const SESSION_LIFETIME_BUCKETS_SECONDS = [60, 300, 900, 1_800, 3_600, 7_200, 14_400, 43_200, 86_400, 259_200, 604_800];
const KNOWN_DESTROY_REASONS: ReadonlySet<string> = new Set([
  'manual',
  'manual_command',
  'dashboard',
  'connect_failed',
  'idle_timeout',
  'removed_from_voice',
  'removed_from_voice_repeatedly',
  'moved_into_busy_channel',
  'voice_reconnect_failed',
  'shutdown',
  'restore_failed',
  'unknown_guild',
  'guild_left',
  'admin',
]);
const KNOWN_CLOSE_CODES: ReadonlySet<number> = new Set([
  1000, 1001, 1005, 1006, 1011, 1012,
  4000, 4001, 4002, 4003, 4004, 4005, 4007, 4008, 4009, 4010, 4011, 4012, 4013, 4014,
]);
const KNOWN_REFUSAL_CODES: ReadonlySet<string> = new Set(VOICE_JOIN_REFUSAL_CODES);
const KNOWN_NODELINK_SOURCES: ReadonlySet<string> = new Set([
  'youtube', 'soundcloud', 'deezer', 'spotify', 'applemusic', 'tidal', 'bandcamp', 'jiosaavn', 'audius', 'search', 'http', 'other',
]);

export function destroyReasonLabel(reason: unknown): string {
  const value = String(reason ?? '').trim();
  return KNOWN_DESTROY_REASONS.has(value) ? value : 'other';
}

export function closeCodeLabel(code: unknown): string {
  const value = Number(code);
  return KNOWN_CLOSE_CODES.has(value) ? String(value) : 'other';
}

export function refusalCodeLabel(code: unknown): string {
  const value = String(code ?? '').trim();
  return KNOWN_REFUSAL_CODES.has(value) ? value : 'other';
}
type GatewayMetricOptions = {
  onConnectedChange?: (connected: boolean) => void;
};

type AppMetricSet = ReturnType<typeof createAppMetrics>;
type SessionMemoryTelemetry = {
  sessionsTotal: number;
  voiceConnectionsConnected: number;
  playersPlaying: number;
  snapshotDirty: number;
  diagnosticsActive: number;
  idleTimersActive: number;
  playerListenerEntries: number;
  pendingTracksTotal: number;
  voiceQueuedDurationMsMax?: number;
};
type GatewayLike = {
  on: (event: string, listener: BivariantCallback<unknown[], void>) => void;
  off: (event: string, listener: BivariantCallback<unknown[], void>) => void;
  getHeartbeatLatencyMs?: () => number | null;
};
type SessionsLike = {
  sessions: Map<string, unknown>;
  on: (event: string, listener: BivariantCallback<unknown[], void>) => void;
  off: (event: string, listener: BivariantCallback<unknown[], void>) => void;
  getMemoryTelemetry?: () => SessionMemoryTelemetry;
};
type TrackEndMetricPayload = {
  seekRestart?: boolean;
  endReason?: unknown;
  elapsedSeconds?: number | null;
  durationSeconds?: number | null;
};
type TrackErrorMetricPayload = { track?: { duration?: unknown } | null };
type DestroyedMetricPayload = { reason?: unknown; session?: { createdAt?: unknown } | null };
type SessionMetricOptions = {
  telemetryIntervalMs?: number;
};

export function createAppMetrics() {
  const registry = new MetricsRegistry();

  return {
    registry,
    sessionsActive: registry.gauge('sessions_active', 'Number of active guild sessions'),
    gatewayConnected: registry.gauge('gateway_connected', 'Gateway connection state (1=connected)'),
    gatewayHeartbeatLatencyMs: registry.gauge('gateway_heartbeat_latency_ms', 'Latest gateway heartbeat latency in milliseconds'),
    gatewayReconnects: registry.counter('gateway_reconnects_total', 'Gateway reconnect schedules'),
    tracksStarted: registry.counter('tracks_started_total', 'Tracks started'),
    trackErrors: registry.counter('track_errors_total', 'Track playback errors'),
    commandsTotal: registry.counter('commands_total', 'Commands processed by outcome'),
    restRetriesTotal: registry.counter('rest_retries_total', 'REST retries triggered'),
    restRateLimitedTotal: registry.counter('rest_rate_limited_total', 'REST responses with HTTP 429'),
    restGlobalRateLimitWaitMs: registry.counter('rest_global_rate_limit_wait_ms_total', 'Total wait time spent in global REST rate limits'),
    mongoConnected: registry.gauge('mongo_connected', 'MongoDB connection health (1=reachable)'),
    mongoPingLatencyMs: registry.gauge('mongo_ping_latency_ms', 'Latest MongoDB ping latency in milliseconds'),
    mongoPingFailuresTotal: registry.counter('mongo_ping_failures_total', 'MongoDB ping failures'),
    processHeapUsedBytes: registry.gauge('process_heap_used_bytes', 'Process heap currently used in bytes'),
    processHeapTotalBytes: registry.gauge('process_heap_total_bytes', 'Process heap currently allocated in bytes'),
    processRssBytes: registry.gauge('process_rss_bytes', 'Process RSS in bytes'),
    processExternalBytes: registry.gauge('process_external_bytes', 'Process external memory in bytes'),
    processArrayBuffersBytes: registry.gauge('process_array_buffers_bytes', 'Process array buffer memory in bytes'),
    audioCaptureThreads: registry.gauge('audio_capture_threads', 'Native audio capture threads in this process'),
    eventLoopDelayP50Ms: registry.gauge('event_loop_delay_p50_ms', 'Median event loop delay in milliseconds'),
    eventLoopDelayP99Ms: registry.gauge('event_loop_delay_p99_ms', '99th percentile event loop delay in milliseconds'),
    eventLoopDelayMaxMs: registry.gauge('event_loop_delay_max_ms', 'Longest event loop delay in milliseconds since the last sample'),
    sessionsVoiceConnected: registry.gauge('sessions_voice_connected', 'Sessions with an active voice connection'),
    sessionsPlaying: registry.gauge('sessions_playing', 'Sessions currently playing audio'),
    sessionsSnapshotDirty: registry.gauge('sessions_snapshot_dirty', 'Sessions with dirty snapshots pending persistence'),
    sessionsDiagnosticsActive: registry.gauge('sessions_diagnostics_active', 'Sessions with playback diagnostics timers running'),
    sessionsIdleTimersActive: registry.gauge('sessions_idle_timers_active', 'Sessions currently holding idle timers'),
    sessionPlayerListenerEntries: registry.gauge('session_player_listener_entries', 'Tracked player listener sets in SessionManager'),
    sessionPendingTracks: registry.gauge('session_pending_tracks', 'Total pending tracks across all sessions'),
    voiceQueuedDurationMs: registry.gauge('voice_queued_duration_ms', 'Deepest outbound voice buffer across sessions in milliseconds'),
    lastfmScrobblesTotal: registry.counter('lastfm_scrobbles_total', 'Tracks scrobbled to Last.fm'),
    lastfmScrobbleFailuresTotal: registry.counter('lastfm_scrobble_failures_total', 'Failed Last.fm scrobble submissions'),
    lastfmNowPlayingTotal: registry.counter('lastfm_now_playing_total', 'Last.fm now playing updates sent'),
    lastfmAccountsLinked: registry.gauge('lastfm_accounts_linked', 'Linked Last.fm accounts'),
    processStartTimeSeconds: registry.gauge('process_start_time_seconds', 'Process start time in seconds since the Unix epoch'),
    buildInfo: registry.gauge('build_info', 'Running bot version, always 1'),
    trackEndsTotal: registry.counter('track_ends_total', 'Track ends by reason'),
    tracksEndedEarlyTotal: registry.counter('tracks_ended_early_total', 'Tracks that ended with an error or disconnect before 90 percent of their length'),
    sessionsDestroyedTotal: registry.counter('sessions_destroyed_total', 'Sessions destroyed by reason'),
    sessionLifetimeSeconds: registry.histogram('session_lifetime_seconds', 'Session lifetime in seconds', SESSION_LIFETIME_BUCKETS_SECONDS),
    voiceJoinRefusalsTotal: registry.counter('voice_join_refusals_total', 'Voice joins refused by the gateway by code'),
    voiceConnectFailuresTotal: registry.counter('voice_connect_failures_total', 'Voice connect attempts that failed by kind'),
    voiceReconnectsTotal: registry.counter('voice_reconnects_total', 'Voice auto reconnects by outcome'),
    voiceGrantSwapsTotal: registry.counter('voice_grant_swaps_total', 'Voice grant swaps by kind and outcome'),
    nodelinkLoadFailuresTotal: registry.counter('nodelink_load_failures_total', 'NodeLink track loads that failed by source'),
    nodelinkUp: registry.gauge('nodelink_up', 'NodeLink reachability from the last health probe (1=reachable)'),
    nodelinkUnreachableTotal: registry.counter('nodelink_unreachable_total', 'NodeLink health probes that failed'),
    gatewayClosesTotal: registry.counter('gateway_closes_total', 'Gateway socket closes by close code'),
    gatewayInvalidSessionsTotal: registry.counter('gateway_invalid_sessions_total', 'Gateway invalid session opcodes by resumability'),
    gatewaySessionStartsTotal: registry.counter('gateway_session_starts_total', 'Gateway identify and resume attempts'),
  };
}

export function setProcessInfo(metricSet: AppMetricSet, info: { startedAtMs: number; version: string | null }) {
  metricSet.processStartTimeSeconds.set(Math.floor(info.startedAtMs / 1000));
  metricSet.buildInfo.set(1, { version: info.version ?? 'unknown' });
}

export function recordNodeLinkProbe(metricSet: AppMetricSet, reachable: boolean) {
  metricSet.nodelinkUp.set(reachable ? 1 : 0);
  if (!reachable) metricSet.nodelinkUnreachableTotal.inc(1);
}

export function bindStabilitySignalMetrics(metricSet: AppMetricSet) {
  return onStabilitySignal((signal) => {
    switch (signal.type) {
      case 'voice_connect_failed':
        metricSet.voiceConnectFailuresTotal.inc(1, { kind: signal.kind });
        if (signal.kind === 'refused') metricSet.voiceJoinRefusalsTotal.inc(1, { code: refusalCodeLabel(signal.code) });
        return;
      case 'voice_reconnect':
        metricSet.voiceReconnectsTotal.inc(1, { outcome: signal.outcome });
        return;
      case 'voice_grant_swap':
        metricSet.voiceGrantSwapsTotal.inc(1, { kind: signal.kind, outcome: signal.ok ? 'ok' : 'failed' });
        return;
      case 'nodelink_load_failed':
        metricSet.nodelinkLoadFailuresTotal.inc(1, {
          source: KNOWN_NODELINK_SOURCES.has(signal.source) ? signal.source : 'other',
        });
        return;
      default:
        return;
    }
  });
}

export function bindGatewayMetrics(gateway: GatewayLike, metricSet: AppMetricSet, options: GatewayMetricOptions = {}) {
  const onConnectedChange = options.onConnectedChange ?? (() => {});

  const onOpen = () => {
    metricSet.gatewayConnected.set(1);
    const latency = gateway.getHeartbeatLatencyMs?.();
    metricSet.gatewayHeartbeatLatencyMs.set(Number.isFinite(latency) ? Number(latency) : 0);
    onConnectedChange(true);
  };
  const onClose = (code?: unknown) => {
    metricSet.gatewayClosesTotal.inc(1, { code: closeCodeLabel(code) });
    metricSet.gatewayConnected.set(0);
    metricSet.gatewayHeartbeatLatencyMs.set(0);
    onConnectedChange(false);
  };
  const onReconnectScheduled = () => {
    metricSet.gatewayReconnects.inc(1);
  };
  const onHeartbeatAck = (payload: { latencyMs?: number } | null | undefined) => {
    const latency = Number.isFinite(payload?.latencyMs)
      ? Number(payload?.latencyMs)
      : gateway.getHeartbeatLatencyMs?.();
    metricSet.gatewayHeartbeatLatencyMs.set(Number.isFinite(latency) ? Number(latency) : 0);
  };

  const onInvalidSession = (payload: { canResume?: boolean } | null | undefined) => {
    metricSet.gatewayInvalidSessionsTotal.inc(1, { resumable: payload?.canResume === true ? 'true' : 'false' });
  };
  const onIdentify = () => {
    metricSet.gatewaySessionStartsTotal.inc(1, { kind: 'identify' });
  };
  const onResume = () => {
    metricSet.gatewaySessionStartsTotal.inc(1, { kind: 'resume' });
  };

  gateway.on('open', onOpen);
  gateway.on('close', onClose);
  gateway.on('reconnect_scheduled', onReconnectScheduled);
  gateway.on('heartbeat_ack', onHeartbeatAck);
  gateway.on('invalid_session', onInvalidSession);
  gateway.on('identify', onIdentify);
  gateway.on('resume', onResume);

  metricSet.gatewayConnected.set(0);
  metricSet.gatewayHeartbeatLatencyMs.set(0);

  return () => {
    gateway.off('open', onOpen);
    gateway.off('close', onClose);
    gateway.off('reconnect_scheduled', onReconnectScheduled);
    gateway.off('heartbeat_ack', onHeartbeatAck);
    gateway.off('invalid_session', onInvalidSession);
    gateway.off('identify', onIdentify);
    gateway.off('resume', onResume);
  };
}

export function bindSessionMetrics(sessions: SessionsLike, metricSet: AppMetricSet, options: SessionMetricOptions = {}) {
  const telemetryIntervalMs = Math.max(1_000, Number.parseInt(String(options.telemetryIntervalMs ?? 5_000), 10) || 5_000);
  metricSet.sessionsActive.set(0);
  metricSet.sessionsVoiceConnected.set(0);
  metricSet.sessionsPlaying.set(0);
  metricSet.sessionsSnapshotDirty.set(0);
  metricSet.sessionsDiagnosticsActive.set(0);
  metricSet.sessionsIdleTimersActive.set(0);
  metricSet.sessionPlayerListenerEntries.set(0);
  metricSet.sessionPendingTracks.set(0);
  metricSet.voiceQueuedDurationMs.set(0);
  metricSet.processHeapUsedBytes.set(0);
  metricSet.processHeapTotalBytes.set(0);
  metricSet.processRssBytes.set(0);
  metricSet.processExternalBytes.set(0);
  metricSet.processArrayBuffersBytes.set(0);
  metricSet.eventLoopDelayP50Ms.set(0);
  metricSet.eventLoopDelayP99Ms.set(0);
  metricSet.eventLoopDelayMaxMs.set(0);

  const eventLoopDelay = monitorEventLoopDelay({ resolution: 10 });
  eventLoopDelay.enable();

  const onTrackStart = () => {
    metricSet.tracksStarted.inc(1);
    metricSet.sessionsActive.set(sessions.sessions.size);
  };
  const onTrackEnd = (payload: TrackEndMetricPayload | null | undefined) => {
    if (!payload || payload.seekRestart === true || !isTrackEndReason(payload.endReason)) return;
    metricSet.trackEndsTotal.inc(1, { reason: payload.endReason });
    if (isEarlyTrackEnd(payload.endReason, payload.elapsedSeconds, payload.durationSeconds)) {
      metricSet.tracksEndedEarlyTotal.inc(1, { reason: payload.endReason });
    }
  };
  const onTrackError = (payload: TrackErrorMetricPayload | null | undefined) => {
    metricSet.trackErrors.inc(1);
    metricSet.trackEndsTotal.inc(1, { reason: 'error' });
    if (isEarlyTrackEnd('error', 0, parseTrackDurationSeconds(payload?.track?.duration))) {
      metricSet.tracksEndedEarlyTotal.inc(1, { reason: 'error' });
    }
  };
  const onDestroyed = (payload: DestroyedMetricPayload | null | undefined) => {
    metricSet.sessionsActive.set(sessions.sessions.size);
    metricSet.sessionsDestroyedTotal.inc(1, { reason: destroyReasonLabel(payload?.reason) });
    const createdAt = Number(payload?.session?.createdAt);
    if (Number.isFinite(createdAt) && createdAt > 0) {
      metricSet.sessionLifetimeSeconds.observe(Math.max(0, (Date.now() - createdAt) / 1000));
    }
  };
  const publishTelemetry = () => {
    metricSet.sessionsActive.set(sessions.sessions.size);

    const memory = process.memoryUsage();
    metricSet.processHeapUsedBytes.set(memory.heapUsed);
    metricSet.processHeapTotalBytes.set(memory.heapTotal);
    metricSet.processRssBytes.set(memory.rss);
    metricSet.processExternalBytes.set(memory.external);
    metricSet.processArrayBuffersBytes.set(memory.arrayBuffers);

    metricSet.eventLoopDelayP50Ms.set(eventLoopDelay.percentile(50) / 1e6);
    metricSet.eventLoopDelayP99Ms.set(eventLoopDelay.percentile(99) / 1e6);
    metricSet.eventLoopDelayMaxMs.set(eventLoopDelay.max / 1e6);
    eventLoopDelay.reset();

    const telemetry = sessions.getMemoryTelemetry?.();
    if (!telemetry) return;

    metricSet.sessionsVoiceConnected.set(telemetry.voiceConnectionsConnected);
    metricSet.sessionsPlaying.set(telemetry.playersPlaying);
    metricSet.sessionsSnapshotDirty.set(telemetry.snapshotDirty);
    metricSet.sessionsDiagnosticsActive.set(telemetry.diagnosticsActive);
    metricSet.sessionsIdleTimersActive.set(telemetry.idleTimersActive);
    metricSet.sessionPlayerListenerEntries.set(telemetry.playerListenerEntries);
    metricSet.sessionPendingTracks.set(telemetry.pendingTracksTotal);
    metricSet.voiceQueuedDurationMs.set(Number(telemetry.voiceQueuedDurationMsMax ?? 0));
  };

  sessions.on('trackStart', onTrackStart);
  sessions.on('trackEnd', onTrackEnd);
  sessions.on('trackError', onTrackError);
  sessions.on('destroyed', onDestroyed);

  const interval = setInterval(() => {
    publishTelemetry();
  }, telemetryIntervalMs);
  interval.unref?.();
  publishTelemetry();

  return () => {
    clearInterval(interval);
    eventLoopDelay.disable();
    sessions.off('trackStart', onTrackStart);
    sessions.off('trackEnd', onTrackEnd);
    sessions.off('trackError', onTrackError);
    sessions.off('destroyed', onDestroyed);
  };
}




