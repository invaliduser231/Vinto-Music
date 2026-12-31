# Changelog

All notable changes to this project are documented in this file.

## [0.29.0] - 2026-12-31

- Docker: the bot and dashboard images are also published for arm64
- Dashboard: sign-in and invite links lead to the Fluxer instance behind `FLUXER_API_BASE` (`FLUXER_OAUTH_AUTHORIZE_URL` overrides them), and the invite button adds your own bot instead of the hosted Vinto
- Deployment:
  - the Spotify and Pandora token addresses for NodeLink point to the new domain
  - `NODELINK_SOURCES_PANDORA_ENABLED` in `.env` reaches NodeLink
- Tests: links on self-hosted instances

## [0.28.0] - 2026-12-30

- Audio: LiveKit and Fluxer Voice send with real-time priority, so a busy host no longer causes short stutters (`VOICE_REALTIME_ENABLED`, needs the `SYS_NICE` capability from `docker-compose.yml`)
- Radio: live streams pause while nobody is in the channel and return to the live position when someone joins
- Diagnostics: `diag` shows how punctual audio is sent, Fluxer Voice sessions log their send timing
- Tests: audio priority, radio pause

## [0.27.1] - 2026-12-30

- Fluxer Voice: mute and deafen updates no longer replace the running connection

## [0.27.0] - 2026-12-30

- Fluxer Voice: calls on the Fluxer voice server work next to LiveKit, end-to-end encrypted with DAVE, behind `FLUXER_VOICE_ENABLED`, which `FLUXER_VOICE_GUILD_IDS` can limit to single communities
- Tests: Fluxer Voice protocol, session and connection

## [0.26.0] - 2026-12-30

- Audio: music is published in stereo, before LiveKit mixed it down to mono (`VOICE_STEREO_ENABLED`)
- Commands: a mistyped command gets a "did you mean" answer, and common names from other music bots work (`fs`, `end`, `lp`, `playtop`, `speed`, `commands` and more)
- Voice: a server-muted Vinto says so and stays in the channel, since Fluxer only lets moderators unmute members who are in voice
- Messages:
  - embeds are sent as text where Vinto may not embed links, with a hint about the missing permissions
  - missing permissions and timeouts no longer land in the error channel
- Monitoring: the error channel reports when NodeLink stops answering and when it recovers; analytics keep the reason of refused commands without what was typed
- Tests: stereo signalling, command suggestions, load health, server mute, text fallback

## [0.25.0] - 2026-12-16

- Invite: `invite` command (alias `addbot`) shows the link from `INVITE_URL`
- Fluxer Bot List: guild count and command list are posted to fbl.gg (`FBL_ENABLED`, `FBL_API_TOKEN`, `FBL_BOT_ID`, `FBL_API_BASE`, `FBL_STATS_INTERVAL_MS`)
- Tests: invite command, fbl.gg stats and command sync

## [0.24.0] - 2026-12-16

- Welcome: a short start guide in the language of the community when Vinto is added, with the dashboard link when `DASHBOARD_PUBLIC_URL` is set (`WELCOME_MESSAGE_ENABLED`)
- Now playing threads: every track keeps its message in the thread instead of replacing the previous one
- Tests: welcome message, now playing track log

## [0.23.1] - 2026-12-16

- Fixes:
  - the admin panel is rendered per request instead of once at build time, where it was baked in as not found

## [0.23.0] - 2026-12-16

- Admin panel: `/admin` in the dashboard for the bot owner, with overview, live sessions, communities, growth, commands, playback, users, stability and controls
- Analytics: commands, session ends, playback errors, guild joins and leaves and per minute system samples are stored in MongoDB, user IDs only as a keyed hash
- Controls: maintenance mode, announcements to active sessions, blocklist for users and communities, audit log
- Config: `ADMIN_USER_IDS`, `ANALYTICS_ENABLED`, `ANALYTICS_RETENTION_DAYS`, `ANALYTICS_SAMPLE_RETENTION_DAYS`, `ANALYTICS_HASH_SECRET`
- Tests: analytics recorder, guild registry, system sampler, admin API

## [0.22.1] - 2026-12-16

- Fixes:
  - sessions close when the bot is removed from a community, so a 24/7 session no longer retries the voice join forever
- Tests: guild leave event

## [0.22.0] - 2026-12-10

- Public stats: the dashboard serves community, member, playing and listener counts at `/api/stats` for websites and badges, cached for a minute; the bot API got `/api/v1/stats` with the totals of all shards
- Fluxer: API, gateway and dashboard OAuth default to fluxer.com
- Search: the Tidal search prefix and the Tidal and SoundCloud mirror steps are gone, the default mirror order is `dzsearch,ytmsearch,ytsearch`
- Dependencies: bot and dashboard packages updated with audit findings fixed, Next.js 16.5.1, LiveKit rtc-node 1.2.4, bgutil pot provider 2.0.2, pnpm 12.28.0
- Fixes:
  - radio streams whose server ends the status line without CR (streamabc, e.g. sunshine live) are detected through ffprobe and play
  - ffprobe ran with an option it does not know, so audio files never got their title and length from the probe
  - `station save` stores the entered URL instead of a redirect target with a session token
  - the playback fallback search rejects unrelated tracks instead of playing them
  - playback progress counts in track time when tempo filters are active
- Tests: ffprobe radio fallback, probe arguments, station URL, stats endpoints, mirror rejection, tempo progress, self hosted voice endpoint

## [0.21.2] - 2026-12-09

- Fixes:
  - a join is retried when the voice server never confirms the audio track instead of failing the command
- Tests: retry on unconfirmed track publication

## [0.21.1] - 2026-12-09

- Fixes:
  - a stage Vinto started keeps getting the current song as topic after `stop` and a new `play`
  - autoplay notices go to the now playing thread instead of the text channel
- Tests: stage topic after a new session, stage taken over while Vinto was away, autoplay notices in the thread

## [0.21.0] - 2026-12-09

- Design:
  - replies lead with the content: no Info/Success/Warning/Error titles, no brand footer or timestamp, one color set, commas instead of pipes
  - now playing shows the song as title with one context line; the card is drawn for the size Fluxer shows it and sent as WebP (about 67 KB instead of 500 KB)
  - queue, history, search, lyrics and charts use the description with artists and live timestamps; search results expire visibly
  - help lists every command on one page in groups, settings are grouped with the command that changes them
  - stats, Last.fm, wrapped and charts lead with the key number; vote reminder thanks first, stage notices say what is wrong and how to fix it
- Voice:
  - refused joins fail at once with the reason (channel full, no permission, timeout, connection limit, peer-to-peer channel); stage joins put in line are resent
  - Vinto follows moderator moves and region changes instead of dropping after 30 seconds, 24/7 follows the move
  - self mute while paused or idle
  - optional encrypted voice behind `VOICE_E2EE_ENABLED`
- Play: `play` as a reply or on a forward takes the link or audio from that message; attachments use Fluxer's name and length, show the filename and get refreshed before their links expire; video attachments get a cover
- Messages:
  - mentions are blocked unless a command asks for them, so track titles cannot ping @everyone
  - titles, artists, lyrics and queries are escaped for markdown
  - automatic messages are silent, replies follow the author's mention preference
  - reactions are cleared once a pick or page set is used up, pages flip without Manage Messages
  - queue end and session end edit the last now playing message
  - Fluxer webhooks get an embed, other webhook URLs get JSON
- REST: retries creates and edits safely with the nonce, paces requests per bucket, uploads the card in one request, falls back to text only for embed errors, own reactions carry the session id
- Permissions and caching: permissions, roles, channels and the bot member come from the gateway (6 to 8 fewer REST calls on a cold `play`), stage permission masks follow Fluxer, the bot pauses sends and joins while it is timed out
- Dashboard: nicknames and guild avatars, requester names in batches over the gateway, guilds paged by 100 with an add link where Vinto is missing, PKCE login and token revoke on logout
- Presence rotates the help hint and session count and goes idle while the audio node is down
- Invite link requests Manage Messages, Move Members, Deafen Members, Moderate Stage and the thread permissions
- Stability:
  - Prometheus metrics for track ends by reason, early stops, voice refusals, reconnects and moves, audio node failures by source, session lifetime, gateway closes, process start and build version
  - `play_events` records every track end with its reason and length; `bot_events` keeps starts, shutdowns and outages for crash detection (`BOT_EVENTS_RETENTION_DAYS`, default 400)
  - `diag stability` shows a 7 and 30 day summary
  - the status channel publishes outage notices when it is an announcement channel
- Removed: gateway intents (`GATEWAY_INTENTS`), Fluxer has none
- Fixes:
  - earrape and kick timer notices were never sent
  - the ListenBrainz token warning replied to the deleted message and never arrived
  - playlist loading progress and DJ role confirmations are translated
- Tests: voice refusals and moves, REST retries and buckets, gateway permission cache, stage masks, timeouts, message safety, redesign layouts, stability metrics and event log

## [0.20.0] - 2026-12-08

- Stages:
  - on a stage only speakers and stage moderators control playback, the audience gets a short notice
  - `stageradio [on|off]` lets Vinto start a stage that is not live and keep the current track as its topic, on by default, needs a stage moderator role
  - notices ask for Moderate Stage instead of Mute Members
  - the audience list comes from the gateway, so commands from the audience need no REST lookup
- Stats: `wrapped [@user] [period]` shows a personal recap with listening time, top tracks, top artist, usual listening hour and DJ rank; `charts` (alias `top`) takes 24h, week, month, year, all or days plus `global` and lists top artists. Both read a new play log in `play_events` that starts counting with this version
- Commands: `npthread [on|off]` keeps now playing messages in one thread per session, `channelbitrate [on|off]` streams at the voice channel bitrate
- Search: `adm:` (Audiomack), `au:` (Audius) and `mc:` (Mixcloud) prefixes
- Monitoring: `STATUS_CHANNEL_ID` posts a status card that updates every minute, plus outage and resolved messages
- Gateway:
  - waits for `retry_after` when Fluxer limits session starts
  - skips 18 dispatch events the bot never reads
  - shows a notice while Fluxer reports a community as degraded
- Config: `PLAY_LOG_RETENTION_DAYS` (default 400)
- Fixes:
  - only the primary shard reads the guild list at startup, the weekly recap uses the gateway's guilds, which ends the 429s after each deploy
- Tests: gateway rate limit and health, stage access, stage radio, audience list, now playing threads, play log, status channel

## [0.19.0] - 2026-12-06

- Commands: `normalize [on|off]` evens out loudness differences between tracks, off by default
- Languages: Spanish and Turkish
- Fixes:
  - the voice channel in now playing messages is translated instead of always saying "in"
  - picking a search result by reaction queues the track again instead of failing silently, and the confirmation is translated
- Tests: loudness normalization, new locales in the catalog checks, search pick by reaction

## [0.18.7] - 2026-12-06

- Fixes:
  - stage channels: without Mute Members Fluxer ignores the speaker request but still answers with success; Vinto now waits for the confirmed speaker state, and otherwise raises its hand and posts the notice instead of failing with a publication timeout
- Tests: ignored speaker request, invite confirmed by the gateway

## [0.18.6] - 2026-12-06

- Fixes:
  - stage channels: after a promotion Vinto waits up to three seconds for a new grant, which Fluxer can send just after the speaker update
  - dashboard: stage audience members see the stage session, their channel is looked up through the voice state route
- Tests: late grant after a promotion, dashboard binding for the stage audience

## [0.18.5] - 2026-12-06

- Fixes:
  - stage channels: Vinto asks to speak only after its voice connection is up, so the promotion reaches the running connection instead of leaving it without publishing rights
- Tests: promotion order on stages

## [0.18.4] - 2026-12-06

- Fixes:
  - stage channels: Vinto no longer shows as muted after it became a speaker
  - stage channels: a stage Vinto is on never counts as empty, so playback is no longer auto paused while the audience listens
  - stage channels: audience members can use every command, not just play
  - stage state is tracked per channel, other voice sessions in the same community no longer clear it
- Stage diagnostics: voice grants (room, audience room number, connection id, never the token), stage counts and the own voice state are logged for guilds where Vinto is on a stage
- Tests: voice state update after connecting, stage grant logging, stage audience counting and commands, several sessions in one community

## [0.18.3] - 2026-12-06

- Fixes:
  - stage channels: after a promotion Vinto moves from the audience room to the main room with the new grant, so its audio is published again
  - the old audience connection is detached before the move, so LiveKit replacing it does not start a reconnect, and it is closed even when the move fails
  - the own voice state is only logged on stages
- Voice connection failure description moved next to the other LiveKit room helpers
- Tests: switching from the audience room to the main room, replaced and failed moves

## [0.18.2] - 2026-12-06

- Fixes:
  - stage channels: an accepted promotion releases the waiting voice connection at once instead of waiting for a voice state the gateway may not send
- Own stage voice state changes are logged
- Tests: promotion and accepted invite without a gateway echo

## [0.18.1] - 2026-12-06

- Fixes:
  - stage channels: Vinto publishes its audio only after it became a speaker, joining a stage no longer fails with a track publication timeout
  - without a promotion within a minute Vinto leaves the stage and says why
- Tests: waiting for the speaker role on stages and in regular channels

## [0.18.0] - 2026-12-06

- Scrobbling to Libre.fm and ListenBrainz, alone or next to Last.fm
- Commands: `librefm` and `listenbrainz` with connect, disconnect, status, on and off
- `listenbrainz connect` sends a direct message, the token is pasted there or in the dashboard; a token posted in a channel is deleted and not stored
- Dashboard: profile sections for both services, linking an account no longer needs an active voice session
- Bot replies and dashboard no longer use middle dots as separators
- Vote reminder: after five tracks a user requested that played to the end, Vinto asks that user once to vote on FluxerList; voters and minimal mode are skipped
- Stage channels: Vinto becomes a speaker with Mute Members, otherwise raises its hand, posts a notice and accepts an invite on its own; the hidden audience counts as listeners and audience members can use commands
- Config: `LIBREFM_ENABLED`, `LISTENBRAINZ_ENABLED`, `VOTE_REMINDER_AFTER_TRACKS`
- Metrics: scrobble counters carry a `service` label
- Tests: ListenBrainz client, Libre.fm endpoints, scrobbling to several services, the new commands, direct message hand over, dashboard account actions, vote reminder, stage speaker handling and audience counts; the donate alias test no longer fails on timestamp drift

## [0.17.2] - 2026-11-11

- Commands: `donate` (aliases `kofi`, `tip`) links Ko-fi and the bank transfer page
- `help` and `stats` mention vinto.music/donate, the radio recognition footer points there too
- Tests: donate command, help footer, stats donation line

## [0.17.1] - 2026-11-10

- Wording: replies, command descriptions and the dashboard say community instead of guild or server, matching Fluxer
- Commands: `language community <code>` and `lastfm leaderboard community` work, `guild` and `server` stay as aliases
- Tests: language command scope, updated wording

## [0.17.0] - 2026-11-10

- Deployment:
  - `deploy/docker-compose.yml` is the only compose file, the root one is gone
  - optional containers are chosen through `COMPOSE_PROFILES` in `.env`: `bundled-db`, `dashboard`, `sharded`
  - the dashboard is now an opt-in profile and no longer forces `DASHBOARD_API_SECRET` on setups without it
  - `docker-compose.build.yml` builds the images from a checkout, `docker-compose.dev.yml` publishes NodeLink and Mongo for `pnpm dev`
  - compose and helm route everything through NodeLink by default
  - guide rewritten, with dashboard behind a reverse proxy, sharding and source builds
- Images run on node 26, the container starts node directly instead of through pnpm
- Tooling: pnpm 12, build approvals and overrides moved to `pnpm-workspace.yaml`, typescript 7
- Dependencies: livekit rtc-node 1.2, sentry 11, dotenv 18, react 19.3, mongodb 7.8
- CI: actions updated to their current major versions
- Fixes:
  - spotify, apple music and tidal settings set under their NodeLink names in `.env` now reach NodeLink
  - youtube client order and search sources match between `.env.example`, compose and helm
  - missing settings added to the template, among them Last.fm, the error channel and the audio thread watchdog

## [0.16.1] - 2026-11-10

- Dashboard: next updated to 16.4.6, which fixes two remote code execution flaws and a denial of service in server actions

## [0.16.0] - 2026-11-10

- Stats:
  - shows when the bot started as a relative time, plus playing sessions and listeners across all shards
  - version, shard, ping and heap moved into the footer
- Search: soundcloud previews are listed after full tracks
- Fixes: youtube music album and search links are no longer rewritten to youtube.com, where they did not resolve
- Tests: stats layout and shard totals, preview ranking, youtube music links

## [0.15.2] - 2026-11-10

- Fixes:
  - a restarted live stream or a recovered track keeps its now playing card instead of posting a new one
  - live tracks that end twice at the same length are no longer restarted endlessly
  - soundcloud results that nodelink marks as blocked are skipped
- Tests: live restart length check, now playing card on restart, blocked soundcloud results

## [0.15.1] - 2026-11-08

- Deployment: helm chart under `deploy/helm/vinto` as an alternative to docker compose, with one pod per shard, optional dashboard and network policies

## [0.15.0] - 2026-11-06

- Player:
  - now playing cards with cover art, progress and the next track, `npcard` turns them off per guild
  - `play` and `search` accept source prefixes such as `sc:`, `dz:`, `yt:` or `sp:`
  - autoplay works without last.fm, using the youtube mix or the same artist
- Last.fm: `lastfm play <loved|top|recent>` queues tracks from someone's lists
- Guild config: `musicchannel` limits music commands to chosen channels
- Voice:
  - watchdog rejoins dropped 24/7 channels and retries failed restores with backoff
  - removal by an admin ends regular sessions, 24/7 gives up after three removals in 15 minutes
- Permissions: warning after joining when embed, reaction, history or file permissions are missing
- Monitoring: optional `ERROR_CHANNEL_ID` for redacted error reports in fluxer
- Security: links that resolve to private or local addresses are refused, `ALLOW_PRIVATE_MEDIA_URLS` lifts this
- Dependencies: added `@napi-rs/canvas` and `undici`, inter font bundled
- Fixes: plain queries with a colon are no longer sent to nodelink as a source identifier
- Tests: url guard, voice watchdog, source prefixes, autoplay fallback, command channels, error channel, permission warning, last.fm lists, now playing cards

## [0.14.8] - 2026-11-05

- Voice: unexpected room disconnects log the livekit disconnect reason
- Tests: disconnect reason logging

## [0.14.7] - 2026-11-04

- Fixes: radio streams that reject bot user agents (e.g. revma) play again, ffmpeg now sends a regular browser user agent
- Tests: stream user agent

## [0.14.6] - 2026-11-04

- Fixes: graceful restarts no longer post a "session closed" warning, since sessions resume afterwards
- Tests: session closed announcements on shutdown

## [0.14.5] - 2026-11-03

- Runtime:
  - watchdog restarts the process gracefully when leaked livekit audio capture threads pile up, at 150 while idle or 400 during playback
  - new `AUDIO_THREAD_IDLE_RESTART` and `AUDIO_THREAD_RESTART` settings
  - new `audio_capture_threads` metric
- Tests: watchdog thresholds and thread counting

## [0.14.4] - 2026-11-03

- Fixes:
  - participant handles are released on teardown and when someone leaves, they held closed voice rooms and their capture threads in memory
- Tests: participant handle release on disconnect and leave

## [0.14.3] - 2026-11-02

- Fixes:
  - native room and track publication handles are disposed when a voice room is torn down, livekit kept the old room and its capture thread alive after every reconnect
- Tests: room handle disposal on disconnect

## [0.14.2] - 2026-11-02

- Fixes:
  - voice audio sources are always released on reconnect and disconnect, leaked capture threads had pushed the host to full cpu load
- Tests: audio source release with a dead track handle and on stale rooms

## [0.14.1] - 2026-10-30

- Fixes:
  - dashboard shows the join panel until Vinto is in the channel instead of a locked player
  - dashboard follows voice joins and leaves, no reload needed after `!join`
  - switching guilds keeps the voice channel, so "Bring Vinto here" works right away
  - avatars and guild icons use `FLUXER_CDN_BASE`, read at runtime for self-hosted instances
- Tests: bot presence in the session payload, voice state updates, cdn base

## [0.14.0] - 2026-10-30

- Playback:
  - pauses while the voice channel is empty and continues when someone joins
  - pauses while the bot is server-muted
  - radio streams keep running, a manual pause stays paused
  - `play` accepts attached audio and video files
- Queue:
  - `skipto <index>` jumps straight to a queued track
  - `move <from> <to>`
  - `remove` and `clear` take a range like `3-7`
- Last.fm:
  - `lastfm whoknows [artist]` ranks linked members, playing artist by default
  - `lastfm crowns [@user]`, a crown needs at least 30 plays
- Tests: auto-pause, skipto and ranges, attachments, whoknows, crowns

## [0.13.3] - 2026-10-28

- Fixes:
  - stale server deafen no longer blocks every join, the bot lifts it with Deafen Members or says how to fix it
- Gateway: owning shard logs guild joins and leaves
- Tests: server deafen handling, join and leave logging

## [0.13.2] - 2026-10-18

- Fixes:
  - restarted shard no longer reported as a duplicate shard id
- Tests: leftover heartbeat after a restart

## [0.13.1] - 2026-10-18

- Stats:
  - guild and user totals from the shard heartbeats, no REST calls
  - REST fallback via `with_counts` instead of paging every member list
  - shard shown as "1 of 2" instead of "0 of 2"
- FluxerList:
  - stats push on `/api/v1`, every 30 minutes and once at startup
  - voter list polled hourly by shard 0 only, shared via MongoDB
  - `vote` checks a fresh vote right away
  - stays under the 3,000 requests per month limit
  - no more too low guild counts after a failed page
- Presence: total guild count right after a sharded start
- Gateway: `TYPING_START` ignored at identify
- Configuration: new defaults for `FLUXERLIST_STATS_INTERVAL_MS` (30 min) and `VOTE_REFRESH_INTERVAL_MS` (60 min), minimum 5 min
- Tests: member counts, shard totals, voter store, vote check, FluxerList endpoint

## [0.13.0] - 2026-10-18

- Sharding:
  - shards ignore events for guilds they do not own, no more double replies and double voice joins
  - recap sweep per shard, Last.fm retries and FluxerList push on shard 0 only
  - shared shard directory with heartbeat and duplicate detection
- Dashboard:
  - works for guilds on every shard
  - serves `/ws` itself, the proxy only needs the dashboard
  - runs on its own Node server instead of standalone Next.js
- Stats: shows the shard and its guilds and sessions
- Wording: "guild" instead of "server" everywhere, permission named "Manage Community"
- Fixes:
  - picking a search result by reaction works again
- Configuration: added `DASHBOARD_API_ADVERTISE_URL`
- Tests: shard filter, background jobs, shard directory, routing, WebSocket forwarding, stats fields, reaction pick

## [0.12.12] - 2026-10-08

- Security:
  - dashboard session actions take the acting user only from the signed-in session. The bot used to prefer a user id from the request body, so any signed-in user could act as another member, for example a DJ in the voice channel, and control that session in any server
  - guild settings are only returned to members of that server, and the webhook URL only to members who can manage it. Any signed-in user could previously read the settings of any server by its id, including the webhook URL
  - the dashboard proxy removes user and role ids from request bodies before forwarding them to the bot
- Tests: covered the ignored body identity, the membership check for settings, the hidden webhook URL and the proxy body filter

## [0.12.11] - 2026-10-07

- Security:
  - updated the dashboard to Next.js 16.4.0, which closes the advisories up to 16.3.8, among them remote code execution in `next/og`, SSRF in image optimization and cache poisoning of static pages. The dashboard does not use `next/og`
  - updated `sharp` to 0.35.5 for the bundled librsvg fix and `postcss` to 8.5.29, which pulls in `source-map-js` 1.2.2
  - updated `fast-copy` to 4.1.2 in the bot, used through `pino-pretty`

## [0.12.10] - 2026-10-07

- Fixes:
  - skipping a track while it is still starting moves on to the next one instead of playing the skipped track again, and `stop` during startup no longer restarts the track. Errors from the torn down stream used to count as a failed start, which also posted an error in the channel and counted a failure against the mirror source
  - SoundCloud tracks from the play-dl fallback keep their title, artist, permalink and duration. They used to show up as "SoundCloud track" without an artist, linked to the API address, and a three hour mix was listed as ten seconds. A fallback track without a permalink no longer adds an empty entry to the queue
  - a SoundCloud playlist whose track fetch stalls inside play-dl is loaded with the tracks fetched so far after 20 seconds instead of waiting forever
  - a SoundCloud transcoding entry without a usable lookup URL is skipped and the next format is tried
  - the NodeLink load cache key is built with an escaped separator instead of a raw NUL byte, which made git treat `nodeLinkMethods.ts` as a binary file
- Code quality:
  - each `MusicPlayer` method file describes its methods in an interface that the compiler checks the implementation against. The hand-written `declare` members and the index signature on the class are gone, including several declarations whose signatures no longer matched the code
  - the provider clients call the player through a typed reference instead of casting it
  - removed leftover stubs of the local Spotify, Tidal, Apple Music and Amazon Music resolvers
  - helpers for reading untyped payloads are shared in `src/utils/unknownData.ts`
- Tests: covered the startup abort on skip and stop, the play-dl SoundCloud fallback mapping, the stalled playlist fetch, the transcoding fallback, the timeout helper and the payload helpers

## [0.12.9] - 2026-10-04

- Fixes:
  - a 24/7 session whose voice reconnect runs out of attempts stays in place and tries again every five minutes. It used to be destroyed, which also removed its 24/7 binding and its saved queue, so a longer Fluxer outage could silently drop every 24/7 channel until someone set them up again. Sessions in a channel that is gone or no longer accessible are still closed
- Tests: covered the retry for 24/7 sessions, the permanent failure case and cancelling the retry on destroy

## [0.12.8] - 2026-10-04

- Fixes:
  - radio and other live streams recover when the station drops the connection or stops sending. ffmpeg reconnects on resets and read stalls, and if the stream ends anyway the bot restarts it after a short delay, up to five times in ten minutes. A dropped station used to stop for good, leaving a 24/7 channel silent until someone started it again
  - two sessions in the same server each edit their own now playing message. They used to overwrite each other's reference, so a looping track posted a fresh message on almost every repeat
  - during a Fluxer gateway outage, voice sessions wait for the gateway and rejoin once it is ready instead of giving up after about 30 seconds and closing the session
  - while the gateway is still reconnecting, the process no longer exits after three minutes. It waits up to `GATEWAY_OUTAGE_EXIT_AFTER_MS`, since a restart cannot reach an unreachable gateway either and only drops sessions
- Diagnostics: the reason a live stream ended is logged with the last ffmpeg output
- Configuration: added `GATEWAY_OUTAGE_EXIT_AFTER_MS`, 30 minutes by default
- Tests: covered the live reconnect options, restart backoff and limit, per session now playing messages, voice reconnects across a gateway outage and the outage exit threshold

## [0.12.7] - 2026-10-03

- Fixes:
  - a NodeLink stream that stops delivering audio is torn down after 12 seconds and resumed through the regular recovery. A NodeLink worker that crashed mid-track used to leave the stream open without data, so the channel went silent for about five minutes while `np` kept counting
  - early-close recovery resumes from the audio that actually arrived instead of from the playback clock, which kept running during a stall and made the resumed track skip the part nobody heard
  - recovery attempts are counted per ten-minute window instead of per track, so a long mix or podcast survives several unrelated stream failures while a failure loop still stops after two attempts
- Diagnostics: pipeline stream errors log their underlying cause, and a stall logs how much audio had been received
- Tests: covered the stall watchdog, pausing during a stall, the received-audio resume position and the recovery window

## [0.12.6] - 2026-09-29

- Fixes:
  - with `NODELINK_ROUTING_MODE=all`, YouTube playback stays on NodeLink as well. A failed NodeLink stream used to drop to a local yt-dlp pipeline, which a blocked host turns into `pipe:0: Invalid data found when processing input` in the channel. It is now retried once through NodeLink and then mirrored to another source through NodeLink
  - a YouTube track stored without a NodeLink reference, such as a favorite or a saved playlist entry, is resolved through NodeLink before it plays instead of going to yt-dlp
  - in `all` mode, early-close recovery keeps the NodeLink track, queued YouTube tracks are no longer prefetched through yt-dlp and the mirror search no longer falls back to a local YouTube search
  - a NodeLink error reaches the channel as its message rather than as the raw JSON body
- Tests: covered the NodeLink retry and mirror for YouTube, the re-resolution of stored tracks, the prefetch and mirror guards, recovery in `all` mode and the error message extraction

## [0.12.5] - 2026-09-28

- Fixes:
  - every voice connection now carries the `connection_id` Fluxer assigns to it. Before, leaving or giving up on one voice channel sent a guild-wide leave and threw the bot out of every other channel it was playing in on that server, and each deaf-state update opened an additional connection instead of updating the existing one
  - a voice grant is only taken by the session whose channel it belongs to, so two sessions connecting in the same guild at once cannot swap grants
  - `seek` understands `1h`, `60m`, `90s` and combinations such as `1h30m`. Units used to be dropped, so `1h` jumped to the first second, and input like `12abc` is rejected instead of being read as 12
- Deployment: the bundled NodeLink runs with its admission limits lifted, since the bot talks to it from a single address and holds one connection per playing session
- Tests: covered connection ids on join and leave, grant matching by channel, sibling sessions surviving a destroy and the seek formats

## [0.12.4] - 2026-09-23

- Fixes:
  - a voice endpoint that already carries a scheme is rewritten instead of prefixed. An instance answering with `https://host/livekit` turned into `wss://https://host/livekit`, so the bot tried to resolve a host literally named `https`, and once that was forced to resolve it met a certificate issued for a different name. Instances that answer with a bare host were never affected
- Tests: covered the rewrite for http, https, ws, wss, bare hosts and host:port

## [0.12.3] - 2026-09-19

- Fixes:
  - persistent voice sessions are restored once the guild stream after a gateway ready has settled, instead of immediately, where the first guild in the queue ran into a connect timeout because its voice state did not exist yet
  - a join that never left the bot because the gateway socket was closed fails right away and says so, rather than waiting out the voice server timeout and blaming the voice server
- Diagnostics: a voice server timeout now logs the socket state, the session presence and the time actually waited

## [0.12.2] - 2026-09-17

- Audio:
  - default outbound bitrate is back at 192 kbps, where it sat before the sharding work cut it to 128. Tunable with `VOICE_MAX_BITRATE`

## [0.12.1] - 2026-09-16

- Fixes:
  - the track title in a now playing embed carries the link to the source, instead of the heading above it
- Tests: covered the linked title and the fallback for a track without a url

## [0.12.0] - 2026-09-16

- Changes:
  - `now` states when the current track runs out and `queue` states when the whole queue does, both as a live timestamp that stays right while the message sits in the channel
  - a scrobble, a Last.fm registration date, a DJ handoff expiry and an audio diagnostics snapshot carry a timestamp the client renders in the reader's own locale instead of a raw ISO string
  - a track link no longer pulls a link preview into the channel
  - replies without embeds keep their fields and their footer, which were dropped before, and a warning or an error is marked as such
  - the bullet separator gave way to a pipe, page counters and totals are no longer bold
- Tests: covered the markdown helpers, the plain-text rendering and the changed queue and radio output

## [0.11.14] - 2026-09-15

- Changes:
  - a listener who is deafened no longer collects listening time, so nothing is scrobbled for a track they could not hear. Server-side and self-chosen deafening count the same, and time collected before going deaf is kept rather than discarded

## [0.11.13] - 2026-09-14

- Fixes:
  - `eval` reads the raw argument text and strips a surrounding code fence, so pasted code keeps its line breaks and survives the chat client's markdown handling

## [0.11.12] - 2026-09-14

- Fixes:
  - a silent voice server is given up on after 8 seconds per attempt instead of 15, so a failed join reports back in about half the time. Tunable with `VOICE_CONNECT_TIMEOUT_MS`
  - a command that is blocked by another one now names the likely reason instead of only stating that something is running

## [0.11.11] - 2026-09-14

- Fixes:
  - a volume change applies to the running track instead of restarting it
  - a voice handshake releases the previous voice state first, so a rejoin no longer fails until the next attempt
  - a voice server that does not answer in time says so instead of reporting a generic failure
- Audio:
  - NodeLink levels every track to about -14 LUFS, so loud and quiet masters arrive at a comparable volume. Set `NODELINK_PLAYBACK_AUDIO_LOUDNESSNORMALIZER=false` to hear sources untouched
  - default outbound bitrate is 128 kbps
- Performance:
  - remote audio is only received while earrape protection is on. Decoding everyone else in the channel cost roughly a fifth of the process CPU
  - audio reaches the voice track in 40 ms frames, halving the round trips into the native layer and leaving more buffer standing under load
  - `event_loop_delay_p50_ms`, `event_loop_delay_p99_ms` and `event_loop_delay_max_ms` expose a stalled event loop, which is what choppy playback looks like from the inside
- Sharding:
  - `SHARD_COUNT` and `SHARD_ID` split the guilds across several bot processes, each with its own gateway connection. A guild always maps to the same shard. The compose file ships a second shard under the `sharded` profile

## [0.11.10] - 2026-09-13

- Fixes:
  - a link to an unsupported site now says so instead of being queued as a live stream. Both probes already recognised the page as something other than audio, but the result was discarded and the address was handed to the player anyway, which reported a raw transport error mid-playback. Stations that answer probes oddly are still accepted, since only a positively identified web page is refused

## [0.11.9] - 2026-09-13

- Fixes:
  - a command that has to join a voice channel now retries when the voice handshake times out. Restoring a session after a restart already got three attempts, while a play or join typed by a listener got exactly one and failed with a generic error

## [0.11.8] - 2026-09-13

- Fixes:
  - volume changes during a track now land where they were asked to. When the stream itself already carried a volume, the correction applied on top was capped at the listener-facing maximum instead of the reachable gain, so from a quiet stream every setting above a certain point produced the same loudness: asking for 20 sounded the same as asking for 100, and both were louder than before
  - a change the running stream cannot reach by correction alone now restarts the stream instead of silently settling for the loudest value it could manage

## [0.11.7] - 2026-09-13

- Fixes:
  - spaced out the retries when restoring a voice session after a restart. All three attempts were made within half a second of each other, so a gateway that was briefly slow, which is exactly what the timeout means, was met with the same congestion every time and the session was given up on

## [0.11.6] - 2026-09-13

- Fixes:
  - gave a pasted link its own time budget. Lowering the request timeout to keep the mirror chain short also applied to playlists and albums, which legitimately take longer, so a playlist could be cut off with "the operation was aborted due to timeout". Searches keep the short budget, links get `NODELINK_LINK_TIMEOUT_MS`

## [0.11.5] - 2026-09-13

- Fixes:
  - a track that was already mirrored onto YouTube may now keep looking when playback fails there. Previously any YouTube address ended the search, so a Spotify song that had been mirrored died on YouTube instead of falling back to another source. A YouTube link a listener asked for is still never swapped for a different recording
  - the YouTube bot check now names the remedies that actually apply. It used to recommend updating yt-dlp, which does not help because the check follows the host, not the client version

## [0.11.4] - 2026-09-13

- Fixes:
  - released the gateway voice state when joining a channel fails. After a timed out or incomplete voice server handshake the bot still counted as joining, so every retry asked to join a channel it was already in and timed out again. Playback stayed broken for that guild until the state was cleared some other way

## [0.11.3] - 2026-09-12

- Fixes:
  - lined the dashboard playback position up with what listeners actually hear. It was measured from the moment audio entered the voice buffer, so it ran roughly half a second ahead, and it was rounded to whole seconds, which added up to another second of error. Synced lyrics therefore moved to the next line early
  - the position is now reported with sub-second precision and compensated for the current buffer depth

## [0.11.2] - 2026-09-12

- Changes:
  - named the media host in the log when a voice connection fails, and explained the cause when it cannot be resolved. The underlying engine only reported "failed to lookup address information" without saying which name it tried, which left the actual problem invisible
- Documentation:
  - described why voice can fail on a self-hosted Fluxer instance even though the gateway and REST checks pass: the media address is handed out by the instance, so it has to be resolvable from inside the bot container

## [0.11.1] - 2026-09-12

- Added:
  - `DASHBOARD_WS_URL` points the browser at the live connection directly. It is read at runtime, so self-hosted setups can change it without rebuilding the image, which the `NEXT_PUBLIC_*` variables require
- Documentation:
  - documented that a reverse proxy has to forward `/ws` to the bot API port while everything else goes to the dashboard, with Caddy and nginx examples. Forwarding the whole hostname to the dashboard leaves the page working but without a session, so the player stays on "Bring Vinto here" and the browser reports that it cannot connect to `wss://<host>/ws`

## [0.11.0] - 2026-09-12

- Fixes:
  - stopped the dashboard from retrying a rejected OAuth refresh token on every single request. A session whose refresh token was no longer accepted kept its cookie, so each incoming request produced another token call; combined with the live polling this sent hundreds of rejected requests per hour. A refusal now ends the session, a server-side outage is retried on a cooldown instead
  - kept the rotated refresh token when the profile lookup after a successful refresh fails. The new token used to be discarded and the already consumed one retried, which could never succeed
  - capped the mirror search at 20 seconds in total. Sources are tried in sequence, so a per-request timeout multiplied by the number of sources: five stalling sources could keep a play command waiting for minutes
- Changes:
  - lowered the default NodeLink request timeout to 8 seconds and documented that it multiplies across the mirror chain
  - relaxed the dashboard voice-channel poll from 2.5 to 6 seconds

## [0.10.4] - 2026-08-31

- Fixes:
  - stopped the dashboard from opening a second live connection when a reconnect happened while the previous one was still fetching its ticket. The stale attempt overwrote the new socket, which the browser reported as "WebSocket is closed before the connection is established"

## [0.10.3] - 2026-08-30

- Fixes:
  - stopped the voice buffer from running dry between refills. Once the playout queue passed its target the pump waited for the entire queue to finish, so the buffer sawtoothed between 600 ms and nothing and dropped audio whenever a refill arrived late. It now waits only for the excess and keeps roughly half a second in reserve
- Performance:
  - made the spectrum analyzer 4.4 times cheaper by precomputing the FFT twiddle factors and filling its ring buffer with native copies instead of reading every sample individually

## [0.10.2] - 2026-08-30

- Fixes:
  - sent users to the site they came from after signing in. Behind a reverse proxy the OAuth callback built its redirect from the internal request host, which dropped the browser on the container hostname

## [0.10.1] - 2026-08-30

- Security:
  - moved the dashboard API secret behind the Next.js server. The browser now calls the dashboard, which attaches the secret and the signed-in user id from the session cookie, so the secret is no longer part of the client bundle
  - replaced the shared secret on the WebSocket with short-lived signed tickets. The user id comes from the ticket instead of a client field, so a connection can no longer act on behalf of another member
  - stopped falling back to client-supplied role ids when role resolution fails
- Fixes:
  - pointed the dashboard container at the bot API over the container network, which the browser-facing address never reached
  - removed the design playground routes

## [0.10.0] - 2026-08-30

- Dashboard:
  - added a web dashboard for Fluxer sign-in, with permission-aware playback, search, queue reordering by drag and drop, and CSV export
  - grouped favorites, playlists, radio stations, queue templates, history, lyrics, recaps and taste insights into focused views
  - added a profile view behind the header avatar with reputation, taste, favorites including rename and remove, and the full Last.fm block for connecting an account, scrobbling preferences, love controls, recent tracks and weekly charts
  - added library management for guild playlists, queue templates and custom radio stations
  - added time-synced lyrics that follow playback line by line and let you jump to any line, with a plain-text fallback marked as untimed
  - added a live spectrum visualizer fed from the outbound audio, active only while a dashboard client is watching
  - added vote skip, temporary DJ handoff and a party battle shared with the bot command
  - added a command palette on Cmd+K, keyboard shortcuts for pause and seek, and a mobile layout with sticky transport controls
  - tinted the ambient glow and visualizer with the dominant colour of the current cover art
  - showed who is listening as a live avatar row, and top requesters with names and avatars in insights
  - showed listeners the transport dimmed and inert rather than hidden, so the player does not look broken without DJ access
- Audio:
  - applied filter, equalizer, tempo and pitch to the running stream instead of restarting the track, which also stops non-seekable tracks from jumping back to the start
  - moved tempo, pitch, nightcore and vaporwave into the live audio processor, so they also take effect on the NodeLink backend, which never passes through ffmpeg
  - rebuilt karaoke around a mid/side split that drops only the vocal band and keeps both channels in phase, instead of cancelling mono material into silence
  - pre-attenuated each filter program by its maximum boost and added a peak limiter before quantization, so bassboost, equalizer boosts and volume above 100 percent no longer clip
- Architecture:
  - added an authenticated dashboard API with permission-checked WebSocket actions and a hub endpoint
  - moved party battle state into a shared service used by commands and the dashboard
  - exposed the outbound voice buffer depth as a metric
- Fixes:
  - stopped mirroring every unstreamable track to YouTube: the search only ever tried `ytsearch` and `ytmsearch`, so Spotify tracks landed on YouTube even where Deezer had the song. It now walks `NODELINK_MIRROR_SEARCH_ORDER`, defaulting to Deezer, Tidal, SoundCloud and only then YouTube
  - kept trying further mirrors when one fails to stream, remembering which sources are spent, instead of giving up after a single attempt
  - paused a mirror source for ten minutes after three consecutive failures, so an expired credential does not cost a failed round trip on every track
  - stopped gating the whole mirror path on YouTube being enabled
  - capped and expired the guild name, channel name and member profile caches, which grew without bound and never picked up renames
  - stopped suggesting port 3000 for a host-published NodeLink, which the dashboard already occupies
- Tests:
  - covered dashboard payloads, actions and access control, party state, the audio processor, the spectrum analyzer, mirror ordering and synced lyrics

## [0.9.2] - 2026-08-29

- Fixes:
  - played tracks to the end instead of cutting the last second, which happened because a track was closed when the source stream ran dry rather than when its audio had been heard, and the following `clearQueue` threw away everything the pump had already buffered
  - waited for the pump to finish and the audio source to play out before closing a track, bounded by three seconds so a stuck stream cannot stall the queue
  - kept skips and seeks immediate, where discarding the buffer is the point
- Tests:
  - covered the drain order on track end, the skip and seek exemptions, the timeout, and adapters without drain support

## [0.9.1] - 2026-08-29

- Reliability:
  - rejoined the voice channel on an unexpected LiveKit room disconnect, with exponential backoff over five attempts, instead of logging the drop and sitting out the rest of the session
  - closed the stale audio source before a rejoin, since `_ensureAudioTrack` reuses an existing track and would otherwise publish into the dead room
  - destroyed the session once the rejoin attempts are exhausted, so nothing lingers as a connectionless zombie
  - left a deliberate disconnect untouched, which detaches the room listener before tearing down, and ignored disconnect events coming from a room that is no longer the active one
- Fixes:
  - treated `AudioSource is closed` as a recoverable capture error, the message `@livekit/rtc-node` throws when a frame is still in flight while the source is torn down, which previously fell through to a plain error log and left the track stalled
  - skipped the capture retry loop for a closed source, where retrying can never succeed, rather than burning twelve attempts before giving up
- Tests:
  - covered the rejoin path, the retry limit, stale room events, the opt-out, and both capture error classes

## [0.9.0] - 2026-08-27

- Fixes:
  - showed the play count in every render of `stats` rather than only the last one, which waits for the user count across every guild and can take minutes
  - fell back to the top tracks of the seed artist when last.fm knows no similar tracks, which is a real gap in their data for songs like Ich + Ich - Pflaster and used to end the autoplay chain
  - normalised the track identity before comparing, so a suggestion that only adds a featuring credit is recognised as already played instead of looping two tracks forever
  - removed a stray null byte that had crept into the track metadata source
  - seeded the next autoplay suggestion from what last.fm proposed rather than from the track the search actually returned, so one imprecise match no longer ends the chain
  - stopped autoplay once the voice channel is empty, otherwise it kept the session alive forever because the idle timer only fires while nothing is playing
  - verified autoplay suggestions against the requested artist and title, so a remix by an unrelated artist is no longer accepted as the recommended track
  - ranked autoplay search results by how well the artist matches instead of gating on it, so a different act is preferred away but still used when nothing closer exists
  - kept the last.fm ranking when picking an autoplay track and capped the whole lookup round at three seconds, instead of waiting for the slowest search
  - kept the player binding when autoplay resolves candidates, without it every lookup threw before it started
  - resolved autoplay candidates in one concurrent round instead of up to eight sequential lookups, which left a long silence between tracks
  - compared autoplay candidates against artist and title, so recently played tracks are actually skipped instead of coming back
  - stopped `fmplay` from queueing the track the bot is already playing, which it had reported to Last.fm as now playing moments earlier
  - stopped double applying the volume when a NodeLink stream failed and playback fell back to the local pipeline, which left the bot silently at full volume and made a later volume change clip
- Last.fm:
  - everyone listening in a voice channel can now scrobble what plays there to their own profile, opt-in per user with `lastfm connect`, no server-wide switch involved
  - session keys are stored encrypted with AES-256-GCM and the feature refuses to start without `LASTFM_ENCRYPTION_KEY` instead of falling back to plain text
  - listening time is tracked per user on a 15 second ticker, so people joining mid-track are credited from the moment they join and people leaving stop counting
  - a track counts once it runs past half its length or four minutes, matching the Last.fm rules, and live streams, radio and previews are never submitted
  - now playing is pushed at track start and for anyone joining later, and the now playing embed shows how many listeners it is scrobbling for
  - failed submissions land in a retry queue with a five minute flush loop, an expired session key unlinks the account and says so once
  - added `lastfm profile`, `recent`, `top`, `compare`, `blend`, `leaderboard`, `status`, `on` and `off`, plus `fmplay`, `love` and `unlove`
  - `blend` builds a queue from the top artists of everyone currently in the voice channel
  - milestone and streak notices go to the session log channel
- Features:
  - counted every track appended to the guild history in a field that trimming cannot reach, so the all-time play count survives the 200 entry cap, and showed it in `stats`
  - recorded a finished track as a play signal, which the user profile schema always supported but nothing ever sent, leaving every reputation and play stat at zero
  - added a guild-scoped `autoplay` command that keeps playback going with Last.fm recommendations when the queue runs out
- Configuration:
  - added `LASTFM_ENABLED`, `LASTFM_API_KEY`, `LASTFM_API_SECRET`, `LASTFM_ENCRYPTION_KEY`, `LASTFM_REQUEST_TIMEOUT_MS`, `LASTFM_SCROBBLE_MIN_SECONDS` and `LASTFM_AUTOPLAY_DEFAULT_ENABLED`
  - added the `lastfm_scrobbles_total`, `lastfm_scrobble_failures_total`, `lastfm_now_playing_total` and `lastfm_accounts_linked` metrics
- Performance:
  - stopped decoding incoming voice audio when earrape protection is off, which opened an opus decoder per participant in every channel and threw the result away frame by frame
  - protection switched on at runtime now also starts watching participants that were already connected
  - handed playback volume to NodeLink instead of scaling every PCM sample in the bot process, which spawned a per-session audio processor as soon as volume differed from 100
  - the local processor now only runs for filter and equaliser presets, and applies volume relative to what the stream already did
- Removals:
  - deleted the local Spotify, Tidal, Apple Music, Amazon, Bandcamp, Audiomack, Mixcloud, and JioSaavn resolvers, roughly 2.900 lines that duplicated what NodeLink already does better
  - links from those services now always go to NodeLink, in every routing mode, and fail with a clear message when NodeLink is unavailable instead of silently taking a weaker path
- Configuration:
  - dropped regional catalogues from the NodeLink mirror source list, since they answer almost any query with something and turned a missing track into an unrelated song in another language
  - documented `NODELINK_SOURCES_TIDAL_HIFIAPIS`, without which every Tidal track is mirrored instead of streamed directly
- Fixes:
  - verified every mirror candidate against the requested title, artist, duration, and ISRC instead of taking the first search hit, so Tidal and Apple Music links no longer play unrelated songs
  - stopped trusting ISRC search hits blindly, because search backends treat an ISRC as plain text and return arbitrary results for it
  - handed Tidal, Apple Music, and Spotify links back to NodeLink now that it verifies its own mirrors, removing the temporary local detour and one resolution round trip per track
  - added a credential-free Spotify metadata fallback via oEmbed and page tags so Spotify track links resolve even when the API is unavailable or rate limited
  - skipped the direct Deezer mirror path in `NODELINK_ROUTING_MODE=all` so mirrored tracks keep a NodeLink encoded track and stay playable
  - mirrored Spotify playlist, album, and artist tracks concurrently instead of one after another, matching the Tidal and Apple Music resolvers
  - fell back to NodeLink when local resolution of a Tidal, Apple Music, or Spotify link fails, so algorithmic Spotify playlists that the public API returns 404 for keep working
  - stopped issuing ISRC mirror lookups after the configured search backend returned nothing five times in a row, since not every backend indexes ISRCs
  - logged an empty mirror search result at debug level instead of warning about discarded candidates that never existed
- Tests:
  - covered the Last.fm encryption round trip, tampered payloads and wrong keys
  - covered the api signature, error code mapping, and that auth failures are not retried while rate limits are
  - covered artist and title extraction from noisy video titles
  - covered the scrobble rules, mid-track joins, paused accounts, seek restarts, expired session keys and the retry queue
  - covered the two-step connect flow, the leaderboard, `fmplay`, `love` and `autoplay`
  - added coverage that unrelated mirror candidates are rejected instead of queued
  - added coverage that Tidal and Spotify track links bypass NodeLink URL resolution in `all` mode while still streaming through NodeLink
  - added coverage that Spotify albums keep using NodeLink without bot-side Spotify credentials

## [0.8.0] - 2026-04-29

- Features:
  - added `favname <index> <alias>` so users can assign custom names to favorites
  - allowed `favplay` to resolve favorites by alias in addition to index
  - displayed favorite aliases in `favs` output to reduce ambiguity for large favorite lists
- Tests:
  - added command coverage for alias rename, alias display, and alias-based playback
  - added store coverage for alias lookup and duplicate-alias validation

## [0.7.1] - 2026-04-29

- Fixes:
  - stopped rebinding session text channels on non-play commands so music logs no longer jump to the last command channel
  - bound session log channels explicitly in the `play` flow to keep per-session logging stable across multiple voice sessions in one guild
  - removed library preview-path channel rebinds that unintentionally shifted active playback logs
- Tests:
  - added coverage that `CommandRouter` does not rebind text channels for non-play commands
  - updated join/session-connect expectations for the new non-rebinding behavior
  - asserted that `play` still performs the intended text-channel bind

## [0.7.0] - 2026-04-26

- Features:
  - added a guild-scoped `earrape` config command to enable or disable automatic earrape protection
  - monitored remote livekit audio tracks and disconnected participants that hit repeated peak thresholds
  - switched bot voice join behavior to `self_deaf=false` while earrape protection is enabled and kept default deaf joins otherwise
- Tests:
  - added coverage for the new `earrape` command behavior and settings rendering
  - added unit tests for peak detection cadence, cooldown handling, and voice state toggling
  - covered the REST member voice-disconnect endpoint wrapper and session-level enforcement flow

## [0.6.5] - 2026-04-20

- Features:
  - routed source resolution and PCM playback through NodeLink when the backend is enabled
  - kept Fluxer voice output in the bot while using NodeLink as the source and stream resolver
- Operations:
  - added NodeLink runtime configuration and a Docker Compose sidecar with `loadStream` enabled
- Tests:
  - covered NodeLink config parsing, track mapping, hard-cutover resolution, and playback startup

## [0.6.4] - 2026-04-20

- Features:
  - resolved Apple Music tracks, albums, playlists, and artist top songs through Catalog metadata before mirroring playback
  - used Apple Music ISRC metadata to improve YouTube mirror matching before falling back to text search
- Operations:
  - added Apple Music Catalog token, auto-token, and market configuration passthrough
- Tests:
  - covered Apple Music Catalog track ISRC matching, playlist resolution, and config parsing

## [0.6.3] - 2026-04-20

- Fixes:
  - loaded full SoundCloud playlists when the direct API returns only a small preview
  - preserved configured playlist limits through SoundCloud, Deezer, and Spotify guess resolvers
  - acknowledged Fluxer gateway dispatch sequences during startup bursts to prevent ack-backpressure disconnects
  - reconnected after Fluxer gateway ack-backpressure close code 4013 instead of treating it as fatal
- Operations:
  - passed gateway intent, gateway presence, and playlist limit env vars through Docker Compose
- Tests:
  - added regression coverage for truncated SoundCloud set payloads and forwarded playlist limits
  - covered gateway sequence acknowledgements and recoverable ack-backpressure closes

## [0.6.2] - 2026-04-20

- Fixes:
  - disabled gateway presence updates by default to avoid post-ready Fluxer gateway closes
  - logged websocket close reasons for non-recoverable gateway shutdowns
- Docs:
  - documented the `GATEWAY_PRESENCE_ENABLED` runtime flag
- Tests:
  - added coverage for presence flag parsing and gateway close reason logging

## [0.6.1] - 2026-04-14

- Fixes:
  - normalized `play` and `playnext` help usage alternatives without spaced pipes
- Tests:
  - added regression coverage for command help alternative formatting

## [0.6.0] - 2026-04-14

- Features:
  - added targeted `help <command>` output for command usage details
  - added `help <page_number>` support for opening a specific help page
- Docs:
  - updated the README command list with the new help usage
- Tests:
  - added coverage for targeted command help and direct help page selection

## [0.5.8] - 2026-04-13

- Fixes:
  - retried YouTube startup failures that exited before audio output through a cookie-aware yt-dlp URL fallback
  - prevented transient yt-dlp invalid-input startup failures from rapidly draining playlist queues
- Operations:
  - added an optional RSS watchdog so supervisors can restart long-running processes before native memory growth gets too high
  - capped Docker Compose app and MongoDB json-file logs to prevent unbounded disk growth
- Tests:
  - added regression coverage for pre-audio YouTube pipeline fallback after invalid FFmpeg input
  - covered RSS watchdog configuration parsing

## [0.5.7] - 2026-04-07

- Fixes:
  - applied live volume changes without restarting the active track when the stream started at 100% volume
  - avoided unnecessary YouTube seek/restart attempts after `volume` changes, which reduced follow-on yt-dlp startup failures
- Tests:
  - added regression coverage for enabling live volume processing without refreshing the current track

## [0.5.6] - 2026-04-07

- Fixes:
  - paced live HTTP radio streams in realtime so FFmpeg no longer bursts the first seconds of PCM output before settling
  - sent the ICY metadata request header with the trailing CRLF FFmpeg expects during live radio startup
- Tests:
  - added regression coverage for live radio FFmpeg args

## [0.5.5] - 2026-04-06

- Access control:
  - restricted guild radio preset writes so `station save` and `station delete` now require a DJ role or `Manage Server`
  - stopped treating empty DJ-role configuration as implicit write access for guild radio presets
- Tests:
  - added regression coverage for denied preset writes without elevated access
  - added coverage for `Manage Server` fallback when no DJ roles are configured

## [0.5.4] - 2026-04-06

- Security and resolver hardening:
  - tightened URL host validation for YouTube, SoundCloud, Deezer, Spotify, short-link expansion, and direct command parsing so hostile lookalike hosts no longer pass substring checks
  - clamped gateway heartbeat intervals before scheduling timers so malformed remote values cannot keep long-lived timers around indefinitely
  - reordered HTML entity decoding in metadata resolvers and URL normalization so encoded ampersands are decoded last
- Tests:
  - added regression coverage for strict host matching and bounded gateway heartbeat scheduling

## [0.5.3] - 2026-04-06

- Runtime and platform updates:
  - raised the supported Node.js baseline from 20 to 24 for local runtime, CI, and container builds
  - switched Docker build and runtime images to `node:24-bookworm-slim`
  - refreshed README requirements and setup guidance to reflect the Node 24 baseline
- CI and security hardening:
  - expanded CI to run typecheck, build, tests, Docker image validation, and Node runtime compatibility checks
  - added a dedicated security workflow for dependency review, production `pnpm audit`, and CodeQL analysis
  - upgraded the CodeQL workflow to the v4 action series and aligned its JavaScript/TypeScript configuration with supported build modes
- Tests:
  - verified the Node 24 migration with local typecheck, build, and full test-suite passes

## [0.5.2] - 2026-04-06

- Playback and session resilience:
  - improved voice connection session handling, connection checks, room cleanup, and disconnect behavior
  - added PCM input backpressure handling and tracked source-process closure details to surface unexpected terminations
  - hardened playback startup error handling, including yt-dlp cookie management and richer timeout logging
  - added automatic YouTube track recovery after early source closure and retry behavior after startup audio timeouts
  - added prefetched and deferred YouTube metadata/startup handling to reduce startup stalls
  - suppressed restored-session `trackStart` popups so persistent session recovery resumes more quietly
  - reduced session snapshot write interval to 1000ms and improved track management around persisted sessions
- Radio and command UX:
  - added a `radio` command for saving, listing, and starting radio station presets
  - prevented the same radio station from being restarted or queued again while it is already playing or pending
  - improved playback command error handling and track management feedback
- Metrics, tooling, and configuration:
  - added session memory telemetry and heap snapshot support for runtime diagnostics
  - switched the test command to the `run-tests.mjs` runner for more reliable discovery
  - migrated the project package management flow to pnpm and updated related configuration
  - updated documented environment variables and removed deprecated session panel references
- Tests:
  - added regression coverage for voice connection cleanup and disconnect behavior
  - added coverage for session memory telemetry lifecycle counters
  - added recovery coverage for early-ended YouTube tracks

## [0.5.1] - 2026-03-22

- Playlist startup and queue UX:
  - started external playlists and YouTube mixes from the first playable track immediately, then loaded the remaining tracks in the background
  - added fast-path handling for YouTube `RD` / `RDMM` mix links so the visible watch track starts instantly
  - hydrated fast-start mix placeholders with real metadata after playback begins and suppressed placeholder `Now playing` follow-up messages
  - cleaned up queue and now-playing formatting, added clickable `Now Playing` links, moved compact session state to embed footers, and improved minimal-mode text layout
  - added a guild-level `minimalmode` / `minimal` setting for compact text-first responses
- Persistence and recovery:
  - changed active-session snapshot flushing to persist playback progress while audio is running instead of only on command mutations
  - improved restart recovery accuracy so resumed sessions return closer to the last heard position
- Source and mirror support:
  - added Tidal URL support for track, album, playlist, and mix metadata resolution with Deezer-first then YouTube mirroring
  - added Tidal token bootstrap caching, ISRC-aware matching, and concurrent collection resolution for faster large imports
  - added additional metadata mirror sources for Bandcamp, Audiomack, Mixcloud, and JioSaavn URLs
- YouTube reliability:
  - hardened `yt-dlp` startup and metadata resolution with multi-client strategy retries
  - added runtime fallback from `yt-dlp` playback startup to the existing `play-dl` pipeline when needed
  - shortened first-track startup waits for normal YouTube playback so audio starts sooner after lookup completes
- Tooling and CI:
  - fixed Node test discovery to use stable `node --test test` semantics in CI

## [0.5.0] - 2026-03-18

- Session and persistence model:
  - changed playback sessions from guild-wide to voice-channel-scoped so one guild can run multiple independent voice sessions
  - changed 24/7 mode from guild-wide to voice-channel-scoped via voice profiles
  - added compact playback snapshots plus restart recovery for active non-24/7 sessions
  - restored playback state after restart for queue, current track, volume, loop mode, paused state, and seek where supported
  - added stale persistent-channel cleanup when a saved target voice channel no longer exists
- Runtime cleanup:
  - disabled the legacy session panel runtime path
  - added a guild-level limit for concurrent voice-channel sessions
- Access, configuration, and operational behavior:
  - added a guild default volume command and persisted per-guild player volume for new sessions
  - hardened permission management with role-based fallbacks, guild-state caching, and clearer channel-context errors
  - stopped retrying known non-retryable server errors
  - migrated the bot runtime to TypeScript and updated Docker startup to build TypeScript output before launch
  - cached short-link normalization, cached global guild/user counts, and added reaction cleanup after pagination/search picks
  - added unhealthy-exit runtime monitoring, Deezer stream timeout/cache tuning, max-pending-track limits, and periodic ephemeral-state cleanup
- Tests:
  - added regression coverage for multi-session shutdown recovery ordering, snapshot persistence, missing-channel cleanup, and voice-channel-scoped 24/7 behavior

## [0.4.9] - 2026-03-16

- HTTP/radio playback and URL classification hardening:
  - split direct HTTP audio files from live radio streams so `.mp3`-style URLs no longer default to radio handling
  - restored live-radio handling for generic `m3u8`/`m3u`/`pls` inputs, including relative HLS playlist targets and fallback live classification
  - routed generic HTTP media URLs through direct ffmpeg playback instead of `play-dl`
  - simplified live HTTP ffmpeg input flags for wider compatibility with Icecast/Shoutcast/Securenet-style streams
  - enriched startup playback errors with ffmpeg stderr details to make failing URLs diagnosable
- YouTube and seek behavior:
  - changed single YouTube URL and search resolution to prefer `yt-dlp` before `play-dl`
  - switched YouTube seek startup to prefer direct media URLs for more reliable long seeks
  - rejected seek targets at or beyond the known track length instead of failing later during playback startup
- Radio now-playing and progress UX:
  - kept live progress labeling for real radio streams while showing `Unknown` for non-live tracks with missing duration
  - added ffmpeg-based audio sampling for HLS radio links so AudD fallback can work on playlist-style live streams
  - kept radio-only now-playing recognition behavior tied to tracks classified as `radio-stream`
- Runtime defaults and operational stability:
  - reduced default MongoDB pool sizing for smaller deployments
  - added conservative Docker/Node memory defaults for self-hosted runtime stability
  - stopped retrying unsafe REST message sends automatically to avoid duplicate bot messages on client-side timeouts
- Deployment and container tooling:
  - added Coolify compose support and expanded Docker environment handling for yt-dlp client selection, extra arguments, and cookies files
  - switched Docker yt-dlp installation to standalone downloads/curl-based setup for more reliable Linux builds
  - added runtime support for extra yt-dlp arguments and improved Docker playback error messages
- Maintenance:
  - bumped `@sentry/node` to `10.43.0`
- Tests:
  - added regression coverage for HTTP audio vs radio classification, HLS resolver fallback, yt-dlp seek startup, and radio now-playing fallback behavior

## [0.4.8] - 2026-03-10

- Spotify playlist mirroring fix:
  - preserved artist metadata when Spotify tracks are mirrored to YouTube so playlist and album imports use `artist - title` searches instead of title-only lookups
  - normalized Spotify mirror duration handoff to avoid feeding formatted duration labels back through the preview-length fallback path
  - added targeted regression coverage for Spotify playlist collection mirroring

## [0.4.7] - 2026-03-09

- Amazon Music mirroring:
  - added Amazon Music URL detection for track and album links
  - resolved Amazon Music metadata through Amazon's web `config.json` and `legacy/lookup` endpoints before HTML fallback
  - mirrored Amazon tracks to Deezer first with YouTube fallback
  - mirrored Amazon album links to Deezer album-track search so collection links resolve to multiple playable tracks instead of collapsing to one song
  - removed the temporary `song.link` dependency from the Amazon path
- Now playing cleanup:
  - removed the `Source` field from all `now` / `now playing` embeds
  - simplified radio `now` output to focus on detected song, artist, progress, and linked station name
  - restored the radio recognition support footer for live radio embeds only

## [0.4.6] - 2026-03-08

- Radio now-playing recognition and live-stream UX:
  - added radio now-playing detection from ICY metadata with optional AudD fallback via `AUDD_API_TOKEN`
  - upgraded radio `now` output to show the detected live song and recognition source
  - added a subtle support footer on radio recognition embeds because that lookup path has ongoing API cost
  - changed `play` so active radio/live playback is interrupted immediately and the new track or stream starts next instead of waiting in queue
  - normalized live progress labeling from `live/unknown` to `Live`
- Docs and branding refresh:
  - reworked README styling with badges, tables, collapsible setup sections, and project links
  - added repository logo and official website link to the README
  - rewrote self-hosting docs around the expected Fluxer deployment path
  - aligned configuration, architecture, support, contribution, privacy, and terms docs with the current codebase and stored data model

## [0.4.5] - 2026-03-08

- Fluxer guild and presence fixes:
  - fixed global guild pagination to use the correct `after` cursor so bot-wide guild counts continue past the first 200 entries
  - aligned startup and rotating gateway presence handling with Fluxer custom status payloads
  - initialized presence from real guild counts instead of leaving the bot stuck on a placeholder startup status
- Apple Music mirroring:
  - added Apple Music URL detection for song, album, and artist links
  - resolved Apple Music metadata through public lookup/fallback page parsing and mirrored playable results to Deezer or YouTube
  - added targeted regression coverage for Apple Music single-track and collection resolution paths

## [0.4.4] - 2026-03-07

- Spotify URL import and mirroring:
  - added Spotify Web API metadata resolution for track, album, playlist, and artist URLs
  - introduced Spotify mirror selection that prefers Deezer matches when `DEEZER_ARL` is configured, then falls back to YouTube
  - added Spotify-specific track metadata fields and player wiring for mirrored resolution paths
  - documented Spotify credentials and current non-native playback model in README and architecture/config docs
- YouTube seek startup reliability:
  - increased initial playback startup timeout for large seek offsets so long YouTube seeks have more time to produce their first audio chunk
  - added targeted regression coverage for large-offset seek startup timeout behavior
- YouTube single-track metadata fallback:
  - added yt-dlp JSON metadata fallback for single YouTube URL resolution when `play-dl.video_info()` fails
  - preserved the existing `Unknown` fallback only for cases where both resolvers fail
  - added regression coverage for cloud-style single-link resolution failures that still have valid yt-dlp metadata
- Radio stream URL support:
  - added generic live-stream detection for direct `audio/*` responses and simple `m3u`/`pls` radio playlist links
  - resolved radio links into dedicated live tracks and routed playback through direct HTTP ffmpeg streaming instead of `play-dl`
  - marked live radio tracks as non-seekable and added targeted playback/resolver coverage

## [0.4.3] - 2026-03-06

- Project modularity refactor:
  - split `MusicPlayer` into smaller domain modules and reduced the main player file below the 2000-line cap
  - separated player source logic into dedicated Audius, SoundCloud, Deezer, URL resolver, process, and track factory modules
  - introduced explicit source client wrappers so `MusicPlayer` now talks to domain APIs instead of a flat method mix
  - split command helper logic into dedicated formatting, context, access, guild-stats, and search-selection modules
  - extracted router utility and router operation helpers to reduce `commandRouter` size and tighten responsibility boundaries
  - centralized duplicated command response/progress payload helpers in a shared `responseUtils` module
- Maintenance:
  - enforced the rule that no file in `src/` or `test/` exceeds 2000 lines
- Gateway and live processing:
  - improved invalid-session recovery to delay resume/identify retries correctly and clear stale retry timers during shutdown
  - added a live PCM audio processor with runtime volume, EQ, and filter preset transitions for stream-safe audio shaping
- Tests:
  - verified player, command, and config flows after the refactor with targeted regression coverage
  - added live audio processor coverage for runtime volume changes and live-filter preset support detection

## [0.4.2] - 2026-03-06

- Deezer playback parity and reliability:
  - aligned ARL media URL flow closer to lavasrc (`song.getData` token path and first-media-first-source selection)
  - added Deezer session token caching with TTL refresh behavior for fewer gateway roundtrips
  - switched ARL media format requests to configurable `BF_CBC_STRIPE` format lists (`DEEZER_TRACK_FORMATS`, default `MP3_128,MP3_64`)
  - improved cookie handling compatibility for fetch runtimes that only expose a single `set-cookie` header accessor
- Queue-end and idle-disconnect fixes:
  - fixed queue-empty handling so stale stream-tail state no longer blocks idle timeout scheduling
  - added explicit voice stream stop on queue end/reset paths to avoid lingering stream state
  - ensured queue-end idle timeout can disconnect after configured inactivity even when listeners remain in voice
- YouTube resolver hardening:
  - improved playlist URL normalization for `music.youtube.com`, HTML-escaped query strings, and radio (`RD...`) playlist links
  - added fallback inference from radio playlist IDs to watch URLs when playlist resolvers fail
  - added Windows launcher fallback for yt-dlp via `py -m yt_dlp` when `yt-dlp` binary is not on PATH
- Search defaults:
  - restored Deezer-first text search priority (with YouTube fallback) for standard query resolution
- Tests:
  - added coverage for Deezer parity behavior, queue-empty voice-stop/idle-timeout behavior, and YouTube playlist fallback resolution paths

## [0.4.1] - 2026-03-05

- Queue/session flow fixes:
  - improved session validation and track display handling during command routing
  - prevented `queueEmpty` announcements while playback is still active
  - restored YouTube search priority in the affected fallback path
- Lyrics matching reliability:
  - improved `lyrics` fallback to use `artist - title` for the current track instead of title-only lookups
  - added artist metadata propagation for YouTube and stored tracks so lyrics requests have better context
  - changed LRCLIB selection from first-hit to best-match scoring (artist/title/query similarity)
  - kept provider fallback behavior (`lrclib.net` -> `lyrics.ovh`) when no strong LRCLIB match exists
- Tests:
  - added `lyricsService` tests for ranking behavior and provider fallback
  - added command test coverage for `lyrics` fallback query composition

## [0.4.0] - 2026-03-05

- Player source pipeline and resolver updates:
  - added direct playback pipelines for Deezer, Audius, and SoundCloud tracks
  - switched text search resolution to Deezer-first (when ARL/direct path is configured), then YouTube fallback
  - disabled Spotify URL fallback resolution and return `Spotify support is coming soon.`
  - added provider-focused tests for Deezer direct/search behavior, Audius direct playback path, and SoundCloud direct playback path
- Voice/session stability and diagnostics:
  - added configurable voice publish bitrate (`VOICE_MAX_BITRATE`) and richer voice/pump transport diagnostics
  - added opt-in periodic playback diagnostics (`PLAYBACK_DIAGNOSTICS_ENABLED`, `PLAYBACK_DIAGNOSTICS_INTERVAL_MS`)
  - fixed idle-timeout race condition where stale timers from replaced sessions could destroy active sessions
  - documented new runtime/media environment options, including optional `DEEZER_ARL`
- Bot reply media UX:
  - added optional embed thumbnail/image options in responder and router reply plumbing
  - now includes track thumbnails in `play`, `playnext`, `pick`, and automatic `Now playing` responses
- Deezer playback stability and diagnostics:
  - optimized Deezer stripe decryption transform to reduce buffer churn and CPU spikes
  - added Deezer encrypted stream resume/retry with byte-range reconnect support
  - improved voice pump buffering with adaptive target queue and startup prefill
  - added short concealment-frame handling for micro-gaps to reduce audible stalls
  - added owner-only diagnostics command `diag` with snapshot and full-track summary modes
- Docs refresh:
  - aligned README/architecture/privacy/terms wording with current bot behavior and naming
  - documented current Spotify status (`Spotify support is coming soon.`)

## [0.3.0] - 2026-03-04

- Bot command and playback UX improvements:
  - removed autoplay command/settings and deleted remaining autoplay playback logic
  - added reaction-based `search` picking (`1️⃣`-`🔟`) while keeping `pick` compatibility
  - added full-page reaction pagination support for long command outputs (`queue`, `history`, playlists, templates, charts, lyrics)
  - fixed guild recap sweep to iterate all guild pages instead of only the first page
- Rich media and panel updates:
  - added thumbnail propagation from resolver sources through storage and embeds
  - updated `now` and session panel embeds to use track thumbnails/images when available
  - set a default gateway presence/activity at startup and on resume
- Configuration and platform hardening:
  - added gateway-only mode, configurable gateway intents, and MongoDB health checks
  - improved session idle management and permission handling with REST role fallback tests
  - hardened REST client rate-limit behavior and member-count handling
- Maintenance:
  - bumped `@livekit/rtc-node`, `mongodb`, `dotenv`, and `@sentry/node`
  - refreshed README badges/funding metadata and streamlined feature overview
- Tests:
  - updated config permission/config store tests after autoplay removal
  - added thumbnail pipeline coverage

## [0.2.0] - 2026-02-25

- Initial bot foundation:
  - shipped the first production-ready Fluxer music bot runtime with core playback, queue, and session management
  - improved help output, enforced config permissions, and enhanced command replies with message references and cleaner payloads
  - added guild features, user profile commands, global guild/user counting, ping latency measurement, and improved heartbeat handling
  - hardened cold-start voice channel detection, YouTube fallback handling with yt-dlp cookies, seek/logging behavior, and YouTube Music URL normalization
  - added proxy environment sanitization and API connectivity verification for safer deployment defaults
- Repository governance and release hardening:
  - improved README and architecture/configuration docs
  - added contribution and security policies
  - added code of conduct and support guidance
  - added GitHub issue/PR templates, CI workflow, and Dependabot config
- Licensing update:
  - replaced MIT with a private-use-only source-available license
  - clarified licensing model in project metadata and documentation
- Tests:
  - updated help command test for paginated embed behavior

