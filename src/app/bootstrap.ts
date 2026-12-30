import dns from 'node:dns';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { writeHeapSnapshot } from 'node:v8';

import { loadConfig } from '../config.ts';
import { waitForGuildStreamSettled } from './guildStreamReady.ts';
import { createLogger } from '../core/logger.ts';
import { Gateway } from '../gateway.ts';
import { RestClient } from '../rest.ts';
import { CommandRouter, SessionManager, VoiceStateStore } from '../commands.ts';
import { LyricsService } from '../bot/services/lyricsService.ts';
import { subtext } from '../bot/fluxerMarkdown.ts';
import { GuildConfigStore } from '../bot/services/guildConfigStore.ts';
import { MongoService } from '../storage/mongo.ts';
import { initializePlayDlAuth } from '../integrations/playDlAuth.ts';
import { MusicLibraryStore } from '../bot/services/musicLibraryStore.ts';
import { PermissionService } from '../bot/services/permissionService.ts';
import { VoteService } from '../bot/services/voteService.ts';
import { VoteReminderService } from '../bot/services/voteReminderService.ts';
import { StageRadioService } from '../bot/services/stageRadioService.ts';
import { PlayLogStore } from '../bot/services/playLogStore.ts';
import { PlayLogRecorder } from '../bot/services/playLogRecorder.ts';
import { StatusChannelService } from '../monitoring/statusChannel.ts';
import { cpus, loadavg } from 'node:os';
import { StageSpeakerService } from '../bot/services/stageSpeakerService.ts';
import { createTranslator, resolveLocale } from '../i18n/index.ts';
import { MongoVoterStore } from '../bot/services/voterStore.ts';
import { pushFluxerListStats } from '../bot/services/fluxerListStats.ts';
import { buildFblCommands, pushFblCommands, pushFblStats, type FblTarget } from '../bot/services/fblSync.ts';
import { GuildStateCache } from '../bot/services/guildStateCache.ts';
import { skipChannelActionsWhileTimedOut } from '../bot/services/communicationTimeout.ts';
import { EarrapeProfileStore } from '../bot/services/earrapeProfileStore.ts';
import { MonitoringServer } from '../monitoring/server.ts';
import { DashboardServer } from '../monitoring/dashboardServer.ts';
import { buildMemberAvatarUrl } from '../dashboard/memberProfile.ts';
import { initializeSentry } from '../monitoring/sentry.ts';
import { loadFluxerVoiceNative } from '../voice/fluxerVoice/native.ts';
import { LoadHealth } from '../monitoring/loadHealth.ts';
import { onStabilitySignal } from '../monitoring/stabilitySignals.ts';
import { createErrorChannelReporter } from '../monitoring/errorChannel.ts';
import { NodeLinkClient } from '../player/musicPlayer/NodeLinkClient.ts';
import { LastFmClient, LIBREFM_API_BASE, LIBREFM_AUTH_BASE } from '../integrations/lastfm/LastFmClient.ts';
import { ListenBrainzClient } from '../integrations/listenbrainz/ListenBrainzClient.ts';
import { parseEncryptionKey } from '../integrations/lastfm/secretBox.ts';
import { LastFmAccountStore } from '../bot/services/lastFmAccountStore.ts';
import { LastFmCrownStore } from '../bot/services/lastFmCrownStore.ts';
import { createLastFmTarget, createListenBrainzTarget, ScrobbleService } from '../bot/services/scrobbleService.ts';
import { ShardRegistry } from '../bot/services/shardRegistry.ts';
import { collectListeningStats } from '../bot/services/listeningStats.ts';
import { fetchGlobalGuildCount } from '../bot/commands/helpers/guildStats.ts';
import { sanitizeBrokenLocalProxyEnv } from './proxy.ts';
import { setPrivateUrlPolicy } from '../utils/safeHttp.ts';
import { verifyApiConnectivity, resolveGatewayUrl } from './connectivity.ts';
import {
  bindGatewayMetrics,
  bindSessionMetrics,
  bindStabilitySignalMetrics,
  createAppMetrics,
  recordNodeLinkProbe,
  setProcessInfo,
} from './metrics.ts';
import { startHealthProbe } from './healthProbe.ts';
import { bindBotEvents, type BotEventsBinding } from './botEventsBinding.ts';
import { setupAnalytics, type AnalyticsHandle } from './analyticsSetup.ts';
import { AdminControls } from '../monitoring/admin/adminControls.ts';
import { AdminApi } from '../monitoring/admin/adminApi.ts';
import { WelcomeMessenger } from '../bot/services/welcomeMessage.ts';
import { BotEventLog } from '../bot/services/botEventLog.ts';
import { StabilityReport } from '../bot/services/stabilityReport.ts';
import { getAppVersion } from '../utils/appVersion.ts';
import { isGatewayRecovering, unhealthyExitThresholdMs } from './unhealthyExit.ts';
import {
  AUDIO_THREAD_WATCHDOG_INTERVAL_MS,
  AUDIO_THREAD_WATCHDOG_REQUIRED_BREACHES,
  countAudioCaptureThreads,
  evaluateAudioThreadWatchdog,
  leakedAudioThreads,
} from './audioThreadWatchdog.ts';
import { isPrimaryShard } from '../core/sharding.ts';
import { resolveMediaBase } from '../integrations/fluxerInstance.ts';
import { DashboardMemberDirectory } from '../dashboard/memberDirectory.ts';
import { PresenceController, type PresenceStats } from './presence.ts';
import type { SessionManagerOptions } from '../types/domain.ts';
const PRESENCE_ROTATION_INTERVAL_MS = 10 * 60 * 1000;
const NODELINK_PRESENCE_PROBE_MS = 60 * 1000;
const NODELINK_HEALTH_PROBE_MS = 60 * 1000;
const RSS_EXIT_CONSECUTIVE_BREACHES = 3;

type DnsWithDefaultOrder = typeof dns & {
  setDefaultResultOrder?: (order: string) => void;
};

type ConnectivityRest = Parameters<typeof resolveGatewayUrl>[0]['rest'];
type CommandRouterCtorOptions = ConstructorParameters<typeof CommandRouter>[0];
type PermissionServiceCtorOptions = ConstructorParameters<typeof PermissionService>[0];
type MongoServiceCtorOptions = ConstructorParameters<typeof MongoService>[0];

function toMegabytes(bytes: number): number {
  return Math.round(Number(bytes ?? 0) / 1024 / 1024);
}

export async function startApp() {
  const startedAt = Date.now();
  const config = loadConfig();
  const logger = createLogger({ level: config.logLevel, name: 'fluxer-bot' });

  sanitizeBrokenLocalProxyEnv(logger);

  const metricSet = createAppMetrics();
  setProcessInfo(metricSet, { startedAtMs: startedAt, version: getAppVersion() });
  const unbindStabilityMetrics = bindStabilitySignalMetrics(metricSet);
  let gatewayConnected = false;
  let shuttingDown = false;
  let unhealthySince = 0;
  let rssExitBreaches = 0;
  let unhealthyExitHandle: NodeJS.Timeout | null = null;
  let memoryTelemetryHandle: NodeJS.Timeout | null = null;
  let rssExitHandle: NodeJS.Timeout | null = null;
  let audioThreadWatchdogHandle: NodeJS.Timeout | null = null;
  let audioThreadBreaches = 0;

  (dns as DnsWithDefaultOrder).setDefaultResultOrder?.(config.dnsResultOrder);
  logger.info('DNS resolution order configured', { order: config.dnsResultOrder });
  setPrivateUrlPolicy({ allowPrivate: config.allowPrivateMediaUrls });

  await initializePlayDlAuth(config, logger.child('media-auth'));
  const sentryReporter = await initializeSentry(config, logger.child('sentry'));

  const rest = new RestClient({
    token: config.token,
    base: config.apiBase,
    timeoutMs: config.restTimeoutMs,
    maxRetries: config.restMaxRetries,
      retryBaseDelayMs: config.restRetryBaseDelayMs ?? undefined,
    logger: logger.child('rest'),
    metrics: {
      restRetriesTotal: metricSet.restRetriesTotal,
      restRateLimitedTotal: metricSet.restRateLimitedTotal,
      restGlobalRateLimitWaitMs: metricSet.restGlobalRateLimitWaitMs,
    },
  });
  const errorReporter = createErrorChannelReporter({
    channelId: config.errorChannelId,
    rest,
    inner: sentryReporter,
    logger: logger.child('error-channel'),
    shardLabel: config.shardCount > 1 ? String(config.shardId) : null,
    secrets: [
      config.token,
      config.mongoUri,
      config.spotifyClientSecret,
      config.spotifyRefreshToken,
      config.tidalToken,
      config.deezerArl,
      config.lastfmApiSecret,
      config.lastfmEncryptionKey,
      config.nodeLinkPassword,
      config.auddApiToken,
      config.fluxerlistApiKey,
      config.fblApiToken,
      config.dashboardApiSecret,
      config.sentryDsn,
    ],
  });

  const mongo = new MongoService({
    uri: config.mongoUri ?? undefined,
    dbName: config.mongoDb,
    maxPoolSize: config.mongoMaxPoolSize,
    minPoolSize: config.mongoMinPoolSize,
    connectTimeoutMs: config.mongoConnectTimeoutMs,
    serverSelectionTimeoutMs: config.mongoServerSelectionTimeoutMs,
    logger: logger.child('mongo'),
  } satisfies MongoServiceCtorOptions);
  await mongo.connect();
  metricSet.mongoConnected.set(1);

  const botEvents = new BotEventLog({
    collection: mongo.collection('bot_events') as never,
    shard: config.shardId,
    shardCount: config.shardCount,
    version: getAppVersion(),
    retentionDays: config.botEventsRetentionDays,
    logger: logger.child('bot-events'),
  });
  await botEvents.init().catch((err) => {
    logger.warn('Bot event index setup failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  });
  void botEvents.recordStart().catch(() => null);
  let botEventsBinding: BotEventsBinding | null = null;
  let restartExitRequested = false;
  const exitForRestart = (reason: string) => {
    if (restartExitRequested) return;
    restartExitRequested = true;
    botEvents.record('watchdog_exit', { reason, uptimeSeconds: botEvents.uptimeSeconds() });
    void botEvents.drain(2_000).finally(() => process.exit(1));
  };

  const pollMongoHealth = async () => {
    const started = Date.now();
    try {
      await mongo.ping();
      metricSet.mongoConnected.set(1);
      metricSet.mongoPingLatencyMs.set(Math.max(0, Date.now() - started));
      botEventsBinding?.noteMongo(true);
    } catch (err) {
      metricSet.mongoConnected.set(0);
      metricSet.mongoPingFailuresTotal.inc(1);
      botEventsBinding?.noteMongo(false);
      logger.warn('MongoDB ping failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  await pollMongoHealth();
  const mongoPingHandle = setInterval(() => {
    pollMongoHealth().catch(() => null);
  }, config.mongoPingIntervalMs);
  mongoPingHandle.unref?.();

  const guildConfigs = new GuildConfigStore({
    collection: mongo.collection('guild_configs'),
    logger: logger.child('guild-configs'),
    cacheTtlMs: config.guildConfigCacheTtlMs,
    maxCacheSize: config.guildConfigCacheMaxSize,
    defaults: {
      prefix: config.prefix,
      settings: {
        dedupeEnabled: config.defaultDedupeEnabled,
        stayInVoiceEnabled: config.defaultStayInVoiceEnabled,
        earrapeProtectionEnabled: false,
        normalizeEnabled: false,
        stageRadioEnabled: true,
        nowPlayingThreadEnabled: false,
        channelBitrateEnabled: false,
        minimalMode: false,
        volumePercent: config.defaultVolumePercent,
        voteSkipRatio: config.voteSkipRatio,
        voteSkipMinVotes: config.voteSkipMinVotes,
        djRoleIds: [],
        musicLogChannelId: null,
        language: config.defaultLanguage,
      },
    },
  });
  await guildConfigs.init();

  const musicLibrary = new MusicLibraryStore({
    guildPlaylistsCollection: mongo.collection('guild_playlists'),
    userFavoritesCollection: mongo.collection('user_favorites'),
    guildHistoryCollection: mongo.collection('guild_history'),
    guildFeaturesCollection: mongo.collection('guild_features'),
    guildSessionSnapshotsCollection: mongo.collection('guild_session_snapshots'),
    userProfilesCollection: mongo.collection('user_profiles'),
    guildRecapsCollection: mongo.collection('guild_recaps'),
    logger: logger.child('music-library'),
    maxPlaylistsPerGuild: config.maxSavedPlaylistsPerGuild,
    maxTracksPerPlaylist: config.maxSavedTracksPerPlaylist,
    maxSavedTracksPerPlaylist: config.maxSavedTracksPerPlaylist,
    maxFavoritesPerUser: config.maxFavoritesPerUser,
    maxHistoryTracks: config.persistentHistorySize,
  });
  await musicLibrary.init();
  const earrapeProfiles = new EarrapeProfileStore({
    collection: mongo.collection('guild_earrape_profiles'),
    logger: logger.child('earrape-profiles'),
  });
  await earrapeProfiles.init();

  const lastfmClient = config.lastfmEnabled && config.lastfmApiKey && config.lastfmApiSecret
    ? new LastFmClient({
      apiKey: config.lastfmApiKey,
      apiSecret: config.lastfmApiSecret,
      requestTimeoutMs: config.lastfmRequestTimeoutMs,
      logger: logger.child('lastfm'),
    })
    : null;

  const lastfmAccounts = lastfmClient && config.lastfmEncryptionKey
    ? new LastFmAccountStore({
      collection: mongo.collection('user_lastfm_accounts'),
      retryCollection: mongo.collection('lastfm_scrobble_retries'),
      encryptionKey: parseEncryptionKey(config.lastfmEncryptionKey),
      logger: logger.child('lastfm-accounts'),
    })
    : null;
  if (lastfmAccounts) await lastfmAccounts.init();
  const lastfmCrowns = lastfmAccounts
    ? new LastFmCrownStore({
      collection: mongo.collection('lastfm_crowns'),
      logger: logger.child('lastfm-crowns'),
    })
    : null;
  if (lastfmCrowns) await lastfmCrowns.init();

  const librefmBundle = config.librefmEnabled && config.lastfmEncryptionKey
    ? {
      client: new LastFmClient({
        apiKey: config.librefmApiKey,
        apiSecret: config.librefmApiSecret,
        apiBase: LIBREFM_API_BASE,
        authBase: LIBREFM_AUTH_BASE,
        serviceName: 'Libre.fm',
        requestTimeoutMs: config.lastfmRequestTimeoutMs,
        logger: logger.child('librefm'),
      }),
      accounts: new LastFmAccountStore({
        collection: mongo.collection('user_librefm_accounts'),
        retryCollection: mongo.collection('librefm_scrobble_retries'),
        encryptionKey: parseEncryptionKey(config.lastfmEncryptionKey),
        logger: logger.child('librefm-accounts'),
      }),
    }
    : null;
  if (librefmBundle) await librefmBundle.accounts.init();

  const listenbrainzBundle = config.listenbrainzEnabled && config.lastfmEncryptionKey
    ? {
      client: new ListenBrainzClient({
        requestTimeoutMs: config.lastfmRequestTimeoutMs,
        logger: logger.child('listenbrainz'),
      }),
      accounts: new LastFmAccountStore({
        collection: mongo.collection('user_listenbrainz_accounts'),
        retryCollection: mongo.collection('listenbrainz_scrobble_retries'),
        encryptionKey: parseEncryptionKey(config.lastfmEncryptionKey),
        logger: logger.child('listenbrainz-accounts'),
      }),
    }
    : null;
  if (listenbrainzBundle) await listenbrainzBundle.accounts.init();
  const scrobbleAccounts = { librefm: librefmBundle, listenbrainz: listenbrainzBundle };

  const connectivityRest = rest as ConnectivityRest;
  const gatewayUrl = await resolveGatewayUrl({ config, rest: connectivityRest, logger });
  const initialGuildCount = isPrimaryShard(config) ? await fetchGlobalGuildCount(rest).catch(() => null) : null;
  let presenceUpdateHandle: NodeJS.Timeout | null = null;
  let nodeLinkPresenceHandle: NodeJS.Timeout | null = null;
  let fluxerlistStatsHandle: NodeJS.Timeout | null = null;
  let fblStatsHandle: NodeJS.Timeout | null = null;
  let presenceBotName: string | null = null;
  const gatewayPresenceEnabled = Boolean(config.gatewayPresenceEnabled);
  const collectPresenceStats = async (): Promise<PresenceStats> => {
    const totals = await shardRegistry.totals().catch(() => null);
    const guildCount = totals ? totals.guildCount : await fetchGlobalGuildCount(rest).catch(() => null);
    const sessionCount = config.shardCount > 1 ? (totals?.playingCount ?? null) : sessions.sessions.size;
    return { guildCount, sessionCount };
  };
  const presence = new PresenceController({
    send: (next) => gateway.updatePresence(next),
    collect: collectPresenceStats,
    botName: () => presenceBotName,
    logger: logger.child('presence'),
  });
  const applyRotatingPresence = async (reason: string, statsOverride: PresenceStats | null = null): Promise<boolean> => {
    if (!gatewayPresenceEnabled) return false;
    return presence.rotate(reason, statsOverride);
  };
  const initialPresence = gatewayPresenceEnabled
    ? presence.initialPresence({ guildCount: initialGuildCount, sessionCount: 0 })
    : null;
  const fluxerVoice = config.fluxerVoiceEnabled ? loadFluxerVoiceNative() : null;
  if (fluxerVoice && !fluxerVoice.native) {
    logger.error('Fluxer Voice is enabled but its native module could not be loaded', { error: fluxerVoice.error });
  }
  const gateway = new Gateway({
    url: gatewayUrl,
    token: config.token,
    initialPresence,
    e2eeCapable: config.voiceE2eeEnabled,
    fluxerVoice: Boolean(fluxerVoice?.native),
    fluxerVoiceGuildIds: config.fluxerVoiceGuildIds,
    shardId: config.shardId,
    shardCount: config.shardCount,
    logger: logger.child('gateway'),
  });

  if (config.shardCount > 1) {
    logger.info('Running as a shard', {
      shardId: config.shardId,
      shardCount: config.shardCount,
    });
  }

  const voiceStateStore = new VoiceStateStore(logger.child('voice-state'));
  voiceStateStore.register(gateway);
  const guildStateCache = new GuildStateCache(logger.child('guild-state'));
  guildStateCache.register(gateway);
  voiceStateStore.useChannelSource(guildStateCache);
  skipChannelActionsWhileTimedOut(rest, guildStateCache);
  let guildStreamSettled = false;
  const shardRegistry = new ShardRegistry({
    collection: mongo.collection('bot_shards'),
    assignment: { shardId: config.shardId, shardCount: config.shardCount },
    dashboardUrl: config.dashboardApiEnabled ? config.dashboardApiAdvertiseUrl : null,
    stats: () => (guildStreamSettled
      ? {
        guildCount: guildStateCache.guildCount(),
        ...guildStateCache.memberTotals(),
        ...collectListeningStats(
          sessions.sessions.values(),
          (guildId, channelId, excluded) => voiceStateStore.countUsersInChannel(guildId, channelId, excluded),
          resolvedBotUserId,
        ),
      }
      : null),
    logger: logger.child('shard-registry'),
  });
  const sessionManagerOptions: SessionManagerOptions = {
    gateway,
    config,
    library: musicLibrary,
    earrapeProfiles,
    rest,
    voiceStateStore: voiceStateStore ?? null,
    logger: logger.child('sessions'),
    ...(guildConfigs
      ? { guildConfigs: guildConfigs as unknown as NonNullable<SessionManagerOptions['guildConfigs']> }
      : {}),
  };
  const sessions = new SessionManager(sessionManagerOptions);

  botEventsBinding = bindBotEvents(botEvents, gateway);
  const loadHealth = new LoadHealth({
    onChange: ({ down, failed, total }) => {
      const shard = config.shardCount > 1 ? ` (shard ${config.shardId})` : '';
      const text = down
        ? `**NodeLink is not answering**${shard}: ${failed} of the last ${total} track loads failed. A restart of NodeLink usually fixes this.`
        : `**NodeLink answers again**${shard}`;
      logger[down ? 'error' : 'info']('Track loading changed state', { down, failed, total });
      if (!config.errorChannelId) return;
      rest.sendMessage(config.errorChannelId, text).catch((err: unknown) => {
        logger.warn('Posting the track loading state failed', { error: err instanceof Error ? err.message : String(err) });
      });
    },
  });
  const offLoadSignals = onStabilitySignal((signal) => {
    if (signal.type === 'nodelink_load_answered') loadHealth.record(true);
    else if (signal.type === 'nodelink_load_failed' && signal.unanswered) loadHealth.record(false);
  });
  const unbindGatewayMetrics = bindGatewayMetrics(gateway, metricSet, {
    onConnectedChange: (connected) => {
      gatewayConnected = connected;
    },
  });
  const scrobbleTargets = [
    ...(lastfmClient && lastfmAccounts ? [createLastFmTarget(lastfmClient, lastfmAccounts)] : []),
    ...(librefmBundle
      ? [createLastFmTarget(librefmBundle.client, librefmBundle.accounts, {
        service: 'librefm',
        label: 'Libre.fm',
        announceMilestones: false,
      })]
      : []),
    ...(listenbrainzBundle ? [createListenBrainzTarget(listenbrainzBundle.client, listenbrainzBundle.accounts)] : []),
  ];
  const scrobbler = scrobbleTargets.length
    ? new ScrobbleService({
      targets: scrobbleTargets,
      voiceStateStore,
      rest,
      guildConfigs,
      logger: logger.child('scrobbler'),
      minDurationSec: config.lastfmScrobbleMinSeconds,
      fallbackLocale: config.defaultLanguage,
      flushRetries: isPrimaryShard(config),
      metrics: {
        scrobblesTotal: metricSet.lastfmScrobblesTotal,
        scrobbleFailuresTotal: metricSet.lastfmScrobbleFailuresTotal,
        nowPlayingTotal: metricSet.lastfmNowPlayingTotal,
        accountsLinked: metricSet.lastfmAccountsLinked,
      },
    })
    : null;
  if (scrobbler) {
    scrobbler.bind(sessions);
    scrobbler.start();
    logger.info('Scrobbling enabled', { services: scrobbleTargets.map((target) => target.service) });
  }

  const unbindSessionMetrics = bindSessionMetrics(sessions, metricSet, {
    telemetryIntervalMs: config.memoryTelemetryIntervalMs,
  });
  const memoryLogger = logger.child('memory');
  const logMemoryTelemetry = (reason: string) => {
    const telemetry = sessions.getMemoryTelemetry();
    memoryLogger.debug('Runtime memory telemetry', {
      reason,
      sessionsTotal: telemetry.sessionsTotal,
      voiceConnectionsConnected: telemetry.voiceConnectionsConnected,
      playersPlaying: telemetry.playersPlaying,
      snapshotDirty: telemetry.snapshotDirty,
      diagnosticsActive: telemetry.diagnosticsActive,
      idleTimersActive: telemetry.idleTimersActive,
      playerListenerEntries: telemetry.playerListenerEntries,
      pendingTracksTotal: telemetry.pendingTracksTotal,
      heapUsedMb: toMegabytes(telemetry.memory.heapUsedBytes),
      heapTotalMb: toMegabytes(telemetry.memory.heapTotalBytes),
      rssMb: toMegabytes(telemetry.memory.rssBytes),
      externalMb: toMegabytes(telemetry.memory.externalBytes),
      arrayBuffersMb: toMegabytes(telemetry.memory.arrayBuffersBytes),
    });
  };
  if (config.memoryTelemetryLogIntervalMs > 0) {
    memoryTelemetryHandle = setInterval(() => {
      logMemoryTelemetry('interval');
    }, config.memoryTelemetryLogIntervalMs);
    memoryTelemetryHandle.unref?.();
  }
  if (config.memoryRssExitMb > 0) {
    const rssExitThresholdBytes = config.memoryRssExitMb * 1024 * 1024;
    rssExitHandle = setInterval(() => {
      if (shuttingDown) return;

      const beforeGc = sessions.getMemoryTelemetry();
      if (beforeGc.memory.rssBytes < rssExitThresholdBytes) {
        rssExitBreaches = 0;
        return;
      }

      const maybeGc = (globalThis as typeof globalThis & { gc?: () => void }).gc;
      if (typeof maybeGc === 'function') {
        maybeGc();
      }

      const telemetry = sessions.getMemoryTelemetry();
      if (telemetry.memory.rssBytes < rssExitThresholdBytes) {
        rssExitBreaches = 0;
        return;
      }

      rssExitBreaches += 1;
      const meta = {
        rssMb: toMegabytes(telemetry.memory.rssBytes),
        memoryRssExitMb: config.memoryRssExitMb,
        rssExitBreaches,
        requiredBreaches: RSS_EXIT_CONSECUTIVE_BREACHES,
        heapUsedMb: toMegabytes(telemetry.memory.heapUsedBytes),
        externalMb: toMegabytes(telemetry.memory.externalBytes),
        arrayBuffersMb: toMegabytes(telemetry.memory.arrayBuffersBytes),
        sessionsTotal: telemetry.sessionsTotal,
        voiceConnectionsConnected: telemetry.voiceConnectionsConnected,
        playersPlaying: telemetry.playersPlaying,
      };

      if (rssExitBreaches < RSS_EXIT_CONSECUTIVE_BREACHES) {
        memoryLogger.warn('Runtime RSS exceeded configured threshold', meta);
        return;
      }

      memoryLogger.error('Runtime RSS stayed above configured threshold, exiting for supervisor restart', meta);
      exitForRestart('rss_limit');
    }, config.memoryTelemetryIntervalMs);
    rssExitHandle.unref?.();
  }

  const writeHeapSnapshotOnSignal = (reason: string) => {
    const snapshotDir = resolve(config.heapSnapshotDir || '.heap-snapshots');
    mkdirSync(snapshotDir, { recursive: true });
    const safeReason = String(reason ?? 'manual').replace(/[^a-z0-9_-]+/gi, '-').toLowerCase() || 'manual';
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filePath = join(snapshotDir, `heap-${safeReason}-${process.pid}-${timestamp}.heapsnapshot`);
    const writtenPath = writeHeapSnapshot(filePath);
    const telemetry = sessions.getMemoryTelemetry();

    memoryLogger.warn('Heap snapshot written', {
      reason: safeReason,
      path: writtenPath,
      sessionsTotal: telemetry.sessionsTotal,
      heapUsedMb: toMegabytes(telemetry.memory.heapUsedBytes),
      rssMb: toMegabytes(telemetry.memory.rssBytes),
    });
  };
  const heapSnapshotSignalHandler = () => {
    try {
      writeHeapSnapshotOnSignal('sigusr2');
    } catch (err) {
      memoryLogger.error('Failed to write heap snapshot', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
  const heapSnapshotSignalEnabled = config.heapSnapshotSignalEnabled && process.platform !== 'win32';
  if (heapSnapshotSignalEnabled) {
    process.on('SIGUSR2', heapSnapshotSignalHandler);
    memoryLogger.info('Heap snapshot signal handler enabled', {
      signal: 'SIGUSR2',
      dir: resolve(config.heapSnapshotDir || '.heap-snapshots'),
    });
  }

  const lyrics = new LyricsService(logger.child('lyrics'));
  const me = await verifyApiConnectivity({ config, rest: connectivityRest, logger });
  presenceBotName = String(me?.username ?? '').trim() || presenceBotName;
  guildStateCache.setBotUserId(me?.id ?? null);
  const permissionOptions = {
    state: guildStateCache,
    rest,
    botUserId: me?.id ?? null,
    logger: logger.child('permissions'),
  } satisfies PermissionServiceCtorOptions;
  const permissions = new PermissionService(permissionOptions);

  const voterStore = new MongoVoterStore(mongo.collection('fluxerlist_voters'));
  if (config.voteRewardsEnabled) {
    await voterStore.init().catch((err) => {
      logger.warn('Voter store index setup failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }
  const voteService = new VoteService({
    apiBase: config.fluxerlistApiBase,
    apiKey: config.voteRewardsEnabled ? config.fluxerlistApiKey : null,
    botId: config.fluxerlistBotId,
    logger: logger.child('votes'),
    refreshIntervalMs: config.voteRefreshIntervalMs,
    pollApi: isPrimaryShard(config),
    store: voterStore,
  });

  const voteReminder = config.voteUrl && config.voteReminderAfterTracks > 0
    ? new VoteReminderService({
      collection: mongo.collection('user_vote_reminders'),
      voteUrl: config.voteUrl,
      afterTracks: config.voteReminderAfterTracks,
      hasVoted: (userId) => voteService.hasVoted(userId),
      rest,
      guildConfigs,
      fallbackLocale: config.defaultLanguage,
      logger: logger.child('vote-reminder'),
    })
    : null;
  const playLog = new PlayLogStore({
    collection: mongo.collection('play_events') as never,
    retentionDays: config.playLogRetentionDays,
    logger: logger.child('play-log'),
  });
  await playLog.init().catch((err) => {
    logger.warn('Play log index setup failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  });
  const playLogRecorder = new PlayLogRecorder({
    store: playLog,
    listenersIn: (guildId, channelId) => voiceStateStore.getUsersInChannel(guildId, channelId),
    logger: logger.child('play-log'),
  });
  playLogRecorder.bind(sessions as never);

  const guildTranslator = async (guildId: string) => {
    const guildConfig = await guildConfigs.get(guildId).catch(() => null);
    return createTranslator(resolveLocale({
      guildLocale: guildConfig?.settings?.language ?? null,
      fallbackLocale: config.defaultLanguage,
    }));
  };
  const stageSessionFor = (guildId: string, channelId: string) => sessions.listByGuild(guildId).find((entry) => (
    entry.connection?.channelId === channelId || entry.targetVoiceChannelId === channelId
  ));
  const stageRadio = new StageRadioService({
    rest,
    logger: logger.child('stage-radio'),
    isEnabled: async (guildId) => (await guildConfigs.get(guildId).catch(() => null))?.settings?.stageRadioEnabled !== false,
    canModerate: (guildId, channelId) => permissions.canBotModerateStage(guildId, channelId),
    initialTopic: async (guildId, channelId) => {
      const player = stageSessionFor(guildId, channelId)?.player;
      const pending = Array.isArray(player?.pendingTracks) ? player.pendingTracks : [];
      const title = (player?.currentTrack as { title?: unknown } | null | undefined)?.title
        ?? (pending[0] as { title?: unknown } | undefined)?.title;
      return String(title ?? '').trim() || (await guildTranslator(guildId))('stage.radioTopic');
    },
  });
  stageRadio.register(gateway);
  sessions.on('trackStart', (payload: { session?: { guildId?: string | null; connection?: { channelId?: string | null } | null } | null; track?: { title?: unknown } | null } | undefined) => {
    const guildId = String(payload?.session?.guildId ?? '');
    const channelId = String(payload?.session?.connection?.channelId ?? '');
    if (guildId && channelId) stageRadio.updateTopic(guildId, channelId, payload?.track?.title);
  });

  const stageSpeaker = new StageSpeakerService({
    rest,
    logger: logger.child('stage'),
    beforePromote: (guildId, channelId) => stageRadio.ensureLive(guildId, channelId),
    onStageChannel: (guildId, channelId, active) => {
      voiceStateStore.setStageChannel(guildId, channelId, active);
      gateway.subscribeStageAudience(guildId, active ? channelId : null);
      if (!active) stageRadio.forget(guildId, channelId);
    },
    onNeedsSpeaker: async (guildId, channelId) => {
      const session = stageSessionFor(guildId, channelId);
      const textChannelId = session?.settings?.musicLogChannelId ?? session?.textChannelId ?? null;
      if (!textChannelId) return;
      const t = await guildTranslator(guildId);
      await rest.sendMessage(textChannelId, {
        content: [
          t('stage.needsSpeaker', { channel: `<#${channelId}>` }),
          subtext(t('stage.needsSpeakerHint')),
        ].join('\n'),
        allowed_mentions: { parse: [], users: [], roles: [], replied_user: false },
      }).catch(() => null);
    },
  });
  stageSpeaker.register(gateway);
  sessions.awaitStageSpeaker = (guildId, channelId) => stageSpeaker.waitUntilSpeaker(guildId, channelId);
  sessions.isVoiceJoinBlocked = (guildId) => guildStateCache.isBotTimedOut(guildId);

  if (voteReminder) {
    await voteReminder.init().catch((err) => {
      logger.warn('Vote reminder index setup failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
    voteReminder.bind(sessions);
  }

  const routerOptions = {
    config,
    voteService,
    ...(lastfmClient && lastfmAccounts
      ? { lastfm: { client: lastfmClient, accounts: lastfmAccounts, scrobbler, crowns: lastfmCrowns } }
      : {}),
    scrobbleAccounts,
    playLog,
    stability: new StabilityReport({
      botEvents: mongo.collection('bot_events') as never,
      playEvents: mongo.collection('play_events') as never,
    }),
    logger: logger.child('commands'),
    rest: rest as CommandRouterCtorOptions['rest'],
    gateway,
    sessions,
    voiceStateStore,
    lyrics,
    library: musicLibrary,
    permissionService: permissions,
    guildStateCache,
    shardTotals: () => shardRegistry.totals(),
    metrics: {
      commandsTotal: metricSet.commandsTotal,
    },
    errorReporter,
    botUserId: me?.id ?? null,
    botAvatarUrl: me?.id ? buildMemberAvatarUrl(me.id, me.avatar ?? null, config.fluxerCdnBase) : null,
    startedAt,
    ...(guildConfigs
      ? { guildConfigs: guildConfigs as unknown as NonNullable<CommandRouterCtorOptions['guildConfigs']> }
      : {}),
  };
  const router = new CommandRouter(routerOptions);

  let resolvedBotUserId: string | null = null;
  let persistentRestoreStarted = false;
  let botListStartupPushDone = false;
  const setBotUserId = (botUserId: string | null | undefined, source: string) => {
    const normalized = botUserId ? String(botUserId) : null;
    if (!normalized || normalized === resolvedBotUserId) return;

    resolvedBotUserId = normalized;
    sessions.setBotUserId(normalized);
    scrobbler?.setBotUserId(normalized);
    voteReminder?.setBotUserId(normalized);
    playLogRecorder.setBotUserId(normalized);
    stageSpeaker.setBotUserId(normalized);
    permissions.setBotUserId(normalized);
    guildStateCache.setBotUserId(normalized);
    router.setBotUserId(normalized);
    voteService.setBotId(config.fluxerlistBotId ?? normalized);
    voteService.start();
    logger.info('Bot user id resolved', { source, botUserId: normalized });
  };

  setBotUserId(me?.id, 'rest');

  const analytics: AnalyticsHandle | null = config.analyticsEnabled
    ? await setupAnalytics({
      collection: (name) => mongo.collection(name),
      registry: metricSet.registry,
      config,
      version: getAppVersion(),
      gateway,
      sessions: sessions as never,
      guilds: guildStateCache,
      usersInChannel: (guildId, channelId) => voiceStateStore.getUsersInChannel(guildId, channelId),
      botUserId: () => resolvedBotUserId,
      logger: logger.child('analytics'),
    })
    : null;
  router.analytics = analytics?.recorder ?? null;
  const adminControls = new AdminControls({
    collection: (name) => mongo.collection(name),
    logger: logger.child('admin'),
  });
  await adminControls.init().catch((err) => {
    logger.warn('Admin state setup failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  });
  router.adminControls = adminControls;
  router.adminUserIds = new Set(config.adminUserIds);
  const welcome = config.welcomeMessageEnabled
    ? new WelcomeMessenger({
      canSend: (guildId, channelId) => permissions.canBotSendMessages(guildId, channelId),
      send: (channelId, text) => router.responder.info(channelId, text),
      prefix: config.prefix,
      fallbackLocale: config.defaultLanguage,
      dashboardUrl: config.dashboardPublicUrl,
      logger: logger.child('welcome'),
    })
    : null;
  gateway.on('guild_joined', ({ guildId, guild }: { guildId: string; guild?: unknown }) => {
    if (!adminControls.isGuildBlocked(guildId)) {
      if (!welcome) return;
      const timer = setTimeout(() => {
        welcome.greet((guild ?? { id: guildId }) as never).catch(() => null);
      }, 3_000);
      timer.unref?.();
      return;
    }
    logger.info('Leaving a blocked guild', { guildId });
    rest.request('DELETE', `/users/@me/guilds/${guildId}`).catch((err: unknown) => {
      logger.warn('Failed to leave a blocked guild', {
        guildId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  });
  analytics?.start();


  const fluxerlistLogger = logger.child('fluxerlist');
  const pushFluxerListStatsSafe = async (reason: string): Promise<void> => {
    if (!config.fluxerlistStatsEnabled || !config.fluxerlistApiKey) return;
    if (!isPrimaryShard(config)) return;
    const botId = config.fluxerlistBotId ?? resolvedBotUserId;
    if (!botId) {
      fluxerlistLogger.debug('Skipping FluxerList stats push: bot id not resolved yet', { reason });
      return;
    }
    const guildCount = await fetchGlobalGuildCount(rest).catch(() => null);
    if (guildCount == null || !Number.isFinite(guildCount)) {
      fluxerlistLogger.debug('Skipping FluxerList stats push: guild count unavailable', { reason });
      return;
    }
    try {
      await pushFluxerListStats({
        apiBase: config.fluxerlistApiBase,
        botId,
        apiKey: config.fluxerlistApiKey,
        guildCount,
      });
      fluxerlistLogger.info('FluxerList stats pushed', { reason, botId, guildCount });
    } catch (err) {
      fluxerlistLogger.warn('FluxerList stats push failed', {
        reason,
        error: err instanceof Error ? err.message : String(err),
      });
      errorReporter?.captureException?.(err, { source: 'fluxerlist_stats' });
    }
  };

  const fblLogger = logger.child('fbl');
  const resolveFblTarget = (): FblTarget | null => {
    if (!config.fblEnabled || !config.fblApiToken || !isPrimaryShard(config)) return null;
    const botId = config.fblBotId ?? resolvedBotUserId;
    if (!botId) return null;
    return { apiBase: config.fblApiBase, botId, token: config.fblApiToken };
  };
  const pushFblStatsSafe = async (reason: string): Promise<void> => {
    const target = resolveFblTarget();
    if (!target) return;
    const guildCount = await fetchGlobalGuildCount(rest).catch(() => null);
    if (guildCount == null || !Number.isFinite(guildCount)) {
      fblLogger.debug('Skipping FBL stats push: guild count unavailable', { reason });
      return;
    }
    try {
      await pushFblStats({ ...target, guildCount });
      fblLogger.info('FBL stats pushed', { reason, botId: target.botId, guildCount });
    } catch (err) {
      fblLogger.warn('FBL stats push failed', {
        reason,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
  const syncFblCommandsSafe = async (): Promise<void> => {
    const target = resolveFblTarget();
    if (!target) return;
    const commands = buildFblCommands(router.registry.listByRegistration());
    try {
      await pushFblCommands({ ...target, commands });
      fblLogger.info('FBL command list synced', { count: commands.length });
    } catch (err) {
      fblLogger.warn('FBL command sync failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  gateway.on('READY', (payload) => {
    setBotUserId(payload?.user?.id, 'gateway_ready');
    const readyGuildCount = Array.isArray(payload?.guilds) ? payload.guilds.length : null;
    presenceBotName = String(payload?.user?.username ?? '').trim() || presenceBotName;
    applyRotatingPresence(
      'ready',
      config.shardCount > 1 ? null : { guildCount: readyGuildCount, sessionCount: sessions.sessions.size },
    ).catch(() => null);
    if (!botListStartupPushDone) {
      botListStartupPushDone = true;
      pushFluxerListStatsSafe('startup').catch(() => null);
      pushFblStatsSafe('startup').catch(() => null);
      syncFblCommandsSafe().catch(() => null);
    }

    if (!persistentRestoreStarted) {
      persistentRestoreStarted = true;
      waitForGuildStreamSettled(gateway, { expected: readyGuildCount ?? 0 })
        .then((settled) => {
          guildStreamSettled = true;
          shardRegistry.heartbeat().catch(() => null);
          logger.info('Guild stream settled, starting persistent voice session restore', settled);
          return sessions.restorePersistentVoiceSessions();
        })
        .catch((err) => {
          logger.warn('Persistent voice session restore failed', {
            error: err instanceof Error ? err.message : String(err),
          });
        });
    }
  });

  gateway.on('RESUMED', () => {
    applyRotatingPresence('resumed').catch(() => null);
  });

  const monitoringNodeLinkClient = config.nodeLinkEnabled && config.nodeLinkBaseUrl
    ? new NodeLinkClient({
        baseUrl: config.nodeLinkBaseUrl,
        password: config.nodeLinkPassword,
        requestTimeoutMs: Math.min(config.nodeLinkRequestTimeoutMs, 5_000),
      })
    : null;
  const stopNodeLinkProbe = monitoringNodeLinkClient
    ? startHealthProbe({
      check: () => monitoringNodeLinkClient.getInfo(),
      intervalMs: NODELINK_HEALTH_PROBE_MS,
      onResult: (up) => {
        recordNodeLinkProbe(metricSet, up);
        botEventsBinding?.noteNodeLink(up);
      },
    })
    : null;

  const monitoringServer = new MonitoringServer({
    enabled: config.monitoringEnabled,
    host: config.monitoringHost,
    port: config.monitoringPort,
    logger: logger.child('monitoring'),
    metrics: metricSet.registry,
    getHealth: async () => {
      const baseHealth = {
        ok: !shuttingDown && (gatewayConnected || Date.now() - startedAt < 60_000),
        gatewayConnected,
        shuttingDown,
        sessions: sessions.sessions.size,
        uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
        memory: (() => {
          const telemetry = sessions.getMemoryTelemetry();
          return {
            heapUsedMb: toMegabytes(telemetry.memory.heapUsedBytes),
            heapTotalMb: toMegabytes(telemetry.memory.heapTotalBytes),
            rssMb: toMegabytes(telemetry.memory.rssBytes),
            externalMb: toMegabytes(telemetry.memory.externalBytes),
            arrayBuffersMb: toMegabytes(telemetry.memory.arrayBuffersBytes),
          };
        })(),
      };

      if (!monitoringNodeLinkClient) {
        return {
          ...baseHealth,
          nodelink: {
            configured: false,
          },
        };
      }

      try {
        const info = await monitoringNodeLinkClient.getInfo();
        return {
          ...baseHealth,
          nodelink: {
            configured: true,
            reachable: true,
            isNodelink: Boolean(info.isNodelink),
            version: String(info.version?.semver ?? '').trim() || null,
          },
        };
      } catch (err) {
        return {
          ...baseHealth,
          nodelink: {
            configured: true,
            reachable: false,
            error: err instanceof Error ? err.message : String(err),
          },
        };
      }
    },
  });
  await monitoringServer.start().catch((err) => {
    logger.warn('Monitoring server failed to start', {
      error: err instanceof Error ? err.message : String(err),
    });
  });

  const dashboardMediaBase = config.dashboardApiEnabled
    ? await resolveMediaBase(config.apiBase, config.fluxerCdnBase, { logger: logger.child('instance') })
    : config.fluxerCdnBase;
  const memberDirectory = config.dashboardApiEnabled
    ? new DashboardMemberDirectory({
      requestMembers: (guildId, userIds, nonce) => gateway.requestGuildMembers(guildId, userIds, nonce),
      fetchMember: (guildId, userId) => rest.getGuildMember(guildId, userId),
      cdnBase: dashboardMediaBase,
      logger: logger.child('member-directory'),
    })
    : null;
  if (memberDirectory) {
    gateway.on('GUILD_MEMBERS_CHUNK', (payload) => memberDirectory.handleChunk(payload));
    sessions.on('tracksAdded', (payload: { session?: { guildId?: string | null } | null; tracks?: unknown } | undefined) => {
      memberDirectory.noteTracksAdded(payload?.session?.guildId, payload?.tracks);
    });
  }
  const dashboardServer = new DashboardServer({
    enabled: config.dashboardApiEnabled,
    listShards: () => shardRegistry.list(),
    shardTotals: () => shardRegistry.totals(),
    admin: config.adminUserIds.length
      ? new AdminApi({
        collection: (name) => mongo.collection(name),
        controls: adminControls,
        adminUserIds: config.adminUserIds,
        shardId: config.shardId,
        shardCount: config.shardCount,
        version: getAppVersion(),
        startedAt,
        sessions: sessions as never,
        guilds: guildStateCache,
        usersInChannel: (guildId, channelId) => voiceStateStore.getUsersInChannel(guildId, channelId),
        botUserId: () => resolvedBotUserId,
        rest: rest as never,
        logger: logger.child('admin'),
      })
      : null,
    host: config.dashboardApiHost,
    port: config.dashboardApiPort,
    secret: config.dashboardApiSecret,
    requireTicket: config.dashboardApiRequireTicket,
    allowedOrigins: config.dashboardApiAllowedOrigins,
    progressIntervalMs: config.dashboardApiProgressIntervalMs,
    cdnBase: dashboardMediaBase,
    logger: logger.child('dashboard'),
    shardAssignment: { shardId: config.shardId, shardCount: config.shardCount },
    sessions,
    voiceStateStore,
    botUserId: me?.id ?? null,
    resolveMemberRoleIds: (guildId, userId) => permissions.getMemberRoleIds(guildId, userId),
    guildConfigs,
    library: musicLibrary,
    lastfm: lastfmClient && lastfmAccounts
      ? { client: lastfmClient, accounts: lastfmAccounts }
      : null,
    scrobbleServices: scrobbleAccounts,
    guildStateCache,
    resolveChannelName: async (channelId) => {
      const cached = guildStateCache.channelName(channelId);
      if (cached) return cached;
      try {
        const channel = await rest.getChannel(channelId) as { name?: string } | null;
        return String(channel?.name ?? '').trim() || null;
      } catch {
        return null;
      }
    },
    resolveGuildName: async (guildId) => {
      const cached = guildStateCache.guildName(guildId);
      if (cached) return cached;
      try {
        const guild = await rest.getGuild(guildId) as { name?: string } | null;
        return String(guild?.name ?? '').trim() || null;
      } catch {
        return null;
      }
    },
    getGuildMember: (guildId, userId) => rest.getGuildMember(guildId, userId),
    memberDirectory,
    getVoiceState: (guildId, userId) => rest.getVoiceState(guildId, userId),
    listGuildRoles: (guildId) => rest.listGuildRoles(guildId),
    listGuildChannels: (guildId) => rest.listGuildChannels(guildId),
    listGuildMembers: (guildId, options) => rest.listGuildMembers(guildId, options),
    lyrics,
    listBotGuildIds: async () => {
      const ids = new Set<string>();
      for (const guildId of guildStateCache.guilds.keys()) {
        const safe = String(guildId ?? '').trim();
        if (safe) ids.add(safe);
      }

      let after: string | undefined;
      for (let page = 0; page < 20; page += 1) {
        const chunk = await rest.listCurrentUserGuilds({
          limit: 200,
          ...(after ? { after } : {}),
        }).catch(() => null) as Array<{ id?: string }> | null;
        if (!Array.isArray(chunk) || chunk.length === 0) break;

        for (const guild of chunk) {
          const id = String(guild?.id ?? '').trim();
          if (id) ids.add(id);
        }

        if (chunk.length < 200) break;
        const lastId = String(chunk[chunk.length - 1]?.id ?? '').trim();
        if (!lastId) break;
        after = lastId;
      }

      return [...ids];
    },
    isBotInGuild: async (guildId) => {
      const safeGuildId = String(guildId ?? '').trim();
      if (!safeGuildId) return false;
      if (guildStateCache.guilds.has(safeGuildId)) return true;
      if (!me?.id) return false;
      try {
        await rest.getGuildMember(safeGuildId, me.id);
        return true;
      } catch {
        return false;
      }
    },
  });
  await dashboardServer.start().catch((err) => {
    logger.warn('Dashboard API failed to start', {
      error: err instanceof Error ? err.message : String(err),
    });
  });
  await shardRegistry.init().catch((err) => {
    logger.warn('Shard registry index setup failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  });
  shardRegistry.start();

  const getRuntimeHealth = () => ({
    ok: !shuttingDown && (gatewayConnected || Date.now() - startedAt < 60_000),
    gatewayConnected,
    shuttingDown,
  });

  if (config.unhealthyExitEnabled) {
    let lastGatewayReconnectActivityAtMs: number | null = null;
    gateway.on('reconnect_scheduled', () => {
      lastGatewayReconnectActivityAtMs = Date.now();
    });

    unhealthyExitHandle = setInterval(() => {
      const health = getRuntimeHealth();
      if (health.ok) {
        unhealthySince = 0;
        return;
      }

      const exitState = {
        gatewayConnected,
        lastGatewayReconnectActivityAtMs,
        nowMs: Date.now(),
      };
      const exitAfterMs = unhealthyExitThresholdMs(config, exitState);

      if (!unhealthySince) {
        unhealthySince = Date.now();
        logger.warn('Runtime became unhealthy', {
          unhealthyExitAfterMs: exitAfterMs,
          gatewayRecovering: isGatewayRecovering(exitState),
        });
        return;
      }

      const unhealthyForMs = Date.now() - unhealthySince;
      if (unhealthyForMs < exitAfterMs) return;

      logger.error('Runtime stayed unhealthy beyond threshold, exiting for container restart', {
        unhealthyForMs,
        unhealthyExitAfterMs: exitAfterMs,
        gatewayConnected,
        gatewayRecovering: isGatewayRecovering(exitState),
        startedAt,
      });
      exitForRestart('unhealthy');
    }, config.unhealthyCheckIntervalMs);
    unhealthyExitHandle.unref?.();
  }

  gateway.on('MESSAGE_CREATE', (message) => {
    memberDirectory?.noteMessage(message);
    router.handleMessage(message).catch((err) => {
      logger.error('Unhandled MESSAGE_CREATE handler error', {
        error: err instanceof Error ? err.message : String(err),
      });
      errorReporter?.captureException?.(err, { source: 'message_create_handler' });
    });
  });

  gateway.on('guild_left', ({ guildId }: { guildId: string }) => {
    sessions.destroy(guildId, 'guild_left').catch((err) => {
      logger.warn('Failed to close sessions of a left guild', {
        guildId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  });

  gateway.on('MESSAGE_REACTION_ADD', (payload) => {
    router.handleReactionAdd(payload).catch((err) => {
      logger.warn('Unhandled MESSAGE_REACTION_ADD handler error', {
        error: err instanceof Error ? err.message : String(err),
      });
      errorReporter?.captureException?.(err, { source: 'message_reaction_add_handler' });
    });
  });

  gateway.on('MESSAGE_REACTION_REMOVE', (payload) => {
    router.handleReactionRemove(payload).catch((err) => {
      logger.warn('Unhandled MESSAGE_REACTION_REMOVE handler error', {
        error: err instanceof Error ? err.message : String(err),
      });
      errorReporter?.captureException?.(err, { source: 'message_reaction_remove_handler' });
    });
  });

  gateway.connect();
  if (gatewayPresenceEnabled) {
    presenceUpdateHandle = setInterval(() => {
      applyRotatingPresence('interval').catch((err) => {
        logger.debug('Gateway presence refresh failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }, PRESENCE_ROTATION_INTERVAL_MS);
    presenceUpdateHandle.unref?.();
  }
  if (gatewayPresenceEnabled && monitoringNodeLinkClient) {
    nodeLinkPresenceHandle = setInterval(() => {
      monitoringNodeLinkClient.getInfo()
        .then(() => true, () => false)
        .then((reachable) => presence.noteNodeLinkProbe(reachable))
        .catch(() => null);
    }, NODELINK_PRESENCE_PROBE_MS);
    nodeLinkPresenceHandle.unref?.();
  }
  if (config.fluxerlistStatsEnabled && config.fluxerlistApiKey && isPrimaryShard(config)) {
    fluxerlistStatsHandle = setInterval(() => {
      pushFluxerListStatsSafe('interval').catch(() => null);
    }, config.fluxerlistStatsIntervalMs);
    fluxerlistStatsHandle.unref?.();
  }
  if (config.fblEnabled && config.fblApiToken && isPrimaryShard(config)) {
    fblStatsHandle = setInterval(() => {
      pushFblStatsSafe('interval').catch(() => null);
    }, config.fblStatsIntervalMs);
    fblStatsHandle.unref?.();
  }

  const statusChannel = config.statusChannelId && isPrimaryShard(config)
    ? new StatusChannelService({
      rest,
      channelId: config.statusChannelId,
      botUserId: () => resolvedBotUserId,
      logger: logger.child('status-channel'),
      collect: async () => {
        const [records, totals, nodelinkUp, databaseUp] = await Promise.all([
          shardRegistry.list().catch(() => null),
          shardRegistry.totals().catch(() => null),
          monitoringNodeLinkClient ? monitoringNodeLinkClient.getInfo().then(() => true, () => false) : Promise.resolve(true),
          mongo.ping().then(() => true, () => false),
        ]);
        const shardsUp = records
          ? new Set(records.filter((record) => record.shardCount === config.shardCount).map((record) => record.shardId)).size
          : (gatewayConnected ? 1 : 0);
        return {
          checks: {
            gateway: gatewayConnected && (records == null || shardsUp >= config.shardCount),
            nodelink: nodelinkUp,
            database: databaseUp,
          },
          guilds: totals?.guildCount ?? guildStateCache.guildCount(),
          playing: totals?.playingCount ?? null,
          listeners: totals?.listenerCount ?? null,
          shardsUp,
          shardCount: config.shardCount,
          gatewayPingMs: gateway.getHeartbeatLatencyMs(),
          loadAverage: loadavg()[0] ?? null,
          cpuCount: cpus().length || null,
        };
      },
    })
    : null;
  statusChannel?.start();

  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    statusChannel?.stop();

    logger.warn('Shutdown requested', { signal });
    botEvents.record(signal.startsWith('SIG') ? 'shutdown' : 'watchdog_exit', {
      ...(signal.startsWith('SIG') ? { signal } : { reason: signal }),
      uptimeSeconds: botEvents.uptimeSeconds(),
    });
    botEventsBinding?.unbind();
    offLoadSignals();

    await shardRegistry.stop().catch((err) => {
      logger.warn('Shard registry shutdown failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
    await sessions.shutdown().catch((err) => {
      logger.error('Session shutdown failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    });

    scrobbler?.stop();
    voteReminder?.stop();
    stageSpeaker.stop();
    unbindSessionMetrics();
    unbindGatewayMetrics();
    unbindStabilityMetrics();
    stopNodeLinkProbe?.();
    if (presenceUpdateHandle) {
      clearInterval(presenceUpdateHandle);
      presenceUpdateHandle = null;
    }
    if (nodeLinkPresenceHandle) {
      clearInterval(nodeLinkPresenceHandle);
      nodeLinkPresenceHandle = null;
    }
    if (fluxerlistStatsHandle) {
      clearInterval(fluxerlistStatsHandle);
      fluxerlistStatsHandle = null;
    }
    if (fblStatsHandle) {
      clearInterval(fblStatsHandle);
      fblStatsHandle = null;
    }
    if (unhealthyExitHandle) {
      clearInterval(unhealthyExitHandle);
      unhealthyExitHandle = null;
    }
    if (memoryTelemetryHandle) {
      clearInterval(memoryTelemetryHandle);
      memoryTelemetryHandle = null;
    }
    if (rssExitHandle) {
      clearInterval(rssExitHandle);
      rssExitHandle = null;
    }
    if (audioThreadWatchdogHandle) {
      clearInterval(audioThreadWatchdogHandle);
      audioThreadWatchdogHandle = null;
    }
    if (heapSnapshotSignalEnabled) {
      process.off('SIGUSR2', heapSnapshotSignalHandler);
    }

    gateway.disconnect();
    await monitoringServer.stop().catch((err) => {
      logger.error('Monitoring server shutdown failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
    await dashboardServer.stop().catch((err) => {
      logger.error('Dashboard API shutdown failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
    await analytics?.stop().catch(() => null);
    adminControls.stop();
    await botEvents.drain(2_000);
    botEvents.stop();
    await mongo.close().catch((err) => {
      logger.error('MongoDB shutdown failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
    clearInterval(mongoPingHandle);
    metricSet.mongoConnected.set(0);
    await errorReporter?.flush?.(1_500);

    setTimeout(() => {
      process.exit(0);
    }, 200).unref();
  };

  process.on('SIGINT', () => {
    shutdown('SIGINT').catch(() => process.exit(1));
  });

  process.on('SIGTERM', () => {
    shutdown('SIGTERM').catch(() => process.exit(1));
  });

  if (config.audioThreadIdleRestart > 0 || config.audioThreadRestart > 0) {
    const audioThreadPolicy = {
      idleRestartLeakedThreads: config.audioThreadIdleRestart,
      restartLeakedThreads: config.audioThreadRestart,
    };
    audioThreadWatchdogHandle = setInterval(() => {
      if (shuttingDown) return;
      void countAudioCaptureThreads().then((captureThreads) => {
        if (captureThreads == null || shuttingDown) return;
        metricSet.audioCaptureThreads.set(captureThreads);

        const telemetry = sessions.getMemoryTelemetry();
        const sample = {
          captureThreads,
          voiceConnectionsConnected: telemetry.voiceConnectionsConnected,
          playersPlaying: telemetry.playersPlaying,
        };
        const verdict = evaluateAudioThreadWatchdog(audioThreadPolicy, sample);
        if (verdict === 'ok') {
          audioThreadBreaches = 0;
          return;
        }

        audioThreadBreaches += 1;
        const meta = {
          ...sample,
          leakedThreads: leakedAudioThreads(sample),
          verdict,
          audioThreadBreaches,
          requiredBreaches: AUDIO_THREAD_WATCHDOG_REQUIRED_BREACHES,
        };
        if (audioThreadBreaches < AUDIO_THREAD_WATCHDOG_REQUIRED_BREACHES) {
          logger.warn('Leaked audio capture threads above threshold', meta);
          return;
        }

        logger.error('Restarting to release leaked audio capture threads', meta);
        shutdown('audio-thread-watchdog').catch(() => process.exit(1));
      });
    }, AUDIO_THREAD_WATCHDOG_INTERVAL_MS);
    audioThreadWatchdogHandle.unref?.();
  }

  process.on('unhandledRejection', (reason) => {
    logger.error('Unhandled promise rejection', {
      error: reason instanceof Error ? reason.message : String(reason),
    });
    errorReporter?.captureException?.(reason instanceof Error ? reason : new Error(String(reason)), {
      source: 'unhandled_rejection',
    });
  });

  process.on('uncaughtException', (err) => {
    logger.error('Uncaught exception', {
      error: err instanceof Error ? err.message : String(err),
    });
    errorReporter?.captureException?.(err, { source: 'uncaught_exception' });
  });

  return { shutdown };
}




