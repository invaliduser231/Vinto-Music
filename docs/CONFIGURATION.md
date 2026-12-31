# Configuration Reference

Most runtime environment variables are parsed in `src/config.ts`. [`deploy/.env.example`](../deploy/.env.example) is the template to copy from. A small number of values are read directly outside `src/config.ts`, mainly owner-only or script-only helpers.

## Required

| Variable | Description |
| --- | --- |
| `BOT_TOKEN` | Bot token used for REST and Gateway authentication. |
| `MONGODB_URI` | MongoDB connection string. |

## Self-Hosting Notes

- The intended deployment target is Fluxer. The default `API_BASE` and `GATEWAY_URL` already point to the official Fluxer services.
- Most operators should leave `API_BASE` and `GATEWAY_URL` unchanged unless they know they need different Fluxer endpoints.
- `GATEWAY_ONLY_MODE=1` skips the startup REST probe and gateway auto-discovery, but normal bot operation still depends on the Fluxer REST API.
- Spotify credentials are optional as a group. If you set one of `SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET`, or `SPOTIFY_REFRESH_TOKEN`, you must set all three.
- `DEEZER_ARL` is optional, but it enables Deezer-first text resolution and the best direct Deezer playback path.
- `TIDAL_TOKEN` is optional. If it is unset, the bot will best-effort bootstrap a public client token from Tidal's web app for metadata lookups.
- `APPLE_MUSIC_MEDIA_API_TOKEN` is optional. If it is unset, the bot will best-effort bootstrap a public Apple Music web token for Catalog metadata; playback still mirrors to Deezer or YouTube.
- Bandcamp, Audiomack, Mixcloud, and JioSaavn URL imports do not need separate API keys in the current codebase. They resolve metadata and then mirror to Deezer or YouTube.
- `NODELINK_ENABLED=1` switches source resolution and playback to NodeLink while keeping Fluxer/LiveKit voice output in the bot.

## Core Runtime

| Variable | Default | Notes |
| --- | --- | --- |
| `PREFIX` | `!` | Default command prefix for new guilds. |
| `DEFAULT_LANGUAGE` | `en` | Reply language for guilds and users that never picked one: `en`, `de`, `pt-BR`, `es` or `tr`. |
| `WELCOME_MESSAGE_ENABLED` | `1` | Post a short start guide when the bot joins a new community: system channel first, then the first text channel it may write in. |
| `DASHBOARD_PUBLIC_URL` | empty | Public dashboard address. When set, the welcome message links to it. |
| `LOG_LEVEL` | `info` | Logger verbosity. |
| `API_BASE` | `https://fluxer.com/api/v1` | REST API base URL. |
| `GATEWAY_URL` | `wss://gateway.fluxer.com` | Gateway websocket URL. |
| `FLUXER_CDN_BASE` | from instance discovery | Media host for avatars and guild icons on the dashboard. When unset, the bot and the dashboard read `endpoints.media` from `/.well-known/fluxer` next to the API base once and fall back to `https://fluxerusercontent.com` if that fails. Set it to override the discovered host. Read at runtime, so it works with the prebuilt images. `NEXT_PUBLIC_FLUXER_CDN_BASE` is still honoured as a build-time fallback. |
| `SHARD_COUNT` | `1` | Number of bot processes sharing the guilds. Every process needs the same value. See [Sharding](#sharding). |
| `SHARD_ID` | `0` | Position of this process, counting from zero, and lower than `SHARD_COUNT`. |
| `GATEWAY_PRESENCE_ENABLED` | `0` | Send initial and rotating gateway presence updates. The custom status rotates every 10 minutes between guild count, `@<bot name> help` and the active session count. While two NodeLink probes in a row (one per minute) fail, the status is `idle`. At most 5 presence updates go out per 20 seconds. Keep disabled if Fluxer closes the socket after `READY` with close code `4013`. |
| `DNS_RESULT_ORDER` | `ipv4first` | `ipv4first` or `verbatim`. |
| `AUTO_GATEWAY_URL` | `1` | Resolve gateway URL from REST `/gateway` or `/gateway/bot` when possible. |
| `GATEWAY_ONLY_MODE` | `0` | Skip startup REST connectivity check and use configured gateway directly. |
| `ENABLE_EMBEDS` | `1` | Use embeds for replies where supported. |
| `ALLOW_DEFAULT_PREFIX_FALLBACK` | `0` | Allow fallback to global default prefix if guild prefix is unknown. |

## Direct-Read / Helper Environment Variables

| Variable | Default | Notes |
| --- | --- | --- |
| `BOT_OWNER_USER_ID` | empty | Directly read by the owner-only `diag` and hidden `eval` commands. Leave empty to disable those commands for everyone. |
| `DEEZER_TRACK_FORMATS` | `MP3_128,MP3_64` | Read directly by `MusicPlayer` as an optional Deezer format preference override rather than through `loadConfig()`. |

## Startup and API Health

| Variable | Default | Notes |
| --- | --- | --- |
| `STRICT_STARTUP_CHECK` | `0` | Exit on failed startup REST check instead of warning and continuing. |
| `API_CHECK_RETRIES` | `5` | Startup REST retry attempts. |
| `API_CHECK_DELAY_MS` | `1000` | Base delay between startup REST checks. Later attempts wait longer. |

## REST Client

| Variable | Default | Notes |
| --- | --- | --- |
| `REST_TIMEOUT_MS` | `10000` | Per-request timeout. |
| `REST_MAX_RETRIES` | `4` | Retry attempts for retryable REST failures. |
| `REST_RETRY_BASE_DELAY_MS` | `300` | Base backoff used for REST retries. |

## MongoDB

| Variable | Default | Notes |
| --- | --- | --- |
| `MONGODB_DB` | `fluxer_music_bot` | Database name. |
| `MONGODB_MAX_POOL_SIZE` | `20` | Max Mongo connection pool size. |
| `MONGODB_MIN_POOL_SIZE` | `5` | Min Mongo connection pool size. |
| `MONGODB_CONNECT_TIMEOUT_MS` | `10000` | Mongo connect timeout. |
| `MONGODB_SERVER_SELECTION_TIMEOUT_MS` | `10000` | Mongo server selection timeout. |
| `MONGODB_PING_INTERVAL_MS` | `15000` | Background DB health ping interval. |
| `GUILD_CONFIG_CACHE_TTL_MS` | `60000` | Guild config cache TTL. |
| `GUILD_CONFIG_CACHE_MAX_SIZE` | `5000` | Max cached guild config entries. |

## Playback and Queue

| Variable | Default | Notes |
| --- | --- | --- |
| `SESSION_IDLE_MS` | `300000` | Idle timeout before disconnect when the active voice-channel session does not have 24/7 enabled. |
| `MAX_CONCURRENT_VOICE_CHANNELS_PER_GUILD` | `5` | Max simultaneously active voice-channel sessions per guild. New sessions above this limit are rejected. |
| `SESSION_SNAPSHOT_MIN_WRITE_INTERVAL_MS` | `10000` | Minimum time between persisted session-snapshot writes for the same voice-channel session. Used for 24/7 resume and restart recovery. |
| `SESSION_SNAPSHOT_FLUSH_INTERVAL_MS` | `30000` | Background flush interval for dirty persistent session snapshots. |
| `SESSION_SNAPSHOT_MAX_PENDING_TRACKS` | `25` | Max queued tracks copied into each persisted session snapshot. Lower this on memory-constrained hosts to reduce periodic clone/write overhead. |
| `MAX_QUEUE_SIZE` | `100` | Max pending queue size per voice-channel session. |
| `MAX_TRACK_LENGTH_HOURS` | `6` | Longest track accepted into the queue. Live streams are exempt. `0` disables the check. |
| `MAX_PLAYLIST_TRACKS` | `25` | Max tracks pulled from a single external playlist/import resolution. |
| `MAX_SAVED_PLAYLISTS_PER_GUILD` | `100` | Max persisted guild playlists. |
| `MAX_SAVED_TRACKS_PER_PLAYLIST` | `500` | Max tracks per saved playlist or queue template. |
| `MAX_FAVORITES_PER_USER` | `500` | Max favorites per user. |
| `PERSISTENT_HISTORY_SIZE` | `200` | Max stored guild history entries. |
| `PLAY_COMMAND_COOLDOWN_MS` | `2000` | Per-user cooldown for `play`, `playnext`, and `search`. |
| `SEARCH_RESULT_LIMIT` | `5` | Interactive search result count, must be `<= 10`. |
| `SEARCH_PICK_TIMEOUT_MS` | `45000` | Time window for search result picking. |
| `NOW_PLAYING_CARD_ENABLED` | `1` | Post now playing as an image card with cover art. Set `0` for the plain embed. Guilds can override it with `npcard`. Titles the bundled Inter font cannot draw (for example CJK) fall back to the embed. |
| `ALLOW_PRIVATE_MEDIA_URLS` | `0` | Allow `play`, `radio`, and webhook URLs that resolve to private, loopback, or link-local addresses. Leave off on public instances, otherwise users can make the bot and NodeLink request services inside your network. |
| `PLAYBACK_DIAGNOSTICS_ENABLED` | `0` | Emit periodic playback diagnostics logs while audio is active. |
| `PLAYBACK_DIAGNOSTICS_INTERVAL_MS` | `1000` | Diagnostics interval. |
| `AUDD_API_TOKEN` | empty | Optional Audd token for radio now-playing recognition fallback. |
| `DEFAULT_VOLUME_PERCENT` | `100` | Initial playback volume. |
| `MIN_VOLUME_PERCENT` | `0` | Lower volume bound. |
| `MAX_VOLUME_PERCENT` | `200` | Upper volume bound. |
| `VOICE_MAX_BITRATE` | `192000` | Max outbound voice track bitrate in bps. Lower this on multi-stream hosts to cut CPU and network pressure. |
| `VOICE_CONNECT_TIMEOUT_MS` | `8000` | How long to wait for the voice server per attempt before giving up. Three attempts are made. A join Fluxer refuses fails at once and is not retried. |
| `VOICE_E2EE_ENABLED` | `false` | Identifies with `e2ee_capable` and encrypts call media with the room key from the voice grant (`e2ee_key`, AES-GCM, PBKDF2 shared key) in guilds with the `VOICE_E2EE` feature. Off by default until it is verified against the Fluxer clients. |
| `FLUXER_VOICE_ENABLED` | `false` | Sends `fluxer_voice: true` with voice joins, so calls on the Fluxer voice server work too. Needs the native module from `native/fluxer-voice`, which the Docker image contains. Everything else stays on LiveKit. |
| `FLUXER_VOICE_GUILD_IDS` | empty | Comma separated guild IDs where `FLUXER_VOICE_ENABLED` applies. Empty means every community. |
| `VOICE_STEREO_ENABLED` | `true` | Publishes the music track in stereo. The LiveKit SDK can not request it, so its signalling runs through a loopback server in the bot that adds the flag. Media is not affected. With `false` LiveKit mixes everything down to mono. |
| `VOICE_REALTIME_ENABLED` | `true` | Gives the audio threads of LiveKit and Fluxer Voice real-time priority, so a busy CPU does not delay them. Needs Linux, the native module and the `SYS_NICE` capability. Without the capability audio works as before and the log says so once. |
| `MEMORY_TELEMETRY_INTERVAL_MS` | `15000` | Sampling interval for runtime memory telemetry collection. |
| `MEMORY_TELEMETRY_LOG_INTERVAL_MS` | `300000` | Log interval for aggregated runtime memory telemetry. Set `0` to disable periodic memory log emission. |
| `MEMORY_RSS_EXIT_MB` | `0` | Optional RSS watchdog threshold in MB. When greater than `0`, the process exits with code `1` after repeated over-threshold samples so a supervisor can restart it. |
| `AUDIO_THREAD_IDLE_RESTART` | `150` | Leaked native audio capture threads (capture threads minus connected voice connections) at which the process restarts gracefully while nothing is playing. Set `0` to disable. Linux only. |
| `AUDIO_THREAD_RESTART` | `400` | Leaked native audio capture threads at which the process restarts gracefully even during playback. Sessions are persisted and restored after the restart. Set `0` to disable. |
| `HEAP_SNAPSHOT_SIGNAL_ENABLED` | `1` | Allow runtime heap snapshot signal handling. |
| `HEAP_SNAPSHOT_DIR` | `.heap-snapshots` | Directory used for heap snapshot output. |

## Guild Defaults

| Variable | Default | Notes |
| --- | --- | --- |
| `DEFAULT_DEDUPE_ENABLED` | `0` | Default dedupe state for new guilds. |
| `DEFAULT_247_ENABLED` | `0` | Fallback default 24/7 state when a voice channel has no explicit `voiceProfiles[channelId].stayInVoiceEnabled` override. |
| `VOTE_SKIP_RATIO` | `0.5` | Default required fraction of listeners for vote-skip. |
| `VOTE_SKIP_MIN_VOTES` | `2` | Default minimum number of vote-skip votes. |

## Import and Source Flags

| Variable | Default | Notes |
| --- | --- | --- |
| `ENABLE_YT_SEARCH` | `1` | Enable text search resolution through YouTube fallback paths. |
| `ENABLE_YT_PLAYBACK` | `1` | Enable YouTube playback paths. |
| `ENABLE_SPOTIFY_IMPORT` | `1` | Enable Spotify URL metadata resolution and mirroring. |
| `ENABLE_DEEZER_IMPORT` | `1` | Enable Deezer URL ingestion. |
| `ENABLE_TIDAL_IMPORT` | `1` | Enable Tidal URL metadata resolution and Deezer-first/YouTube fallback mirroring. |
| `ENABLE_YOUTUBE_PREFETCHED_PLAYBACK` | `0` | Opportunistically prefetch direct YouTube stream URLs for faster startup. Usually lowers startup latency, but can be less robust than the default path. |

## NodeLink Backend

When NodeLink is enabled, the bot can use NodeLink's Lavalink-compatible `loadtracks` API for search and URL resolution, then consumes NodeLink's `/v4/loadstream` PCM endpoint and forwards the audio through the existing Fluxer voice connection. This does not use NodeLink's Discord voice player, so it remains compatible with Fluxer.

The NodeLink server must run with `NODELINK_API_ENABLELOADSTREAMENDPOINT=true`; otherwise resolution may work but playback cannot start. The compose file and the Helm chart set it.

| Variable | Default | Notes |
| --- | --- | --- |
| `NODELINK_ENABLED` | `0` | Enable NodeLink backend integration. Exact resolution routing depends on `NODELINK_ROUTING_MODE`. The compose file and the Helm chart set it to `1`. |
| `NODELINK_IMAGE` | `ghcr.io/invaliduser231/nodelink:dev` | Compose only. NodeLink image for the bundled container. The upstream `performanc/nodelink` image plays Deezer distorted and replaces offline YouTube live streams with unrelated tracks, so keep the fork. |
| `NODELINK_BASE_URL` | empty | HTTP base URL of NodeLink, for example `http://nodelink:3000` in Docker Compose. Required when `NODELINK_ENABLED=1`. Compose only exposes NodeLink on the internal network. If you run the bot outside Compose and publish NodeLink to the host, map it to a port other than 3000, which the dashboard occupies. |
| `NODELINK_PASSWORD` | empty | Authorization password sent to NodeLink. Must match `NODELINK_SERVER_PASSWORD` on the NodeLink service. |
| `NODELINK_MIRROR_SEARCH_ORDER` | `dzsearch,ytmsearch,ytsearch` | Search identifiers tried in order when a track resolves but its source cannot be streamed, for example Spotify. The first identifier that returns a playable match wins, and the source that just failed is skipped. Put the sources with the best audio first. |
| `NODELINK_DEFAULT_SEARCH` | `search` | Prefix for plain text queries sent to NodeLink, for example `search` or another NodeLink-supported search identifier. |
| `NODELINK_ROUTING_MODE` | `smart` | The compose file and the Helm chart use `all`. NodeLink routing policy: `smart` uses NodeLink for text search + YouTube URLs, `all` resolves and plays everything through NodeLink, YouTube included: a failed NodeLink stream is retried once through NodeLink and then mirrored to another source through NodeLink, so yt-dlp and play-dl never run for playback, and only radio stations and direct audio URLs keep the local ffmpeg path, `youtube-only` limits NodeLink to direct YouTube URLs. Tidal, Apple Music, and Spotify links are resolved by the bot itself, because NodeLink silently swaps in a mirror for them while keeping the original track metadata. Playback of those mirrors still goes through NodeLink. Spotify albums, playlists, and artists only take this path when `SPOTIFY_CLIENT_ID` and `SPOTIFY_CLIENT_SECRET` are set. |
| `NODELINK_REQUEST_TIMEOUT_MS` | `8000` | Timeout for a NodeLink search, such as one step of the mirror chain. The chain tries sources in sequence, so this multiplies with the number of sources; the chain itself is capped at 20 seconds in total. |
| `NODELINK_LINK_TIMEOUT_MS` | `30000` | Timeout for a link a listener pasted. A playlist or album legitimately takes longer than a search, and it is one deliberate request rather than a step in a chain, so it is not held to the search budget. Never falls below `NODELINK_REQUEST_TIMEOUT_MS`. |
| `NODELINK_STREAM_START_TIMEOUT_MS` | `10000` | Timeout for the initial NodeLink `loadStream` response. |
| `NODELINK_SOURCES_YOUTUBE_PROXIES` | empty | Optional NodeLink sidecar YouTube proxy pool. Set in Docker/NodeLink env as JSON array or comma-separated URLs. |

Operational note: when NodeLink is enabled, `/healthz` and `/readyz` now include a `nodelink` object with reachability and version details. This is diagnostic only; gateway health still decides the top-level `ok` status by default.

## Provider Credentials

| Variable | Default | Notes |
| --- | --- | --- |
| `SPOTIFY_CLIENT_ID` | empty | Optional. Must be set together with secret and refresh token. |
| `SPOTIFY_CLIENT_SECRET` | empty | Optional. Must be set together with client id and refresh token. |
| `SPOTIFY_REFRESH_TOKEN` | empty | Optional. Must be set together with client id and secret. |
| `SPOTIFY_MARKET` | `US` | Two-letter market code. |
| `TIDAL_TOKEN` | empty | Optional Tidal client token. If empty, the bot tries to bootstrap one from Tidal web assets. |
| `TIDAL_COUNTRY_CODE` | `US` | Two-letter Tidal market code used for metadata requests. |
| `APPLE_MUSIC_MEDIA_API_TOKEN` | empty | Optional Apple Music Catalog token. If empty and auto-token is enabled, the bot tries to bootstrap a public web token from Apple Music. |
| `APPLE_MUSIC_AUTO_TOKEN` | `1` | Auto-resolve a public Apple Music Catalog token from Apple Music web assets when no fixed token is configured. |
| `APPLE_MUSIC_MARKET` | `US` | Two-letter Apple Music market used when a URL does not include a country segment. |
| `SOUNDCLOUD_CLIENT_ID` | empty | Optional fixed SoundCloud client id. |
| `SOUNDCLOUD_AUTO_CLIENT_ID` | `1` | Auto-resolve a SoundCloud client id via `play-dl` on startup. |
| `DEEZER_ARL` | empty | Optional Deezer ARL cookie for direct Deezer playback and search preference. |
| `DEEZER_TRACK_FORMATS` | `MP3_128,MP3_64` | Optional comma-separated Deezer format preference order. Allowed values are `FLAC`, `MP3_320`, `MP3_256`, `MP3_128`, `MP3_64`, `AAC_64`. Invalid entries are ignored. This override is read directly by `MusicPlayer`. |
| `STRICT_MEDIA_AUTH` | `0` | Treat provider auth/bootstrap failures as fatal. |

## Last.fm

Scrobbling is off until `LASTFM_ENABLED=1` and all three credentials are present. Get an API key and secret at <https://www.last.fm/api/account/create>. Generate the encryption key once with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` and keep it stable, because rotating it makes every stored session key unreadable and forces users to link again.

| Variable | Default | Notes |
| --- | --- | --- |
| `LASTFM_ENABLED` | `0` | Master switch. When off, the Last.fm commands report that the feature is not configured and nothing else changes. |
| `LASTFM_API_KEY` | empty | Required when enabled. |
| `LASTFM_API_SECRET` | empty | Required when enabled. Used to sign write calls. |
| `LASTFM_ENCRYPTION_KEY` | empty | Required when enabled. 32 bytes as hex, base64 or raw. Encrypts stored session keys with AES-256-GCM. |
| `LASTFM_REQUEST_TIMEOUT_MS` | `10000` | Per-request timeout against the Last.fm API. |
| `LASTFM_SCROBBLE_MIN_SECONDS` | `30` | Tracks shorter than this are never scrobbled, matching the Last.fm rules. |
| `LASTFM_AUTOPLAY_DEFAULT_ENABLED` | `0` | Default for voice channels without an explicit `autoplay` setting. |

Two collections are created on demand: `user_lastfm_accounts` holds the linked accounts and their encrypted session keys, `lastfm_scrobble_retries` buffers failed submissions and expires them after 14 days.

## Libre.fm and ListenBrainz

Both are optional scrobble targets next to Last.fm and work without it. They need `LASTFM_ENCRYPTION_KEY`, which encrypts their stored session keys and tokens as well. Libre.fm speaks the Last.fm protocol and does not check API keys, so the defaults work as they are. ListenBrainz needs no app registration, every user brings their own token.

| Variable | Default | Notes |
| --- | --- | --- |
| `LIBREFM_ENABLED` | `0` | Enables the `librefm` command, the dashboard section and scrobbling to Libre.fm. |
| `LIBREFM_API_KEY` | built in | Any 32 character string. |
| `LIBREFM_API_SECRET` | built in | Used to sign requests, Libre.fm accepts any value. |
| `LISTENBRAINZ_ENABLED` | `0` | Enables the `listenbrainz` command, the dashboard section and listen submissions. |

`LASTFM_REQUEST_TIMEOUT_MS` and `LASTFM_SCROBBLE_MIN_SECONDS` apply to all three services. Accounts live in `user_librefm_accounts` and `user_listenbrainz_accounts`, failed submissions in `librefm_scrobble_retries` and `listenbrainz_scrobble_retries`.

## Spotify Token Helper

These are used only by `pnpm spotify:token`.

| Variable | Default | Notes |
| --- | --- | --- |
| `SPOTIFY_REDIRECT_URI` | `http://127.0.0.1:9876/spotify/callback` | Local OAuth callback for helper script. |
| `SPOTIFY_SCOPE` | `user-read-email` | OAuth scope requested by helper script. |
| `SPOTIFY_ALLOW_MISSING_STATE` | `1` | Allows local callback flow without state when needed. |

## Binaries and yt-dlp

| Variable | Default | Notes |
| --- | --- | --- |
| `FFMPEG_BIN` | auto | Override ffmpeg binary path. |
| `YTDLP_BIN` | auto | Override yt-dlp binary path. |
| `YTDLP_COOKIES_FILE` | empty | Cookies file for YouTube videos that require account access. Avoid this for normal public playback because account cookies can be rate-limited or blocked. |
| `YTDLP_COOKIES_FROM_BROWSER` | empty | Import cookies from a local browser profile. |
| `YTDLP_YOUTUBE_CLIENT` | empty | Optional YouTube extractor profile(s). Comma-separated values are tried as a strategy list before fallback. |
| `YTDLP_EXTRA_ARGS` | empty | Comma-separated extra yt-dlp args. |
| `YTDLP_PROXY_URL` | empty | Optional yt-dlp proxy used only as a retry fallback for YouTube block errors. Keep credentials out of tracked files. |
| `BGUTIL_POT_PROVIDER_IMAGE` | `brainicism/bgutil-ytdlp-pot-provider:2.0.2-node` | Docker image used by the Compose PO-token provider sidecar. |
| `YOUTUBE_PLAYLIST_RESOLVER` | `ytdlp` | Playlist resolver order. Single-track YouTube metadata and startup also prefer hardened `yt-dlp`, with `play-dl` fallback when needed. |

Notes:

- [`deploy/.env.example`](../deploy/.env.example) intentionally keeps some example values conservative for self-hosting. The table above reflects the actual fallback defaults from [`src/config.ts`](../src/config.ts).
- The template also includes helper-only variables such as `BOT_OWNER_USER_ID` that are intentionally not parsed through `loadConfig()`.
- The bundled Docker setup installs the `bgutil-ytdlp-pot-provider` yt-dlp plugin and runs the matching HTTP provider sidecar. Keep `YTDLP_YOUTUBE_CLIENT=mweb` and the default `YTDLP_EXTRA_ARGS` when YouTube requires PO tokens on your host.
- With the bundled NodeLink container, Docker Compose uses `ghcr.io/invaliduser231/nodelink:dev` and enables `NODELINK_API_ENABLELOADSTREAMENDPOINT=true` so the bot can receive raw PCM from NodeLink and still send voice through Fluxer.
- `YTDLP_PROXY_URL` is not appended to every yt-dlp call. The player first tries direct YouTube access and retries with the proxy only for block-like failures such as `UNPLAYABLE`, bot checks, or HTTP 403.
- `proxyEnabled` in the bot's YouTube prefetch logs refers to yt-dlp proxy fallback usage only, not NodeLink source-side proxying.

## Command Rate Limits

| Variable | Default | Notes |
| --- | --- | --- |
| `COMMAND_RATE_LIMIT_ENABLED` | `1` | Enable command rate limiting. |
| `COMMAND_USER_WINDOW_MS` | `10000` | Per-user rate-limit window. |
| `COMMAND_USER_MAX` | `8` | Max commands per user/window. |
| `COMMAND_GUILD_WINDOW_MS` | `10000` | Per-guild rate-limit window. |
| `COMMAND_GUILD_MAX` | `40` | Max commands per guild/window. |
| `COMMAND_RATE_LIMIT_BYPASS` | `help,ping` | Comma-separated command names that bypass limits. |

## Monitoring and Error Reporting

| Variable | Default | Notes |
| --- | --- | --- |
| `MONITORING_ENABLED` | `1` | Start monitoring HTTP server. |
| `MONITORING_HOST` | `0.0.0.0` | Monitoring bind host. Restrict this in untrusted environments. |
| `MONITORING_PORT` | `9091` | Monitoring bind port. |
| `APP_LOG_MAX_SIZE` | `50m` | Docker Compose json-file log rotation size for the app container. Used by `deploy/docker-compose.yml`, not parsed by `loadConfig()`. |
| `APP_LOG_MAX_FILE` | `5` | Docker Compose retained app log files. Used by `deploy/docker-compose.yml`, not parsed by `loadConfig()`. |
| `MONGO_LOG_MAX_SIZE` | `25m` | Docker Compose json-file log rotation size for the bundled MongoDB container. |
| `MONGO_LOG_MAX_FILE` | `3` | Docker Compose retained MongoDB log files. |
| `UNHEALTHY_EXIT_ENABLED` | `1` | Exit the process when runtime readiness stays unhealthy long enough, so Docker restart policies can recover it. |
| `UNHEALTHY_EXIT_AFTER_MS` | `180000` | How long `/readyz` may stay unhealthy before the process exits with code `1`. |
| `GATEWAY_OUTAGE_EXIT_AFTER_MS` | `1800000` | Replaces `UNHEALTHY_EXIT_AFTER_MS` while the gateway is still scheduling reconnects. A restart does not help when Fluxer itself is unreachable and only drops sessions, so the process waits longer before exiting. Voice sessions wait for the gateway up to 30 minutes and rejoin once it is ready. |
| `UNHEALTHY_CHECK_INTERVAL_MS` | `5000` | How often the runtime checks whether unhealthy state should trigger a forced exit. |
| `SENTRY_DSN` | empty | Optional Sentry DSN. |
| `SENTRY_ENVIRONMENT` | `production` | Sentry environment label. |
| `STATUS_CHANNEL_ID` | empty | Fluxer text channel for a public status card. The primary shard edits one message every minute with communities, playing sessions, listeners, shards, gateway ping, server load and the state of gateway, audio node and database, and posts an outage and a resolved message when a component fails two checks in a row. In an announcement channel those two messages are also published to following channels, the card is not. The `support` command points to the channel so other communities can follow it. |
| `ERROR_CHANNEL_ID` | empty | Fluxer text channel that receives runtime errors, failed commands, and crashes. Messages are redacted (configured secrets, credentials in URLs, `authorization` values), identical errors are posted once per 5 minutes, and at most 10 posts go out per 5 minutes. Works alongside Sentry. |

## FluxerList

Both features need an API key issued to the bot owner on fluxerlist.com. One key
may send 3,000 requests per month across all endpoints, so the intervals have a
floor of five minutes and the defaults stay well inside that budget.

| Variable | Default | Notes |
| --- | --- | --- |
| `FLUXERLIST_STATS_ENABLED` | `0` | Post the guild count to the bot listing. Sent once at startup and then on the interval, from shard 0 only. |
| `FLUXERLIST_API_KEY` | empty | FluxerList API key. |
| `FLUXERLIST_BOT_ID` | bot user id | Fluxer bot id, FluxerList UUID or listing slug. |
| `FLUXERLIST_API_BASE` | `https://fluxerlist.com` | API origin. |
| `FLUXERLIST_STATS_INTERVAL_MS` | `1800000` | Stats push interval, at least `300000`. |
| `VOTE_REWARDS_ENABLED` | `0` | Raise per user limits for people who voted. Votes are kept permanently in the `fluxerlist_voters` collection. |
| `VOTE_REFRESH_INTERVAL_MS` | `3600000` | How often shard 0 reads the voter list, at least `300000`. It stops at the first page with a known voter. Other shards read new voters from MongoDB every five minutes. The `vote` command checks a single user right away, at most once per user every ten minutes. |
| `VOTE_URL` | empty | Link shown by the `vote` command. |
| `INVITE_URL` | empty | Link shown by the `invite` command, for example the bot's FluxerList page so invites count there. Without it the command says that no link is set up. |
| `PLAY_LOG_RETENTION_DAYS` | `400` | How long the play log behind `charts` and `wrapped` keeps a track end, through a TTL index on `play_events`. One entry is roughly 300 bytes. |
| `BOT_EVENTS_RETENTION_DAYS` | `400` | How long `bot_events` keeps process starts, shutdowns and outage events for `diag stability`, through a TTL index. |
| `ANALYTICS_ENABLED` | `1` | Record commands, session ends, playback errors, guild joins and leaves and system samples for the admin panel. |
| `ANALYTICS_RETENTION_DAYS` | `400` | TTL for `analytics_events` and `system_hourly`. `guild_registry`, `guild_events` and `analytics_daily` are kept. |
| `ANALYTICS_SAMPLE_RETENTION_DAYS` | `14` | TTL for the per minute `system_samples`. |
| `ANALYTICS_HASH_SECRET` | empty | Key for the HMAC that replaces user IDs in analytics. Without it commands keep no user hash. Changing it starts the user counts over. |
| `VOTE_REMINDER_AFTER_TRACKS` | `5` | After this many tracks a user requested and that played to the end, the bot posts a one time vote reminder for that user. Needs `VOTE_URL`. Voters and minimal mode are skipped. `0` turns it off. |

## Fluxer Bot List

Shard 0 posts the guild count to fbl.gg once at startup and then on the interval,
and uploads the command list at startup so it shows in the listing's Commands tab
and in the fbl.gg command search. The token is generated in the API tab of the
bot's edit page. Bot endpoints allow 60 requests per minute.

| Variable | Default | Notes |
| --- | --- | --- |
| `FBL_ENABLED` | `0` | Turn on the stats push and the command upload. Needs `FBL_API_TOKEN`. |
| `FBL_API_TOKEN` | empty | fbl.gg API token, sent as the raw `Authorization` header. |
| `FBL_BOT_ID` | bot user id | Fluxer bot id or fbl.gg listing UUID. |
| `FBL_API_BASE` | `https://fbl.gg` | API origin. |
| `FBL_STATS_INTERVAL_MS` | `1800000` | Stats push interval, at least `300000`. |

## Dashboard API

Local web UI for session-scoped playback control. Disabled by default.

| Variable | Default | Notes |
| --- | --- | --- |
| `DASHBOARD_API_ENABLED` | `0` | Start the dashboard HTTP and WebSocket server. |
| `DASHBOARD_API_HOST` | `127.0.0.1` | Bind host. Keep on localhost unless you explicitly expose it. |
| `DASHBOARD_API_PORT` | `9092` | Bind port. |
| `DASHBOARD_API_SECRET` | empty | Shared secret between the bot and the dashboard server. Minimum 24 characters when enabled. It stays server side: the browser authenticates with a short lived ticket the dashboard mints from it. |
| `ADMIN_USER_IDS` | `BOT_OWNER_USER_ID` | Comma separated Fluxer user IDs allowed into `/admin`. Read by the bot and the dashboard. Empty turns the admin API off. |
| `DASHBOARD_API_REQUIRE_TICKET` | `1` | Accept only signed tickets on the WebSocket and take the user id from the ticket instead of the client. Turning this off lets any holder of the secret act as any user, so keep it on outside local debugging. |
| `DASHBOARD_API_ALLOWED_ORIGINS` | `http://localhost:3000` | Comma-separated browser origins for CORS. Behind a reverse proxy this is the public origin, for example `https://vinto.example.com`. |
| `DASHBOARD_API_ADVERTISE_URL` | `http://127.0.0.1:<DASHBOARD_API_PORT>` | Address under which the dashboard reaches this process. Each process announces it in the shard directory, which is how the dashboard finds every shard. The bundled compose file sets it per container. |
| `FLUXER_OAUTH_CLIENT_ID` | empty | Dashboard container only. Client ID of the bot's Fluxer application, also used for the invite links. |
| `FLUXER_OAUTH_CLIENT_SECRET` | empty | Dashboard container only. Client secret of the same application. |
| `FLUXER_OAUTH_REDIRECT_URI` | empty | Dashboard container only. Must match the redirect URL in the developer portal exactly. The bundled compose file sets `http://127.0.0.1:3000/api/auth/callback`. |
| `FLUXER_OAUTH_SCOPE` | `identify guilds` | Dashboard container only. Scopes requested at login. |
| `AUTH_COOKIE_SECRET` | empty | Dashboard container only. Key for the login cookies, at least 32 characters. |
| `FLUXER_API_BASE` | `https://fluxer.com/api/v1` | Dashboard container only. API of the Fluxer instance, the counterpart to `API_BASE` of the bot. |
| `FLUXER_OAUTH_AUTHORIZE_URL` | from the instance | Dashboard container only. Login and invite page. By default the web app address that the instance reports under `/.well-known/fluxer`, plus `/oauth2/authorize`. |
| `FLUXER_OAUTH_TOKEN_URL` | from `FLUXER_API_BASE` | Dashboard container only. By default `FLUXER_API_BASE` without `/v1`, plus `/oauth2/token`. |
| `DASHBOARD_WS_URL` | empty | Dashboard container only. Address the browser uses for the live connection. Empty means `wss://<dashboard host>/ws`, which the dashboard forwards to the shard that owns the guild. Set it only to point the browser straight at a single bot process. Read at runtime, so unlike `NEXT_PUBLIC_*` it works with the prebuilt image. |
| `NEXT_PUBLIC_VISUALIZER_LEAD_MS` | `600` | Dashboard-side delay before a spectrum frame is drawn. The analyzer taps the audio upstream of the voice buffer, so frames arrive before listeners hear them. Measured on this stack as a median lead of 613 ms, ranging from 362 to 856 ms as the buffer drains and refills. The `fluxer_bot_voice_queued_duration_ms` metric reports the current lead so it can be retuned per deployment. |
| `DASHBOARD_API_PROGRESS_INTERVAL_MS` | `2000` | Now playing progress resync interval for WebSocket clients. The dashboard interpolates the position locally between resyncs, and every player action is broadcast immediately, so a low value only adds load. |

The dashboard container reads `DASHBOARD_API_URL` to reach the bot API from inside the network, plus `DASHBOARD_API_SECRET` and the `FLUXER_OAUTH_*` values. None of these are exposed to the browser. `DASHBOARD_API_URL` names one bot process; the dashboard learns the others from the shard directory. It listens on `PORT` (default `3000`) and `DASHBOARD_LISTEN_HOST` (default `0.0.0.0`). See `dashboard/README.md`.

### Reverse proxy

The dashboard serves the page and the live connection, so the reverse proxy
forwards the whole hostname to it:

Caddy:

```
vinto.example.com {
	reverse_proxy 192.168.1.18:3000
}
```

nginx:

```
location / {
	proxy_pass http://192.168.1.18:3000;
	proxy_http_version 1.1;
	proxy_set_header Upgrade $http_upgrade;
	proxy_set_header Connection "upgrade";
	proxy_read_timeout 3600s;
}
```

The live connection is a WebSocket on `/ws`. The dashboard accepts it and
forwards it to the bot process that owns the guild, so no bot port has to be
reachable from outside.

- The WebSocket upgrade only exists in HTTP/1.1. Testing with `curl` over HTTP/2
  returns `404` even on a correct setup; add `--http1.1` to see the real
  `101 Switching Protocols`.
- Older setups that send `/ws` straight to the bot on port 9092 keep working
  with a single process. With several shards that route has to go, because only
  the dashboard knows which shard owns a guild.

## Sharding

Above 2,500 guilds per process Fluxer refuses the connection with close code
`4011`, so a larger bot runs several processes. Each one gets the same
`SHARD_COUNT` and its own `SHARD_ID`. A guild belongs to shard
`(guild_id >> 22) % SHARD_COUNT`, the formula Fluxer uses as well.

- Every shard drops gateway events for guilds it does not own. Fluxer filters
  the guild list at identify, but connects every session to a guild the bot
  joins later, and shard 0 receives those events without a filter. Without the
  check in the bot, two processes would answer the same command and join the
  same voice channel. The log notes each such guild once with
  `Ignoring events for a guild owned by another shard`.
- Events without a guild, such as direct messages, are handled by shard 0.
- The weekly recap sweep handles only the shard's own guilds. The Last.fm retry
  queue, the FluxerList stats push and the FluxerList voter list run on shard 0
  only.
- Every process writes a heartbeat with its guild and member counts to the
  `bot_shards` collection, whether or not the dashboard API is enabled. The
  `stats` command adds up the counts of all shards and only falls back to the
  REST guild list while a shard has not reported yet.
- Every shard serves the dashboard API for its own guilds and answers `421` for
  any other. Each process records its `DASHBOARD_API_ADVERTISE_URL` in its
  heartbeat. The dashboard reads that directory
  through `DASHBOARD_API_URL` and routes every request and live connection to
  the owning shard. A shard that stops sending heartbeats drops out after 30
  seconds, and its guilds answer `503` until it is back.
- Two processes with the same `SHARD_ID` are reported with
  `Another process is running with the same shard id`.

The bundled compose file runs shard 0 as `app` and shard 1 as `app-shard-1`
under the `sharded` profile. For two shards set `SHARD_COUNT=2` in `.env`, add
`sharded` to `COMPOSE_PROFILES` and run `docker compose up -d`. The dashboard
needs no change.

## Practical Presets

### Simple Fluxer setup

Use the Docker Compose setup from [`deploy/README.md`](../deploy/README.md).

- required: `BOT_TOKEN`, `NODELINK_PASSWORD`, `BOT_OWNER_USER_ID`
- keep `COMPOSE_PROFILES=bundled-db` unless you have your own MongoDB
- leave all source credentials empty to start with

This plays YouTube, SoundCloud, Bandcamp, Audius, radio streams and direct audio links, and resolves Spotify, Apple Music and Tidal links to a playable match.

## Runtime Notes

### Voice on a self-hosted Fluxer instance

`API_BASE` and `GATEWAY_URL` are enough for commands and the gateway, but **not**
for voice. When the bot joins a channel, the instance answers with the address
of its media server, and the bot connects there directly. That address comes
from the instance, not from any setting in this project.

If it is an internal or otherwise unresolvable name, joining fails with:

```
engine: signal failure: transport connection error: IO error:
failed to lookup address information: Name or service not known
```

The gateway and REST checks still pass, because only the media connection is
affected. Since 0.11.2 the log names the host that failed. Check it from inside
the container, which is where it has to work:

```bash
docker compose exec app getent hosts <host from the log>
```

No output means the container cannot resolve it. Fix it on the instance so it
hands out an address that is reachable from outside its own network, or make the
name resolvable for the bot, for example via `extra_hosts` in the compose file.

- 24/7 is voice-channel-scoped. The `247` command writes to the active voice channel profile, not to a guild-wide switch.
- Active non-24/7 sessions still write restart-recovery snapshots so playback can come back after a bot restart.
- Empty non-24/7 sessions are not persisted across restarts.
- Direct YouTube startup can optionally use `ENABLE_YOUTUBE_PREFETCHED_PLAYBACK=1` to resolve a direct stream URL before the normal playback path begins.

### Spotify URL support

Use this if Spotify links should work.

- set `SPOTIFY_CLIENT_ID`
- set `SPOTIFY_CLIENT_SECRET`
- set `SPOTIFY_REFRESH_TOKEN`

Spotify URLs resolve metadata only. Playback is mirrored to Deezer or YouTube.

### Tidal URL support

Use this if Tidal links should work.

- leave `TIDAL_TOKEN` empty for best-effort automatic bootstrap, or set it explicitly
- optionally set `TIDAL_COUNTRY_CODE`

Tidal URLs resolve metadata only. Playback is mirrored to Deezer first, then YouTube.

### Additional mirror-only URL sources

The current codebase also accepts these keyless metadata sources:

- Bandcamp track and album URLs
- Audiomack song URLs
- Mixcloud cloudcast and playlist-style URLs
- JioSaavn song and collection-style URLs

These sources do not stream directly. They resolve metadata and then mirror to Deezer first, with YouTube as fallback.

### Deezer-first resolution

Use this if you want better Deezer coverage.

- set `DEEZER_ARL`

That enables Deezer-first text search and direct Deezer media resolution when possible.
