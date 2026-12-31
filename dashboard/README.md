# Vinto dashboard (local)

Web UI for the Vinto Music bot. Session scoped to one guild voice channel.

## Local dev

```bash
cd dashboard
cp .env.local.example .env.local
pnpm install
pnpm dev
```

Open http://localhost:3000. Mock mode uses local sample data.

## Live bot connection

1. Enable the bot dashboard API (`DASHBOARD_API_ENABLED=1` in the bot `.env`).
2. Set `NEXT_PUBLIC_USE_MOCK_SESSION=0` in `dashboard/.env.local`.
3. Sign in with Fluxer OAuth when configured, pick a guild, then join a voice channel on Fluxer.

Without OAuth, set guild, channel, and API credentials in the connect panel manually.

Voice channels with active bot sessions are listed automatically once you are in a channel.

## Behind a reverse proxy

Forward the whole hostname to this app (port 3000). It serves the page and
accepts the `/ws` live connection itself, then hands the connection to the bot
process that owns the guild. The proxy has to pass WebSocket upgrades through.

Working Caddy and nginx snippets are in `docs/CONFIGURATION.md` under
"Reverse proxy", and the sharded setup under "Sharding".

## Server

`pnpm dev` and `pnpm start` run `server.ts`, a small Node server around Next.js.
It exists because Next.js route handlers cannot accept WebSocket upgrades. It
reads the shard directory from the bot through `DASHBOARD_API_URL`, routes `/ws`
by the guild id in the query string and leaves every other request to Next.js.

## Public stats

`GET /api/stats` needs no sign-in and allows any origin, so websites can show
the bot's numbers:

```json
{ "guilds": 512, "members": 40000, "playing": 48, "listeners": 90, "updatedAt": "2026-12-10T22:00:00.000Z" }
```

It reads `GET /api/v1/stats` from the bot, caches the result for a minute and
keeps answering with the last known numbers while the bot is unreachable.
`members`, `playing` and `listeners` are `null` until every shard has reported.

## Admin panel

`/admin` is only rendered for the Fluxer users in `ADMIN_USER_IDS` (or `BOT_OWNER_USER_ID`), everyone else gets a 404. It reads `/api/admin/*`, which checks the session again and forwards to the bot API.

For a local look without a bot, start the dev server with `ADMIN_PREVIEW=1`; the panel then shows generated data. The flag is ignored in production.

## Fluxer OAuth

Optional. Set `FLUXER_OAUTH_CLIENT_ID`, `FLUXER_OAUTH_CLIENT_SECRET`, and `AUTH_COOKIE_SECRET` in `.env.local`.
Register `http://localhost:3000/api/auth/callback` as a redirect URI on your Fluxer application.

Defaults:

- Authorize: `/oauth2/authorize` on the web app that the instance reports, `https://fluxer.com` for the official one. `FLUXER_OAUTH_AUTHORIZE_URL` overrides it
- Token: `https://fluxer.com/api/oauth2/token` (not under `/v1`)
- Revoke: the token URL with `/revoke` appended, called once on logout
- API: `https://fluxer.com/api/v1` for userinfo and guilds

When OAuth is configured, login replaces manual user ID entry. Guild roles are resolved by the bot API.

Login uses PKCE with `S256`; the verifier stays in the sealed state cookie. Logout revokes the refresh token with a single request and never retries. A refresh token that Fluxer rejects is remembered and not sent again.

## Dashboard areas

- Player: live playback state, search results, seek, volume, loop modes, queue reordering, CSV export, history and lyrics
- Library: favorites, guild playlists, queue templates and saved radio stations
- Sound: the same filter, equalizer, tempo, pitch and mood controls exposed by bot commands
- Community: vote skip, temporary DJ handoff and the shared two-team party battle
- Insights: guild recap, taste profile, Last.fm connection, scrobbling controls, recent tracks and weekly top tracks

Controls are permission-aware. Listeners can vote, join party teams and manage their own Last.fm account; playback and destructive queue actions follow the configured DJ access, while guild settings and DJ handoff require server management access.
