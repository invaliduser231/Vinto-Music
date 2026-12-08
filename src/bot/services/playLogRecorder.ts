import { toLastFmTrack } from '../../integrations/lastfm/trackMetadata.ts';
import type { LoggerLike } from '../../types/core.ts';
import type { PlayLogEntry } from './playLogStore.ts';

const MIN_PLAYED_MS = 30_000;
const MAX_LISTENERS = 100;

type TrackLike = {
  title?: unknown;
  artist?: unknown;
  url?: unknown;
  source?: unknown;
  duration?: unknown;
  requestedBy?: unknown;
  isLive?: boolean;
  isPreview?: boolean;
  metadataDeferred?: boolean;
  album?: unknown;
};

type TrackEndPayload = {
  session?: { guildId?: string | null; connection?: { channelId?: string | null } | null } | null;
  track?: TrackLike | null;
  elapsedSeconds?: number | null;
  seekRestart?: boolean;
};

type SessionsLike = {
  on: (event: 'trackEnd', listener: (payload?: TrackEndPayload) => void) => unknown;
};

interface PlayLogRecorderOptions {
  store: { record: (entry: PlayLogEntry) => Promise<void> };
  listenersIn: (guildId: string, channelId: string) => string[];
  logger?: LoggerLike | undefined;
  now?: () => Date;
}

function snowflake(value: unknown): string | null {
  const id = String(value ?? '').trim();
  return /^\d{6,}$/.test(id) ? id : null;
}

export function buildPlayLogEntry(
  payload: TrackEndPayload | undefined,
  listeners: string[],
  botUserId: string | null,
  now: Date,
): PlayLogEntry | null {
  const track = payload?.track;
  const guildId = String(payload?.session?.guildId ?? '').trim();
  if (!track || !guildId || payload?.seekRestart === true) return null;

  const playedMs = Math.round(Number(payload?.elapsedSeconds ?? 0) * 1000);
  if (!Number.isFinite(playedMs) || playedMs < MIN_PLAYED_MS) return null;

  const meta = toLastFmTrack(track as never, { minDurationSec: 1 });
  const title = String(meta?.track ?? track.title ?? '').trim();
  if (!title) return null;
  const rawArtist = String(meta?.artist ?? track.artist ?? '').trim();

  return {
    guildId,
    requestedBy: snowflake(track.requestedBy),
    listeners: [...new Set(listeners)].filter((id) => id !== botUserId).slice(0, MAX_LISTENERS),
    title: title.slice(0, 200),
    artist: rawArtist ? rawArtist.slice(0, 200) : null,
    url: String(track.url ?? '').trim().slice(0, 500) || null,
    source: String(track.source ?? '').trim() || null,
    playedMs,
    playedAt: now,
  };
}

export class PlayLogRecorder {
  store: PlayLogRecorderOptions['store'];
  listenersIn: PlayLogRecorderOptions['listenersIn'];
  logger: LoggerLike | undefined;
  now: () => Date;
  botUserId: string | null;

  constructor(options: PlayLogRecorderOptions) {
    this.store = options.store;
    this.listenersIn = options.listenersIn;
    this.logger = options.logger ?? undefined;
    this.now = options.now ?? (() => new Date());
    this.botUserId = null;
  }

  setBotUserId(botUserId: string | null): void {
    this.botUserId = botUserId ? String(botUserId) : null;
  }

  bind(sessions: SessionsLike): void {
    sessions.on('trackEnd', (payload) => {
      this.handleTrackEnd(payload).catch((err: unknown) => {
        this.logger?.warn?.('Play log write failed', { error: err instanceof Error ? err.message : String(err) });
      });
    });
  }

  async handleTrackEnd(payload?: TrackEndPayload): Promise<void> {
    const guildId = String(payload?.session?.guildId ?? '').trim();
    const channelId = String(payload?.session?.connection?.channelId ?? '').trim();
    const listeners = guildId && channelId ? this.listenersIn(guildId, channelId) : [];
    const entry = buildPlayLogEntry(payload, listeners, this.botUserId, this.now());
    if (entry) await this.store.record(entry);
  }
}
