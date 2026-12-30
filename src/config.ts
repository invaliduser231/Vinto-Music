import { ConfigurationError } from './core/errors.ts';
import { parseShardAssignment } from './core/sharding.ts';
import { DEFAULT_LOCALE, normalizeLocale } from './i18n/index.ts';

function parsePositiveInt(value: unknown, fallback: number): number {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const FLUXERLIST_MIN_INTERVAL_MS = 5 * 60 * 1000;

function parseNonNegativeInt(value: unknown, fallback: number): number {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function parseBool(value: unknown, fallback = false): boolean {
  if (value == null) return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return fallback;
}

function parseRatio(value: unknown, fallback: number): number {
  const parsed = Number.parseFloat(String(value ?? ''));
  if (!Number.isFinite(parsed)) return fallback;
  if (parsed <= 0 || parsed > 1) return fallback;
  return parsed;
}

function ensureUrlScheme(value: unknown, fallbackScheme: string): string {
  const trimmed = String(value ?? '').trim();
  if (!trimmed) return '';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return trimmed;
  return `${fallbackScheme}://${trimmed.replace(/^\/+/, '')}`;
}

function parseAdvertiseUrl(value: unknown, port: number): string {
  const raw = String(value ?? '').trim();
  if (!raw) return `http://127.0.0.1:${port}`;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ConfigurationError('DASHBOARD_API_ADVERTISE_URL must be an absolute http(s) URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ConfigurationError('DASHBOARD_API_ADVERTISE_URL must be an absolute http(s) URL');
  }
  return parsed.origin;
}

function stripTrailingSlashes(pathname: string): string {
  if (!pathname || pathname === '/') return '/';
  const normalized = pathname.replace(/\/+$/g, '');
  return normalized || '/';
}

function normalizeApiBase(value: unknown): string {
  const fallback = 'https://fluxer.com/api/v1';
  if (!value) return fallback;

  const candidate = ensureUrlScheme(value, 'https');
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return fallback;
  }

  const host = parsed.hostname.toLowerCase();
  if (host === 'app.fluxer.app' || host === 'web.fluxer.app') {
    return fallback;
  }

  parsed.hash = '';
  const path = stripTrailingSlashes(parsed.pathname);
  if (host === 'api.fluxer.app') {
    if (path === '/' || path.toLowerCase() === '/api' || path.toLowerCase() === '/api/v1') {
      parsed.pathname = '/v1';
    } else {
      parsed.pathname = path;
    }
  } else if (host === 'fluxer.com' || host === 'www.fluxer.com') {
    if (path === '/' || path.toLowerCase() === '/api' || path.toLowerCase() === '/v1') {
      parsed.pathname = '/api/v1';
    } else {
      parsed.pathname = path;
    }
  } else {
    parsed.pathname = path === '/' ? '' : path;
  }

  return parsed.toString().replace(/\/$/, '');
}

const OFFICIAL_NON_GATEWAY_HOSTS = new Set(['app.fluxer.app', 'api.fluxer.app', 'web.fluxer.app', 'fluxer.com', 'www.fluxer.com']);

function normalizeGatewayUrl(value: unknown): string {
  const fallback = 'wss://gateway.fluxer.com';
  if (!value) return fallback;

  const candidate = ensureUrlScheme(value, 'wss');
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return fallback;
  }

  const host = parsed.hostname.toLowerCase();
  if (OFFICIAL_NON_GATEWAY_HOSTS.has(host)) {
    return fallback;
  }

  if (parsed.protocol === 'https:') parsed.protocol = 'wss:';
  if (parsed.protocol === 'http:') parsed.protocol = 'ws:';

  parsed.hash = '';
  parsed.pathname = stripTrailingSlashes(parsed.pathname);

  return parsed.toString().replace(/\/$/, '');
}

function normalizeNodeLinkBaseUrl(value: unknown): string | null {
  const raw = String(value ?? '').trim();
  if (!raw) return null;

  const candidate = ensureUrlScheme(raw, 'http');
  try {
    return new URL(candidate).toString().replace(/\/$/, '');
  } catch {
    throw new ConfigurationError('NODELINK_BASE_URL must be a valid http(s) URL');
  }
}

function normalizeDnsResultOrder(value: unknown): 'ipv4first' | 'verbatim' {
  const normalized = String(value ?? '').trim().toLowerCase();
  if (!normalized) return 'ipv4first';
  if (normalized === 'ipv4first' || normalized === 'verbatim') return normalized;
  throw new ConfigurationError('DNS_RESULT_ORDER must be one of: ipv4first, verbatim');
}

function normalizeYouTubePlaylistResolver(value: unknown): 'ytdlp' | 'playdl' {
  const normalized = String(value ?? '').trim().toLowerCase();
  if (!normalized || normalized === 'auto') return 'ytdlp';
  if (normalized === 'ytdlp' || normalized === 'playdl') return normalized;
  throw new ConfigurationError('YOUTUBE_PLAYLIST_RESOLVER must be one of: ytdlp, playdl, auto');
}

function normalizeNodeLinkRoutingMode(value: unknown): 'smart' | 'all' | 'youtube-only' {
  const normalized = String(value ?? '').trim().toLowerCase();
  if (!normalized || normalized === 'auto') return 'smart';
  if (normalized === 'smart' || normalized === 'all' || normalized === 'youtube-only') {
    return normalized;
  }
  if (normalized === 'youtube') return 'youtube-only';
  throw new ConfigurationError('NODELINK_ROUTING_MODE must be one of: smart, all, youtube-only, auto');
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const token = env.BOT_TOKEN?.trim();
  if (!token) {
    throw new ConfigurationError('Missing environment variable BOT_TOKEN');
  }

  const prefix = (env.PREFIX ?? '!').trim() || '!';
  const logLevel = (env.LOG_LEVEL ?? 'info').toLowerCase();

  const config = {
    token,
    prefix,
    logLevel,
    apiBase: normalizeApiBase(env.API_BASE),
    gatewayUrl: normalizeGatewayUrl(env.GATEWAY_URL),
    fluxerCdnBase: env.FLUXER_CDN_BASE?.trim().replace(/\/+$/, '') || null,
    ...parseShardAssignment(env.SHARD_ID, env.SHARD_COUNT),
    gatewayPresenceEnabled: parseBool(env.GATEWAY_PRESENCE_ENABLED, false),
    dnsResultOrder: normalizeDnsResultOrder(env.DNS_RESULT_ORDER),
    allowPrivateMediaUrls: parseBool(env.ALLOW_PRIVATE_MEDIA_URLS, false),
    nowPlayingCardEnabled: parseBool(env.NOW_PLAYING_CARD_ENABLED, true),
    autoGatewayUrl: parseBool(env.AUTO_GATEWAY_URL, true),
    gatewayOnlyMode: parseBool(env.GATEWAY_ONLY_MODE, false),
    strictStartupCheck: parseBool(env.STRICT_STARTUP_CHECK, false),
    enableEmbeds: parseBool(env.ENABLE_EMBEDS, true),
    allowDefaultPrefixFallback: parseBool(env.ALLOW_DEFAULT_PREFIX_FALLBACK, false),

    apiCheckRetries: parsePositiveInt(env.API_CHECK_RETRIES, 5),
    apiCheckDelayMs: parsePositiveInt(env.API_CHECK_DELAY_MS, 1_000),

    restTimeoutMs: parsePositiveInt(env.REST_TIMEOUT_MS, 10_000),
    restMaxRetries: parsePositiveInt(env.REST_MAX_RETRIES, 4),
    restRetryBaseDelayMs: parsePositiveInt(env.REST_RETRY_BASE_DELAY_MS, 300),

    sessionIdleMs: parsePositiveInt(env.SESSION_IDLE_MS, 5 * 60_000),
    maxConcurrentVoiceChannelsPerGuild: parsePositiveInt(env.MAX_CONCURRENT_VOICE_CHANNELS_PER_GUILD, 5),
    sessionSnapshotMinWriteIntervalMs: parsePositiveInt(env.SESSION_SNAPSHOT_MIN_WRITE_INTERVAL_MS, 10_000),
    sessionSnapshotFlushIntervalMs: parsePositiveInt(env.SESSION_SNAPSHOT_FLUSH_INTERVAL_MS, 30_000),
    sessionSnapshotMaxPendingTracks: parsePositiveInt(env.SESSION_SNAPSHOT_MAX_PENDING_TRACKS, 25),
    maxQueueSize: parsePositiveInt(env.MAX_QUEUE_SIZE, 100),
    maxTrackLengthHours: parsePositiveInt(env.MAX_TRACK_LENGTH_HOURS, 6),
    maxPlaylistTracks: parsePositiveInt(env.MAX_PLAYLIST_TRACKS, 25),
    maxSavedPlaylistsPerGuild: parsePositiveInt(env.MAX_SAVED_PLAYLISTS_PER_GUILD, 100),
    maxSavedTracksPerPlaylist: parsePositiveInt(env.MAX_SAVED_TRACKS_PER_PLAYLIST, 500),
    maxFavoritesPerUser: parsePositiveInt(env.MAX_FAVORITES_PER_USER, 500),
    persistentHistorySize: parsePositiveInt(env.PERSISTENT_HISTORY_SIZE, 200),
    defaultVolumePercent: parsePositiveInt(env.DEFAULT_VOLUME_PERCENT, 100),
    maxVolumePercent: parsePositiveInt(env.MAX_VOLUME_PERCENT, 200),
    minVolumePercent: parseNonNegativeInt(env.MIN_VOLUME_PERCENT, 0),
    voiceMaxBitrate: parsePositiveInt(env.VOICE_MAX_BITRATE, 192_000),
    playLogRetentionDays: parsePositiveInt(env.PLAY_LOG_RETENTION_DAYS, 400),
    botEventsRetentionDays: parsePositiveInt(env.BOT_EVENTS_RETENTION_DAYS, 400),
    welcomeMessageEnabled: parseBool(env.WELCOME_MESSAGE_ENABLED, true),
    dashboardPublicUrl: /^https?:\/\//i.test(String(env.DASHBOARD_PUBLIC_URL ?? '').trim()) ? String(env.DASHBOARD_PUBLIC_URL).trim().replace(/\/+$/, '') : null,
    analyticsEnabled: parseBool(env.ANALYTICS_ENABLED, true),
    analyticsRetentionDays: parsePositiveInt(env.ANALYTICS_RETENTION_DAYS, 400),
    analyticsSampleRetentionDays: parsePositiveInt(env.ANALYTICS_SAMPLE_RETENTION_DAYS, 14),
    analyticsHashSecret: env.ANALYTICS_HASH_SECRET?.trim() || null,
    adminUserIds: String(env.ADMIN_USER_IDS?.trim() || env.BOT_OWNER_USER_ID || '')
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => /^\d+$/.test(entry)),
    voiceConnectTimeoutMs: parsePositiveInt(env.VOICE_CONNECT_TIMEOUT_MS, 8_000),
    voiceE2eeEnabled: parseBool(env.VOICE_E2EE_ENABLED, false),
    fluxerVoiceEnabled: parseBool(env.FLUXER_VOICE_ENABLED, false),
    fluxerVoiceGuildIds: String(env.FLUXER_VOICE_GUILD_IDS ?? '')
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => /^\d+$/.test(entry)),
    voiceStereoEnabled: parseBool(env.VOICE_STEREO_ENABLED, true),

    mongoUri: env.MONGODB_URI?.trim() || null,
    mongoDb: env.MONGODB_DB?.trim() || 'fluxer_music_bot',
    mongoMaxPoolSize: parsePositiveInt(env.MONGODB_MAX_POOL_SIZE, 20),
    mongoMinPoolSize: parseNonNegativeInt(env.MONGODB_MIN_POOL_SIZE, 5),
    mongoConnectTimeoutMs: parsePositiveInt(env.MONGODB_CONNECT_TIMEOUT_MS, 10_000),
    mongoServerSelectionTimeoutMs: parsePositiveInt(env.MONGODB_SERVER_SELECTION_TIMEOUT_MS, 10_000),
    mongoPingIntervalMs: parsePositiveInt(env.MONGODB_PING_INTERVAL_MS, 15_000),
    guildConfigCacheTtlMs: parsePositiveInt(env.GUILD_CONFIG_CACHE_TTL_MS, 60_000),
    guildConfigCacheMaxSize: parsePositiveInt(env.GUILD_CONFIG_CACHE_MAX_SIZE, 5_000),

    spotifyClientId: env.SPOTIFY_CLIENT_ID?.trim() || null,
    spotifyClientSecret: env.SPOTIFY_CLIENT_SECRET?.trim() || null,
    spotifyRefreshToken: env.SPOTIFY_REFRESH_TOKEN?.trim() || null,
    spotifyMarket: (env.SPOTIFY_MARKET?.trim() || 'US').toUpperCase(),
    tidalToken: env.TIDAL_TOKEN?.trim() || null,
    tidalCountryCode: (env.TIDAL_COUNTRY_CODE?.trim() || 'US').toUpperCase(),
    appleMusicMediaApiToken: env.APPLE_MUSIC_MEDIA_API_TOKEN?.trim() || null,
    appleMusicAutoToken: parseBool(env.APPLE_MUSIC_AUTO_TOKEN, true),
    appleMusicMarket: (env.APPLE_MUSIC_MARKET?.trim() || 'US').toUpperCase(),
    soundcloudClientId: env.SOUNDCLOUD_CLIENT_ID?.trim() || null,
    soundcloudAutoClientId: parseBool(env.SOUNDCLOUD_AUTO_CLIENT_ID, true),
    deezerArl: env.DEEZER_ARL?.trim() || null,
    strictMediaAuth: parseBool(env.STRICT_MEDIA_AUTH, false),

    lastfmEnabled: parseBool(env.LASTFM_ENABLED, false),
    lastfmApiKey: env.LASTFM_API_KEY?.trim() || null,
    lastfmApiSecret: env.LASTFM_API_SECRET?.trim() || null,
    lastfmEncryptionKey: env.LASTFM_ENCRYPTION_KEY?.trim() || null,
    lastfmRequestTimeoutMs: parsePositiveInt(env.LASTFM_REQUEST_TIMEOUT_MS, 10_000),
    lastfmScrobbleMinSeconds: parsePositiveInt(env.LASTFM_SCROBBLE_MIN_SECONDS, 30),
    lastfmAutoplayDefaultEnabled: parseBool(env.LASTFM_AUTOPLAY_DEFAULT_ENABLED, false),
    librefmEnabled: parseBool(env.LIBREFM_ENABLED, false),
    librefmApiKey: env.LIBREFM_API_KEY?.trim() || 'vinto-music-bot-librefm-client00',
    librefmApiSecret: env.LIBREFM_API_SECRET?.trim() || 'vinto-music-bot',
    listenbrainzEnabled: parseBool(env.LISTENBRAINZ_ENABLED, false),

    ffmpegBin: env.FFMPEG_BIN?.trim() || null,
    ytdlpBin: env.YTDLP_BIN?.trim() || null,
    ytdlpCookiesFile: env.YTDLP_COOKIES_FILE?.trim() || null,
    ytdlpCookiesFromBrowser: env.YTDLP_COOKIES_FROM_BROWSER?.trim() || null,
    ytdlpYoutubeClient: env.YTDLP_YOUTUBE_CLIENT?.trim() || null,
    ytdlpExtraArgs: env.YTDLP_EXTRA_ARGS?.trim() || null,
    ytdlpProxyUrl: env.YTDLP_PROXY_URL?.trim() || null,
    youtubePlaylistResolver: normalizeYouTubePlaylistResolver(env.YOUTUBE_PLAYLIST_RESOLVER),

    defaultLanguage: normalizeLocale(env.DEFAULT_LANGUAGE) ?? DEFAULT_LOCALE,
    defaultDedupeEnabled: parseBool(env.DEFAULT_DEDUPE_ENABLED, false),
    defaultStayInVoiceEnabled: parseBool(env.DEFAULT_247_ENABLED, false),
    voteSkipRatio: parseRatio(env.VOTE_SKIP_RATIO, 0.5),
    voteSkipMinVotes: parsePositiveInt(env.VOTE_SKIP_MIN_VOTES, 2),

    enableYtSearch: parseBool(env.ENABLE_YT_SEARCH, true),
    enableYtPlayback: parseBool(env.ENABLE_YT_PLAYBACK, true),
    enableSpotifyImport: parseBool(env.ENABLE_SPOTIFY_IMPORT, true),
    enableDeezerImport: parseBool(env.ENABLE_DEEZER_IMPORT, true),
    enableTidalImport: parseBool(env.ENABLE_TIDAL_IMPORT, true),
    nodeLinkEnabled: parseBool(env.NODELINK_ENABLED, false),
    nodeLinkBaseUrl: normalizeNodeLinkBaseUrl(env.NODELINK_BASE_URL),
    nodeLinkPassword: env.NODELINK_PASSWORD?.trim() || null,
    nodeLinkDefaultSearch: env.NODELINK_DEFAULT_SEARCH?.trim() || 'search',
    nodeLinkMirrorSearchOrder: env.NODELINK_MIRROR_SEARCH_ORDER?.trim()
      || 'dzsearch,ytmsearch,ytsearch',
    nodeLinkRoutingMode: normalizeNodeLinkRoutingMode(env.NODELINK_ROUTING_MODE),
    nodeLinkRequestTimeoutMs: parsePositiveInt(env.NODELINK_REQUEST_TIMEOUT_MS, 15_000),
    nodeLinkStreamStartTimeoutMs: parsePositiveInt(env.NODELINK_STREAM_START_TIMEOUT_MS, 10_000),
    playCommandCooldownMs: parseNonNegativeInt(env.PLAY_COMMAND_COOLDOWN_MS, 2_000),
    searchResultLimit: parsePositiveInt(env.SEARCH_RESULT_LIMIT, 5),
    searchPickTimeoutMs: parsePositiveInt(env.SEARCH_PICK_TIMEOUT_MS, 45_000),
    playbackDiagnosticsEnabled: parseBool(env.PLAYBACK_DIAGNOSTICS_ENABLED, false),
    playbackDiagnosticsIntervalMs: parsePositiveInt(env.PLAYBACK_DIAGNOSTICS_INTERVAL_MS, 1_000),
    auddApiToken: env.AUDD_API_TOKEN?.trim() || null,
    fluxerlistStatsEnabled: parseBool(env.FLUXERLIST_STATS_ENABLED, false),
    fluxerlistApiKey: env.FLUXERLIST_API_KEY?.trim() || null,
    fluxerlistBotId: env.FLUXERLIST_BOT_ID?.trim() || null,
    fluxerlistApiBase: (env.FLUXERLIST_API_BASE?.trim() || 'https://fluxerlist.com').replace(/\/+$/, ''),
    fluxerlistStatsIntervalMs: Math.max(FLUXERLIST_MIN_INTERVAL_MS, parsePositiveInt(env.FLUXERLIST_STATS_INTERVAL_MS, 1_800_000)),
    fblEnabled: parseBool(env.FBL_ENABLED, false),
    fblApiToken: env.FBL_API_TOKEN?.trim() || null,
    fblBotId: env.FBL_BOT_ID?.trim() || null,
    fblApiBase: (env.FBL_API_BASE?.trim() || 'https://fbl.gg').replace(/\/+$/, ''),
    fblStatsIntervalMs: Math.max(FLUXERLIST_MIN_INTERVAL_MS, parsePositiveInt(env.FBL_STATS_INTERVAL_MS, 1_800_000)),
    inviteUrl: env.INVITE_URL?.trim() || null,
    voteRewardsEnabled: parseBool(env.VOTE_REWARDS_ENABLED, false),
    voteRefreshIntervalMs: Math.max(FLUXERLIST_MIN_INTERVAL_MS, parsePositiveInt(env.VOTE_REFRESH_INTERVAL_MS, 3_600_000)),
    voteUrl: env.VOTE_URL?.trim() || null,
    voteReminderAfterTracks: parseNonNegativeInt(env.VOTE_REMINDER_AFTER_TRACKS, 5),
    memoryTelemetryIntervalMs: parsePositiveInt(env.MEMORY_TELEMETRY_INTERVAL_MS, 15_000),
    memoryTelemetryLogIntervalMs: parseNonNegativeInt(env.MEMORY_TELEMETRY_LOG_INTERVAL_MS, 300_000),
    memoryRssExitMb: parseNonNegativeInt(env.MEMORY_RSS_EXIT_MB, 0),
    audioThreadIdleRestart: parseNonNegativeInt(env.AUDIO_THREAD_IDLE_RESTART, 150),
    audioThreadRestart: parseNonNegativeInt(env.AUDIO_THREAD_RESTART, 400),
    heapSnapshotSignalEnabled: parseBool(env.HEAP_SNAPSHOT_SIGNAL_ENABLED, true),
    heapSnapshotDir: env.HEAP_SNAPSHOT_DIR?.trim() || '.heap-snapshots',

    commandRateLimitEnabled: parseBool(env.COMMAND_RATE_LIMIT_ENABLED, true),
    commandUserWindowMs: parsePositiveInt(env.COMMAND_USER_WINDOW_MS, 10_000),
    commandUserMax: parsePositiveInt(env.COMMAND_USER_MAX, 8),
    commandGuildWindowMs: parsePositiveInt(env.COMMAND_GUILD_WINDOW_MS, 10_000),
    commandGuildMax: parsePositiveInt(env.COMMAND_GUILD_MAX, 40),
    commandRateLimitBypass: String(env.COMMAND_RATE_LIMIT_BYPASS ?? 'help,ping')
      .split(',')
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean),

    monitoringEnabled: parseBool(env.MONITORING_ENABLED, true),
    monitoringHost: (env.MONITORING_HOST ?? '0.0.0.0').trim() || '0.0.0.0',
    monitoringPort: parsePositiveInt(env.MONITORING_PORT, 9091),
    dashboardApiEnabled: parseBool(env.DASHBOARD_API_ENABLED, false),
    dashboardApiHost: (env.DASHBOARD_API_HOST ?? '127.0.0.1').trim() || '127.0.0.1',
    dashboardApiPort: parsePositiveInt(env.DASHBOARD_API_PORT, 9092),
    dashboardApiSecret: env.DASHBOARD_API_SECRET?.trim() || null,
    dashboardApiRequireTicket: parseBool(env.DASHBOARD_API_REQUIRE_TICKET, true),
    dashboardApiAllowedOrigins: String(env.DASHBOARD_API_ALLOWED_ORIGINS ?? 'http://localhost:3000')
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean),
    dashboardApiProgressIntervalMs: parsePositiveInt(env.DASHBOARD_API_PROGRESS_INTERVAL_MS, 2000),
    dashboardApiAdvertiseUrl: parseAdvertiseUrl(env.DASHBOARD_API_ADVERTISE_URL, parsePositiveInt(env.DASHBOARD_API_PORT, 9092)),
    unhealthyExitEnabled: parseBool(env.UNHEALTHY_EXIT_ENABLED, true),
    unhealthyExitAfterMs: parsePositiveInt(env.UNHEALTHY_EXIT_AFTER_MS, 180_000),
    gatewayOutageExitAfterMs: parsePositiveInt(env.GATEWAY_OUTAGE_EXIT_AFTER_MS, 1_800_000),
    unhealthyCheckIntervalMs: parsePositiveInt(env.UNHEALTHY_CHECK_INTERVAL_MS, 5_000),

    sentryDsn: env.SENTRY_DSN?.trim() || null,
    errorChannelId: /^\d{6,}$/.test(env.ERROR_CHANNEL_ID?.trim() ?? '') ? env.ERROR_CHANNEL_ID!.trim() : null,
    statusChannelId: /^\d{6,}$/.test(env.STATUS_CHANNEL_ID?.trim() ?? '') ? env.STATUS_CHANNEL_ID!.trim() : null,
    sentryEnvironment: (env.SENTRY_ENVIRONMENT?.trim() || env.NODE_ENV?.trim() || 'production'),
  };

  if (!config.mongoUri) {
    throw new ConfigurationError('Missing environment variable MONGODB_URI');
  }

  if (config.minVolumePercent > config.maxVolumePercent) {
    throw new ConfigurationError('MIN_VOLUME_PERCENT cannot be greater than MAX_VOLUME_PERCENT');
  }

  if (config.defaultVolumePercent < config.minVolumePercent || config.defaultVolumePercent > config.maxVolumePercent) {
    throw new ConfigurationError('DEFAULT_VOLUME_PERCENT is out of configured volume bounds');
  }

  if (config.searchResultLimit > 10) {
    throw new ConfigurationError('SEARCH_RESULT_LIMIT must be <= 10');
  }

  if (config.nodeLinkEnabled && !config.nodeLinkBaseUrl) {
    throw new ConfigurationError('NODELINK_BASE_URL is required when NODELINK_ENABLED=1');
  }

  if (config.fluxerlistStatsEnabled && !config.fluxerlistApiKey) {
    throw new ConfigurationError('FLUXERLIST_API_KEY is required when FLUXERLIST_STATS_ENABLED=1');
  }

  if (config.fblEnabled && !config.fblApiToken) {
    throw new ConfigurationError('FBL_API_TOKEN is required when FBL_ENABLED=1');
  }

  if (config.lastfmEnabled) {
    if (!config.lastfmApiKey) {
      throw new ConfigurationError('LASTFM_API_KEY is required when LASTFM_ENABLED=1');
    }
    if (!config.lastfmApiSecret) {
      throw new ConfigurationError('LASTFM_API_SECRET is required when LASTFM_ENABLED=1');
    }
    if (!config.lastfmEncryptionKey) {
      throw new ConfigurationError('LASTFM_ENCRYPTION_KEY is required when LASTFM_ENABLED=1');
    }
  }

  if ((config.librefmEnabled || config.listenbrainzEnabled) && !config.lastfmEncryptionKey) {
    throw new ConfigurationError('LASTFM_ENCRYPTION_KEY is required when LIBREFM_ENABLED=1 or LISTENBRAINZ_ENABLED=1');
  }

  if (config.dashboardApiEnabled && !config.dashboardApiSecret) {
    throw new ConfigurationError('DASHBOARD_API_SECRET is required when DASHBOARD_API_ENABLED=1');
  }

  if (config.dashboardApiEnabled && config.dashboardApiSecret && config.dashboardApiSecret.length < 24) {
    throw new ConfigurationError('DASHBOARD_API_SECRET must be at least 24 characters when DASHBOARD_API_ENABLED=1');
  }

  return Object.freeze(config);
}

export type AppConfig = ReturnType<typeof loadConfig>;


