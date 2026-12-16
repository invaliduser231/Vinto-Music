# Privacy Policy

Last updated: December 16, 2026

This file describes what the code stores by default. The hosted Vinto bot is covered by the
privacy policy at https://vinto.music/legal/privacy/.

## Data We Process

The bot reacts to commands and events. It does not store message content, voice audio or
uploaded files.

- Guild configuration:
  - command prefix, language and playback settings (dedupe, 24/7, vote-skip)
  - DJ role ids and allowed music channels
  - optional channels for music logs, recaps and session panels
  - optional music webhook target URL
- Music data:
  - guild playlists, user favorites, guild playback history and queue templates
  - requester ids attached to saved tracks and history entries
  - per-user taste terms and per-guild reputation counters (plays, skips, favorites)
  - a play log of finished tracks for `charts` and `wrapped`
- Linked accounts, only after a user connects them:
  - Last.fm and Libre.fm session keys and ListenBrainz user tokens, stored encrypted
  - failed scrobbles waiting for a retry
- Votes, when FluxerList vote rewards are enabled: ids of users who voted
- Analytics, when `ANALYTICS_ENABLED=1`: commands, session ends, playback errors, guild joins and
  leaves and system samples. User ids are replaced by a keyed hash, and without
  `ANALYTICS_HASH_SECRET` no user reference is kept.
- Runtime data: structured logs, optional metrics and optional error traces (Sentry)

## How Data Is Used

Data is used only to operate the bot:

- execute commands and persist library features
- enforce configured permissions and rules
- scrobble to the services a user linked
- generate recaps, charts and personal stats
- monitor uptime and failures

## Data Retention

- Playlists, favorites, history, settings and linked accounts stay until they are removed by
  command or deleted by the operator.
- The play log is kept for `PLAY_LOG_RETENTION_DAYS` (default 400).
- Analytics events and hourly system data are kept for `ANALYTICS_RETENTION_DAYS` (default 400),
  per minute samples for `ANALYTICS_SAMPLE_RETENTION_DAYS` (default 14).

## Data Sharing

No data is sold. Data is processed by the infrastructure providers the operator uses (hosting,
database, monitoring). Scrobbles go to Last.fm, Libre.fm or ListenBrainz only for users who linked
an account there. The guild count and the command list are posted to bot lists when the operator
enables it.

## Security

The operator is responsible for securing MongoDB access, bot token handling, and host security.

## Operator Responsibility

If you self-host this bot, you are the data controller/operator for your deployment. You are responsible for:

- choosing what infrastructure providers are used
- protecting secrets, database access, and monitoring endpoints
- answering deletion/privacy requests for your own instance
- adjusting this policy text if your deployment collects more data than the default code path

## Contact

The bot operator is responsible for support and privacy requests for their deployment.
