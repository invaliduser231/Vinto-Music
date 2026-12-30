# Architecture

## Runtime Overview

The bot is split into a few clear runtime layers:

- `src/index.ts`: process entrypoint and top-level startup error handling
- `src/app/bootstrap.ts`: config loading, dependency wiring, monitoring, presence rotation, graceful shutdown
- `src/gateway.ts`: websocket lifecycle, heartbeat handling, reconnect, resume, presence updates, voice state dispatch
- `src/rest.ts`: authenticated REST client with retry, timeout, and rate-limit handling
- `src/bot/`: command router, command registry, guild sessions, permission checks, state stores, and domain services
- `src/player/`: queue model, resolver pipeline, ffmpeg/yt-dlp processing, playback control, and provider-specific source logic
- `src/voice/`: LiveKit-based PCM publishing
- `src/storage/`: MongoDB connectivity
- `src/monitoring/`: health, readiness, Prometheus metrics, and optional Sentry integration

## Fluxer Runtime Assumptions

The bot is built for Fluxer and targets the official Fluxer REST and Gateway endpoints by default.

Operationally that means:

- runtime API calls go through the Fluxer REST API
- websocket events come from the Fluxer Gateway
- voice publishing uses the LiveKit-based flow implemented in `src/voice/VoiceConnection.ts`

## Startup Flow

1. `loadConfig()` validates environment variables.
2. DNS result ordering is configured.
3. Media auth bootstrap runs for `play-dl` provider support.
4. Optional Sentry integration is initialized.
5. MongoDB connects and background health pings start.
6. Guild config store and music library store initialize indexes.
7. The bot resolves the Gateway URL, either from config or REST discovery.
8. REST connectivity is verified unless `GATEWAY_ONLY_MODE=1`.
9. Gateway, session manager, monitoring server, command router, and presence rotation are started.

## Command Flow

1. Gateway emits `MESSAGE_CREATE`.
2. `CommandRouter` parses the prefix and command name.
3. Guild command channels (`musicchannel`), rate limits, permissions, guild context, and command-specific preconditions are checked.
4. The command resolves or creates a voice-channel session through `SessionManager`.
5. `MusicPlayer` resolves tracks, mutates queue state, and starts or updates playback.
6. `VoiceConnection` publishes PCM frames into the platform voice session.
7. Persistent features write through Mongo-backed stores where needed.

## Permissions

`GuildStateCache` keeps what permission math needs from the gateway: each guild's owner, name and roles (name and bits), its non-category channels with type, name, bitrate and permission overwrites, and the bot's own member (roles, deaf flag, communication timeout). `GUILD_CREATE` replaces roles and channels, and the role, channel and `GUILD_MEMBER_UPDATE` events keep them current, including `GUILD_ROLE_UPDATE_BULK`. `PermissionService` resolves from this cache first and only asks REST for the pieces it misses, such as threads or another member's roles; only those REST based answers are cached for 30 seconds. The command author's roles come from `member.roles` in `MESSAGE_CREATE`, which the `MANAGE_GUILD` check and the stage access check use together with the cached everyone role. `VoiceStateStore` reads channel types and bitrates from the same cache instead of keeping its own copy, and the dashboard takes guild and channel names from it.

The resolver applies Fluxer's channel type mask to every result, owner and administrator included: a stage channel has no `SPEAK`, `USE_VAD`, `PRIORITY_SPEAKER` or `DEAFEN_MEMBERS`, and every channel other than a stage or category has no `REQUEST_TO_SPEAK` or `MODERATE_STAGE`. Voice pre-checks (`join`, `play`, `permissions`) therefore only ask for `VIEW_CHANNEL` and `CONNECT` on a stage; speaking there depends on the stage role, which `StageSpeakerService` handles.

A communication timeout keeps the bot's permissions but makes Fluxer answer sends, edits, reactions, typing and thread starts with 403 `COMMUNICATION_DISABLED` and voice joins with `VOICE_MEMBER_TIMED_OUT`. While the cached `communication_disabled_until` of the bot lies in the future, `skipChannelActionsWhileTimedOut` turns those REST calls into no-ops for channels of that guild, the router ignores commands there, and neither a 24/7 restore nor a dashboard join tries to connect. A skipped restore stays queued and runs once the timeout is over. The timeout is logged once per guild and end time.

## Player Composition

`MusicPlayer` is assembled from method objects in `src/player/musicPlayer/*Methods.ts`, which are copied onto its prototype with `Object.assign`. Each file exports an interface that describes its methods and the fields only it owns, and types its object as `<Name>Methods & ThisType<MusicPlayer>`. `MusicPlayer.ts` merges these interfaces into the class through `export interface MusicPlayer extends ... {}`.

The interface is the single contract for those methods. The compiler checks the implementation against it and rejects methods that are missing from it, so the class must not repeat them as `declare` members. `MusicPlayer` has no index signature, so every member has to come from the class body or one of the merged interfaces. The provider clients (`DeezerClient`, `SoundCloudClient`, `AudiusClient`, `ResolverClient`) hold a typed `MusicPlayer` reference and delegate without casts.

External payloads (provider APIs, `yt-dlp` and `ffprobe` JSON) are read as `unknown` and narrowed with the helpers in `src/utils/unknownData.ts`.

A track is only closed once its audio has actually been played, not when the source stream ends. The pump deliberately keeps up to `MAX_QUEUE_MS` buffered, so both moments are up to a second apart, and tearing the pump down at the source-stream end would cut off the tail. `MusicPlayer` therefore awaits `VoiceConnection.waitForPlaybackDrain()` before `_handleTrackClose`, bounded by a timeout and skipped for skips and seeks, where the buffer is meant to be discarded.

## Playback Resolution Strategy

Every user-supplied URL goes through `src/utils/safeHttp.ts` before the bot or NodeLink touches it. `assertPublicHttpUrl` rejects non-HTTP schemes, embedded credentials, and hosts that resolve to private, loopback, link-local, or CGNAT ranges. `safeFetch` repeats that check on every redirect hop and connects through an undici agent whose DNS lookup drops blocked addresses, so a DNS answer that changes between the check and the connect cannot reach the internal network. `ALLOW_PRIVATE_MEDIA_URLS=1` lifts the address check for private instances.

A text query that starts with a known alias (`sc:`, `dz:`, `yt:` and the others in `src/player/musicPlayer/searchPrefix.ts`) is sent to NodeLink with that source's search identifier. Plain queries never pass through as raw identifiers unless the prefix is a real NodeLink source such as `ytsearch` or `dzisrc`, so a title like `Artist: Song` is searched as text.

Resolution is intentionally layered:

1. Plain text query:
   - Deezer search first when `DEEZER_ARL` is configured and Deezer import is enabled
   - then YouTube fallback when enabled
2. Known provider URLs:
   - YouTube video or playlist
   - SoundCloud track or playlist
   - Spotify track, album, playlist, artist
   - Apple Music song, album, artist
   - Amazon Music song or album
   - Deezer track, album, playlist
   - Tidal track, album, playlist, mix, artist
   - Bandcamp track or album
   - Audiomack song URLs
   - Mixcloud cloudcast and playlist-style URLs
   - JioSaavn song and collection-style URLs
   - Audius links
   - direct radio stream URLs and lightweight playlist formats such as `m3u` and `pls`
3. Generic URL fallback:
   - provider-specific metadata lookup when possible
   - otherwise a best-effort fallback search path

Playback path notes:

- YouTube uses ffmpeg plus hardened `yt-dlp` resolution with multiple client strategies, then `play-dl` fallback when needed.
- Direct YouTube startup can optionally prefetch the next direct media URL before the normal playback call path when `ENABLE_YOUTUBE_PREFETCHED_PLAYBACK=1`.
- SoundCloud and Audius use direct API-backed playback paths.
- Deezer can use direct media URL resolution when `DEEZER_ARL` is available.
- Bandcamp streams directly through NodeLink.
- Spotify, Apple Music, Amazon Music, Tidal, Audiomack, Mixcloud, and JioSaavn act as metadata resolvers only. They are mirrored to Deezer first when possible, otherwise YouTube.
- Radio streams are treated as live sources and are not seekable.

## Session and Voice Lifecycle

`SessionManager` owns one playback session per voice channel. A single guild can therefore have multiple concurrent playback sessions. Each session contains:

- a `VoiceConnection`
- a `MusicPlayer`
- effective guild settings plus voice-channel profile overrides
- vote-skip state
- idle timeout state
- optional playback diagnostics state

Important behavior:

- idle sessions are destroyed after `SESSION_IDLE_MS` unless that voice-channel session has 24/7 enabled
- vote-skip state resets per track
- playback diagnostics can log periodic player and transport snapshots
- runtime memory telemetry and optional heap snapshot signal handling are configured from env
- queue-end behavior can still disconnect after idle timeout even if listeners remain, unless that voice-channel session has 24/7 enabled
- 24/7 is voice-channel-scoped and comes from `guild_features.voiceProfiles[channelId].stayInVoiceEnabled`
- active non-24/7 sessions still persist restart-recovery state so playback can be restored after a bot restart
- active sessions flush progress snapshots periodically while audio is running, so restart recovery resumes closer to the current position instead of the last command boundary
- a voice watchdog (`src/bot/sessionManager/voiceWatchdog.ts`) runs every minute. It reconnects 24/7 sessions that are disconnected and not already reconnecting, and retries 24/7 restores that failed at startup, both with a backoff of 2, 4, 8, 16, and 32 minutes, then hourly
- when the gateway reports the bot's own voice state as gone for the `connection_id` a session still holds, an admin removed it. A regular session ends with a notice. A 24/7 session rejoins, and after three removals within 15 minutes it ends as well
- each `VoiceConnection` keeps the Fluxer `connection_id` from its `VOICE_SERVER_UPDATE` grant and matches grants by channel as well as guild. Voice state updates and leaves carry that id, so a session only ever changes or drops its own connection. Without a known id no leave is sent, since Fluxer refuses a guild leave without one (`VOICE_MISSING_CONNECTION_ID`)
- a moderator move or an `rtc_region` change sends a new grant for the same `connection_id`, and Fluxer drops the connection if nobody uses it within 30 seconds. A connected `VoiceConnection` listens for such grants for its whole lifetime, connects the new room first, republishes the audio track there and only then leaves the old room. On a move the session is re-keyed to the new channel, the old snapshot is dropped and the 24/7 binding is rewritten, so the watchdog rejoins the channel the moderator chose. The bot's own voice state with the new channel already starts this before the grant arrives
- paused playback and an idle 24/7 session set `self_mute` on the connection, playing audio clears it. Changes settle for 400 ms, and the gateway sends at most two voice state updates per second; later updates for the same connection wait and replace each other, as Fluxer does on its side
- a channel where every member is connected peer-to-peer refuses bots (`VOICE_P2P_CONSENT_REQUIRED`). The voice state store tracks `p2p` and `rtc_p2p`, so such a join fails before it is sent
- with `VOICE_E2EE_ENABLED` the gateway identifies with `e2ee_capable`, and a grant's `e2ee_key` becomes the shared key of the LiveKit room (AES-GCM, PBKDF2 with the LiveKit default salt, as the Fluxer clients set it). Without the flag the bot never gets a key
- with `FLUXER_VOICE_ENABLED` joins carry `fluxer_voice: true` (never an update for an existing `connection_id`, which Fluxer would answer with a new grant), and Fluxer decides per call whether the grant is for LiveKit or for its own voice server. `VoiceConnection` picks the room class from the grant: `Room` from LiveKit or `FluxerVoiceRoom` (`src/voice/fluxerVoice/`), which offers the same calls. The session there handles signalling, resume and the DAVE group in TypeScript; QUIC, Opus, RTP pacing and encryption run in the Rust module `native/fluxer-voice`. A grant for the other system is not swapped in place, the connection rejoins
- LiveKit negotiates stereo only for tracks published with `TF_STEREO`, which the Node SDK can not set. `src/voice/stereoSignal.ts` is a WebSocket server on the loopback interface that forwards the signalling connection and adds the feature to the add track request. If it can not start, the bot connects directly and plays in mono
- audio has to leave every 10 to 20 ms, which a busy host can delay by 50 ms and more. The native module runs Fluxer Voice on its own real-time threads, and `src/voice/audioPriority.ts` raises the threads LiveKit starts for each track. `diag` shows how late a 20 ms clock on those threads ran in the last one to two minutes
- a session pauses while nobody is in the channel. Tracks continue where they stopped, live streams reconnect to the live position
- `src/monitoring/loadHealth.ts` watches the last eight track loads. Six without an answer from NodeLink post a warning to `ERROR_CHANNEL_ID`, four good ones in a row post the recovery. The NodeLink healthcheck does not notice hanging workers
- Fluxer answers a refused join with Gateway Error (op 12), which names no guild or channel. Voice joins on one gateway therefore run one at a time (`src/voice/voiceJoin.ts`): the next join is only sent once the previous one got its `VOICE_SERVER_UPDATE`, a refusal, or timed out, so an op 12 always belongs to the join that is waiting. A refusal fails the connect at once with a `VoiceJoinRefusedError` carrying the code. Commands show a message for that code and do not retry it, and auto reconnect gives up on it; only `VOICE_TOKEN_FAILED` and `VOICE_ENGINE_UNAVAILABLE` are retried
- a stage join that Fluxer puts in line answers with `VOICE_JOIN_QUEUED`. The connection sends the same join again after `retry_after_ms` plus up to 250 ms of jitter and keeps waiting, the connect timeout only starts again after that resend

### Stage channels

Everyone, the bot included, joins a stage channel as audience. `StageSpeakerService` watches the bot's own voice state. It asks to become a speaker through `PATCH /guilds/{id}/voice-states/@me` with `suppress: false`, which needs `MUTE_MEMBERS`, only once the voice connection is up and waits for it. Fluxer either grants publishing in place to a connected participant or issues a new grant; promoting before the LiveKit participant exists can leave the connection with an audience grant and no new one. Fluxer answers that request with 204 even when it changes nothing, which is what happens without `MUTE_MEMBERS`, so only the own voice state coming back as speaker within three seconds counts as a promotion. Without it the bot raises its hand and posts one notice in the session's text channel; an invite to speak is accepted as soon as it arrives. A moderator moving the bot back to the audience is respected until it leaves the stage.

LiveKit ignores a track publication from an audience member, so `VoiceConnection` asks `awaitSpeaker` before it publishes. `StageSpeakerService.waitUntilSpeaker` answers at once when the bot already speaks in that channel, waits up to a minute while it sits in the audience, and treats a channel without any own voice state after three seconds as a regular one. When nobody promotes the bot in time the connect fails with a stage specific message.

A large audience is split over audience rooms that only allow subscribing. When the first grant points to one (`shard` set) or a new `VOICE_SERVER_UPDATE` arrives during the connect, `_adoptSpeakerGrant` connects to the main room with the new grant first and leaves the audience room afterwards, as Fluxer asks. A bot that already sits in the main room keeps its connection, because the voice server grants publishing in place. Fluxer marks a freshly promoted speaker as self muted, so every successful connect ends with a voice state update that carries the connection id and `self_mute: false`.

Once the bot is on a stage it subscribes to the stage audience list with a Lazy Request (`stage_audience`, three windows of 100). `STAGE_AUDIENCE_LIST_UPDATE` keeps `VoiceStateStore` up to date, so commands from up to 300 audience members resolve without a REST lookup. `VoiceStateStore` also knows every voice and stage channel with its bitrate through `GuildStateCache`.

On a stage only speakers and stage moderators control playback. `stageAccess.ts` checks the playback commands: a member whose voice state is suppressed and who is not a stage moderator gets a notice instead. Communities without a stage channel skip the check.

`StageRadioService` runs before the speaker request. When the stage is not live, the setting is on and the bot is a stage moderator, it starts the stage with the current or next track as topic, which also makes the bot a speaker. It only updates topics of stages it started, at most every 6.5 seconds because Fluxer allows ten changes a minute, and stops once someone else changes the topic or ends the stage.

Audience voice states only reach the member's own sessions, so the bot cannot see who listens. `VoiceStateStore` adds the `listener_count` from `STAGE_COUNTS_UPDATE` to the channel's listener count, which keeps idle handling and vote skip working. Because the counts only arrive when they change, the initial `stage_counts` from `GUILD_CREATE` seed them, and a stage the bot is on never counts as empty, so auto pause and idle handling leave it alone. Every command from a member the bot cannot see in a guild where it is on a stage resolves the channel through `GET /guilds/{id}/voice-states/{user_id}` first, which Fluxer limits to ten lookups a minute per guild unless the bot has `MUTE_MEMBERS` or `MOVE_MEMBERS`; audience members found this way are cached for a minute without being counted. Stage state is tracked per channel and connection id, since the bot can hold other voice sessions in the same guild. Per user features such as scrobbling only see speakers.

Outside stages the gateway is complete: `GUILD_CREATE` brings every voice state the bot can see and replaces the stored ones for that guild, an empty list included, and `VOICE_STATE_UPDATE` follows every change. A member `VoiceStateStore` does not know is therefore not in voice, and `play` only waits briefly for a late voice state. The voice state route is asked only in guilds with a stage channel, where audience members stay hidden. The member object has no voice fields and is not read for this.

## Now Playing Cards

`src/bot/cards/nowPlayingCard.ts` draws the card with `@napi-rs/canvas` and the Inter fonts in `assets/fonts`. The canvas is 1100 x 440, twice the 550 x 220 Fluxer shows, and it is sent as WebP. `src/bot/cards/cardService.ts` loads the cover through `safeFetch`, caches it for ten minutes, crops letterboxed YouTube thumbnails to the video area, and cleans titles for display. The router posts the card as an attachment on track start and deletes the previous card of that session, so a channel holds one card per session. A guild turns cards on or off with `npcard`, `NOW_PLAYING_CARD_ENABLED` sets the default. When the upload fails, cards are off, minimal mode is on, or a title needs glyphs Inter does not have, the router falls back to the embed.

## Data Model

MongoDB collections used by the current code:

- `guild_configs`: prefix, dedupe, legacy/fallback 24/7 default, vote-skip settings, DJ roles, music log channel
- `guild_playlists`: saved guild playlists
- `user_favorites`: per-user favorites
- `guild_history`: recent played-track history per guild
- `guild_features`: queue templates, queue guard config, voice profiles, webhook URL, recap channel, persistent 24/7 bindings, restart-recovery bindings
- `guild_session_snapshots`: compact per-session playback snapshots for 24/7 resume and restart recovery
- `user_profiles`: lightweight taste memory and guild-level reputation stats
- `guild_recaps`: recap send-state metadata
- `user_lastfm_accounts`: linked Last.fm accounts, session keys encrypted with AES-256-GCM, scrobble counters and day streaks
- `lastfm_scrobble_retries`: scrobbles that failed against the Last.fm API, expired by a TTL index after 14 days
- `user_librefm_accounts`, `user_listenbrainz_accounts` and their `*_scrobble_retries` collections: the same layout for Libre.fm and ListenBrainz, the ListenBrainz token takes the place of the session key
- `bot_shards`: one heartbeat record per running process with its shard id, dashboard API address and guild and member counts, expired by a TTL index
- `fluxerlist_voters`: one record per FluxerList voter, shared by all shards
- `play_events`: one record per track end, with guild, requester, listeners in the channel, title, artist, `playedMs`, `durationMs` (known track length, `null` if unknown), `endReason` (`finished`, `skipped`, `error`, `stopped`, `disconnected`, `replaced`) and `counted`. Only entries with `counted` (played at least 30 seconds) feed `charts` and `wrapped`; entries written before the field existed count as well. Expired by a TTL index after `PLAY_LOG_RETENTION_DAYS`
- `bot_events`: durable stability log, one record per process start (`previousUptimeSeconds` when known, `lastSeenAt` refreshed every five minutes), clean shutdown (`signal`, `uptimeSeconds`), watchdog exit (`reason`), gateway disconnect (`code`), gateway reconnect (`kind`, `downSeconds`), invalid session, voice reconnect failure (`guildId`, `reason`), NodeLink down/up and MongoDB down/up. Every record has `type`, `shard`, `shardCount`, `version`, `at` and `details`. Identical events are written once per minute (the next one carries `suppressed`), at most 60 per minute per process, queued in memory while MongoDB is unreachable. Expired by a TTL index after `BOT_EVENTS_RETENTION_DAYS`
- `analytics_events`: commands (name, alias, outcome, duration, argument shape and URL host, locale, how it was called, error), session ends (reason, length, tracks, peak listeners, voice region) and playback errors. User IDs are stored as an HMAC with `ANALYTICS_HASH_SECRET`. Written in batches, expired after `ANALYTICS_RETENTION_DAYS`
- `guild_registry`: one document per guild with name, icon, member count, owner hash, shard, first seen, joined and left time and join and leave counts. Each shard reconciles its guilds on `READY`, so joins and leaves while offline are recorded too; a `READY` that misses more than 5% of the known guilds records no leaves
- `guild_events`: joins and leaves with name, member count, rejoin flag and how long the bot stayed
- `system_samples`: every metric gauge and the counter growth since the last sample, once a minute per shard. `system_hourly` sums them per hour
- `analytics_daily`: per day and shard the guild and member count and the peaks of sessions and listeners, plus the member count of every guild
- `admin_blocklist`, `admin_settings` (maintenance mode) and `admin_audit` back the admin panel
- `user_vote_reminders`: one record per user who already got the vote reminder, the unique `userId` index makes sure every user sees it once across shards and restarts

Notes:

- Restart recovery is intentionally separate from 24/7. Non-24/7 sessions are restored only when they were active at shutdown.

The guild config store keeps a TTL cache in memory to reduce repeated reads for hot guilds.

## Dashboard API

`DashboardServer` exposes authenticated HTTP snapshots and a WebSocket control channel on the separately configured dashboard bind address. It derives voice membership and role permissions server-side before returning session data or applying an action. The guild directory for managers takes roles and channels from `GuildStateCache` and only pages members over REST, 1000 per request and at most 5000 members.

Requester and listener names come from `DashboardMemberDirectory`. It keeps the author and member of the command message that queued a track, so most requesters need no lookup. The rest are asked for in batches of up to 100 user IDs with gateway opcode 8 (Request Guild Members) and answered by `GUILD_MEMBERS_CHUNK`. Chunks are not replayed after a resume, so a request without an answer after 3 seconds, a closed socket or more than 10 requests in 10 seconds fall back to one REST call per member. Profiles stay cached for 5 minutes, users missing from a complete chunk for 1 minute. Names use the nickname, then the global name, then the username, and avatars prefer the guild avatar unless the member has `AVATAR_UNSET`.

The HTTP hub combines playlists, favorites, stations, queue templates, recaps, taste data and optional Last.fm views. WebSocket actions cover playback, queue changes, effects, vote skip, temporary DJ handoff, personal Last.fm operations and party battles. Party state lives in a shared in-memory store so the dashboard and `party` command operate on the same guild battle; it expires after 12 hours and is intentionally not persisted across restarts.

The Next.js client keeps fast controls optimistic, then reconciles them against the authoritative session broadcasts. Guild settings are edited as a local draft and sent only when saved. OAuth identifies the viewer when enabled; the bot API remains responsible for guild membership, voice-channel membership and permission checks.

`/api/v1/admin/*` serves the admin panel. It needs the secret and an `x-user-id` from `ADMIN_USER_IDS`, which the dashboard sets from the OAuth session after its own check. Reports are read from MongoDB by any shard; the live session list and session actions are answered per shard, and the dashboard routes guild actions to the owning shard and sends maintenance changes and announcements to all of them. Blocked users and guilds are ignored by the command router and a blocked guild is left again on join. Maintenance mode answers every command from a non admin with its message.

The dashboard runs behind its own Node server (`dashboard/server.ts`) instead of the standalone Next.js server, because Next.js route handlers cannot accept WebSocket upgrades. Every request and the `/ws` live connection carry a guild id, and the dashboard looks up the owning shard in the shard directory before forwarding. The live connection is forwarded at the socket level after the upgrade, so the dashboard never parses frames and the bot still authenticates the signed ticket. Cookies and authorization headers are not passed on to the bot.

## Sharding

Each process owns the guilds where `(guild_id >> 22) % SHARD_COUNT` equals its `SHARD_ID`. `Gateway` drops every dispatch for a foreign guild before emitting it, so commands, reactions, voice state and guild caches only ever see owned guilds. Fluxer filters the guild list at identify but connects every session to a guild the bot joins later, and shard 0 has no per-dispatch filter, so this check is what keeps two shards from answering the same command. Events without a guild go to shard 0.

Work that spans guilds follows the same split: the weekly recap sweep skips foreign guilds, and account-level jobs such as the Last.fm retry queue, the FluxerList stats push and the FluxerList voter list run on shard 0 only. Shard 0 stores new voters in `fluxerlist_voters`, and the other shards read them from there. Persistent voice sessions are restored by their owning shard.

`ShardRegistry` writes a heartbeat for its process into `bot_shards` every ten seconds and removes it on shutdown. It runs whether or not the dashboard API is enabled. Once the guild stream has settled the heartbeat carries the shard's guild count and member total. `GuildStateCache` takes `member_count` from `GUILD_CREATE` and follows `GUILD_MEMBER_ADD` and `GUILD_MEMBER_REMOVE`. The `stats` command and the presence add up the counts of all shards, so neither needs a REST call. Only while a shard is missing do they fall back to `GET /users/@me/guilds?with_counts=true`, which reports approximate member counts for every guild in about ten requests. The dashboard reads the directory through `GET /api/v1/shards` on the configured bot address, caches it for ten seconds and keeps the last known directory when a refresh fails. Each shard's dashboard API answers `421` for a guild it does not own, so a stale directory cannot act on the wrong guild. `GET /api/v1/stats` returns the summed counts of all shards and `503` while one is missing, so the public `/api/stats` of the dashboard never shows a single shard as the total.

## Last.fm Scrobbling

Only active when `LASTFM_ENABLED=1`. `ScrobbleService` subscribes to the same `SessionManager` events the command router uses:

- `trackStart`: the track is mapped to an artist and title pair. Live streams, radio, previews and anything shorter than `LASTFM_SCROBBLE_MIN_SECONDS` are dropped right here. Every listener in the voice channel that has a linked account gets a now playing update.
- A single 15 second ticker across all sessions attributes listening time per user, so someone joining mid-track is credited only from the moment they joined, and someone leaving stops accumulating.
- `trackEnd`: a user is scrobbled when they heard at least half the track or four minutes, whichever comes first. Submissions run at most five at a time and carry the original start timestamp.

Failures never propagate back into the playback path. An invalid session key (Last.fm error 9) unlinks the account and posts a single notice; anything else lands in `lastfm_scrobble_retries` and is retried by a five minute flush loop, which is safe because Last.fm accepts backdated scrobbles for two weeks.

The service fans out to a list of `ScrobbleTarget`s: Last.fm, Libre.fm through a second `LastFmClient` pointed at `libre.fm/2.0/`, and ListenBrainz through `ListenBrainzClient`. Each target has its own account store and retry collection, and rejected credentials (Last.fm error 9 or HTTP 401 from ListenBrainz) unlink only that service. Milestone announcements stay with Last.fm. `listenbrainz connect` in a community opens a direct message through `POST /users/@me/channels`. Direct messages reach shard 0 only, while the command may have run on another shard, so there is no pending state: any direct message that looks like a ListenBrainz token is routed to `listenbrainz connect` and validated against ListenBrainz. In the dashboard, account actions run before the voice channel check because they do not touch a session.

Autoplay lives in the command router. Each voice profile can override `autoplayEnabled`; channels without an override use the configured default. When a queue runs empty and autoplay is enabled for that session, the last played track is fed into `track.getSimilar` and the first resolvable suggestion is queued instead of announcing an empty queue.

## Monitoring and Reliability

- Gateway reconnects with exponential backoff and resumes sessions when possible. Fluxer allows six session starts per bot shard in 60 seconds; a refused Identify comes as `RATE_LIMITED` with `retry_after`, and the next attempt waits at least that long.
- Identify lists every dispatch event the bot never reads in `ignored_events`, so Fluxer does not send them.
- `GUILD_HEALTH_UPDATE` marks slow communities. Commands there get one notice every ten minutes that things may take longer.
- Only the primary shard asks `GET /users/@me/guilds` for the startup guild count. The weekly recap sweep uses the guilds the gateway reported for its shard.
- With `npthread` on, the router starts one public thread per session for now playing messages and archives it when the session ends. In the thread every track keeps its own message, so the thread reads as a track log; in the text channel the previous now playing message is replaced. Without thread permissions it stays in the text channel.
- When the gateway reports a new guild, the bot waits three seconds for the guild cache and posts the welcome message in the system channel or the first text channel it may write in, in the guild's preferred language when Fluxer sends one.
- `VoiceConnection` rejoins on its own when LiveKit reports an unexpected room disconnect, using exponential backoff and rebuilding the audio track. A deliberate disconnect detaches the listener first, so teardown never triggers a rejoin. Once the attempts are exhausted the session manager destroys the session instead of leaving it stranded.
- REST requests retry on retryable failures and respect route/global rate limits. Route buckets are tracked from the `X-RateLimit-*` headers per bucket and channel or guild, so requests on an exhausted bucket wait for the next slot instead of hitting 429. Message creates retry only with a nonce, which Fluxer deduplicates.
- Mongo health is tracked with recurring ping checks.
- Monitoring endpoints:
  - `/healthz`
  - `/readyz`
  - `/metrics`
- Last.fm exposes `lastfm_scrobbles_total`, `lastfm_scrobble_failures_total`, `lastfm_now_playing_total` and `lastfm_accounts_linked`. The first three carry a `service` label (`lastfm`, `librefm`, `listenbrainz`).
- Stability metrics (all prefixed `fluxer_bot_`, labels limited to fixed value sets, unknown values become `other`):
  - `process_start_time_seconds` and `build_info{version}` make restarts and deploys visible
  - `track_ends_total{reason}` with `finished`, `skipped`, `error`, `stopped`, `disconnected`, `replaced`; startup failures count as `error`
  - `tracks_ended_early_total{reason}`: `error` or `disconnected` before 90 % of a known length
  - `sessions_destroyed_total{reason}` and the histogram `session_lifetime_seconds`
  - `voice_join_refusals_total{code}`, `voice_connect_failures_total{kind}` (`refused`, `timeout`, `gateway`, `stage`, `livekit`), `voice_reconnects_total{outcome}` (`restored`, `failed`), `voice_grant_swaps_total{kind,outcome}` (`move` or `region`, `ok` or `failed`)
  - `nodelink_load_failures_total{source}`, `nodelink_up` and `nodelink_unreachable_total` from a probe every minute
  - `gateway_closes_total{code}`, `gateway_invalid_sessions_total{resumable}` and `gateway_session_starts_total{kind}` (`identify`, `resume`)
- The player sets `endReason` on every `trackEnd`. When a session is destroyed mid track, the session manager emits one more `trackEnd` with `sessionEnded: true` and `stopped` or `disconnected`, which the router and the scrobbler ignore.
- `diag stability` (owner only) reads `bot_events` and `play_events` for the last 7 and 30 days: restarts split into clean, crash (a start without a shutdown before it on that shard) and watchdog, restarts per week, the early stop rate with the worst day, and gateway, voice, NodeLink and MongoDB outage counts.
- With `ERROR_CHANNEL_ID` set, `src/monitoring/errorChannel.ts` wraps the Sentry reporter and also posts each captured error to that Fluxer channel. Configured secrets and credential patterns are redacted, identical errors are posted once per 5 minutes, and at most 10 posts go out per 5 minutes.
- With `STATUS_CHANNEL_ID` set, the primary shard keeps a status card in that channel up to date every minute (`src/monitoring/statusChannel.ts`) and posts outage and resolved messages for gateway, audio node and database. A component counts as down after two failed checks, and the card is found again after a restart by its title. If the channel is an announcement channel (type 5), each outage and resolved message is published once with `POST /channels/{id}/messages/{message}/crosspost`. The card is never published, because a published message allows only three edits in a row.
- Shutdown handles active sessions, monitoring server, MongoDB, and Sentry flushing. It writes a `shutdown` event to `bot_events` and waits up to two seconds for the event log to flush. The RSS and unhealthy exits write a `watchdog_exit` event first.

## Practical Self-Hosting Implication

For normal Fluxer self-hosting, the operator-managed pieces are mainly:

- bot token and env configuration
- MongoDB
- `ffmpeg`
- usually `yt-dlp`
