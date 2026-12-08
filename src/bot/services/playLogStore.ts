import type { LoggerLike } from '../../types/core.ts';
import type { TrackEndReason } from '../../player/trackEndReason.ts';

export type PlayLogEntry = {
  guildId: string;
  requestedBy: string | null;
  listeners: string[];
  title: string;
  artist: string | null;
  url: string | null;
  source: string | null;
  playedMs: number;
  durationMs: number | null;
  endReason: TrackEndReason;
  counted: boolean;
  playedAt: Date;
};

export type PlayLogScope = { guildId?: string | null; since?: Date | null };

export type TopEntry = { title: string; url: string | null; artist: string | null; plays: number };
export type ArtistEntry = { artist: string; plays: number };

export type UserRecap = {
  listenedMs: number;
  heard: number;
  requested: number;
  topTracks: TopEntry[];
  topArtist: ArtistEntry | null;
  peakHourUtc: number | null;
  firstPlayedAt: Date | null;
};

type AggregateCursor = { toArray(): Promise<Array<Record<string, unknown>>> };

type CollectionLike = {
  createIndex?: (index: Record<string, number>, options?: Record<string, unknown>) => Promise<unknown>;
  insertOne: (doc: PlayLogEntry) => Promise<unknown>;
  aggregate: (pipeline: Array<Record<string, unknown>>) => AggregateCursor;
  findOne?: (filter: Record<string, unknown>, options?: Record<string, unknown>) => Promise<Record<string, unknown> | null>;
};

interface PlayLogStoreOptions {
  collection: CollectionLike;
  logger?: LoggerLike | undefined;
  retentionDays?: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function scopeFilter(scope: PlayLogScope): Record<string, unknown> {
  const filter: Record<string, unknown> = { counted: { $ne: false } };
  if (scope.guildId) filter.guildId = scope.guildId;
  if (scope.since) filter.playedAt = { $gte: scope.since };
  return filter;
}

function toTopEntry(row: Record<string, unknown>): TopEntry {
  const artist = typeof row.artist === 'string' ? row.artist.trim() : '';
  return {
    title: String(row.title ?? ''),
    url: row.url ? String(row.url) : null,
    artist: artist || null,
    plays: Number(row.plays ?? 0),
  };
}

function trackKey(): Record<string, unknown> {
  return { $ifNull: ['$url', { $toLower: '$title' }] };
}

export class PlayLogStore {
  collection: CollectionLike;
  logger: LoggerLike | undefined;
  retentionDays: number;

  constructor(options: PlayLogStoreOptions) {
    this.collection = options.collection;
    this.logger = options.logger ?? undefined;
    this.retentionDays = Math.max(1, Math.trunc(options.retentionDays ?? 400));
  }

  async init(): Promise<void> {
    if (!this.collection.createIndex) return;
    await Promise.all([
      this.collection.createIndex({ guildId: 1, playedAt: -1 }),
      this.collection.createIndex({ listeners: 1, playedAt: -1 }),
      this.collection.createIndex({ requestedBy: 1, playedAt: -1 }),
      this.collection.createIndex({ playedAt: 1 }, { expireAfterSeconds: Math.round((this.retentionDays * DAY_MS) / 1000) }),
    ]);
  }

  async record(entry: PlayLogEntry): Promise<void> {
    await this.collection.insertOne(entry);
  }

  async topTracks(scope: PlayLogScope, limit: number = 10): Promise<TopEntry[]> {
    const rows = await this.collection.aggregate([
      { $match: scopeFilter(scope) },
      { $group: { _id: trackKey(), title: { $last: '$title' }, url: { $last: '$url' }, artist: { $first: '$artist' }, plays: { $sum: 1 } } },
      { $sort: { plays: -1, title: 1 } },
      { $limit: limit },
    ]).toArray();
    return rows.map(toTopEntry);
  }

  async topArtists(scope: PlayLogScope, limit: number = 10): Promise<ArtistEntry[]> {
    const rows = await this.collection.aggregate([
      { $match: { ...scopeFilter(scope), artist: { $type: 'string', $ne: '' } } },
      { $group: { _id: { $toLower: '$artist' }, artist: { $first: '$artist' }, plays: { $sum: 1 } } },
      { $sort: { plays: -1, artist: 1 } },
      { $limit: limit },
    ]).toArray();
    return rows.map((row) => ({ artist: String(row.artist ?? ''), plays: Number(row.plays ?? 0) }));
  }

  async userRecap(userId: string, scope: PlayLogScope): Promise<UserRecap> {
    const heardFilter = { ...scopeFilter(scope), listeners: userId };
    const [summary] = await this.collection.aggregate([
      { $match: heardFilter },
      {
        $group: {
          _id: null,
          listenedMs: { $sum: '$playedMs' },
          heard: { $sum: 1 },
          firstPlayedAt: { $min: '$playedAt' },
        },
      },
    ]).toArray();

    const [topTracks, artists, hours, requestedRows] = await Promise.all([
      this.collection.aggregate([
        { $match: heardFilter },
        { $group: { _id: trackKey(), title: { $last: '$title' }, url: { $last: '$url' }, artist: { $first: '$artist' }, plays: { $sum: 1 } } },
        { $sort: { plays: -1, title: 1 } },
        { $limit: 5 },
      ]).toArray(),
      this.collection.aggregate([
        { $match: { ...heardFilter, artist: { $type: 'string', $ne: '' } } },
        { $group: { _id: { $toLower: '$artist' }, artist: { $first: '$artist' }, plays: { $sum: 1 } } },
        { $sort: { plays: -1, artist: 1 } },
        { $limit: 1 },
      ]).toArray(),
      this.collection.aggregate([
        { $match: heardFilter },
        { $group: { _id: { $hour: '$playedAt' }, plays: { $sum: 1 } } },
        { $sort: { plays: -1, _id: 1 } },
        { $limit: 1 },
      ]).toArray(),
      this.collection.aggregate([
        { $match: { ...scopeFilter(scope), requestedBy: userId } },
        { $count: 'requested' },
      ]).toArray(),
    ]);

    const artist = artists[0];
    const hour = hours[0]?._id;
    return {
      listenedMs: Number(summary?.listenedMs ?? 0),
      heard: Number(summary?.heard ?? 0),
      requested: Number(requestedRows[0]?.requested ?? 0),
      topTracks: topTracks.map(toTopEntry),
      topArtist: artist ? { artist: String(artist.artist ?? ''), plays: Number(artist.plays ?? 0) } : null,
      peakHourUtc: Number.isInteger(hour) ? Number(hour) : null,
      firstPlayedAt: summary?.firstPlayedAt instanceof Date ? summary.firstPlayedAt : null,
    };
  }

  async djRank(guildId: string, userId: string, since: Date | null): Promise<{ rank: number; total: number } | null> {
    const rows = await this.collection.aggregate([
      { $match: { ...scopeFilter({ guildId, since }), requestedBy: { $type: 'string' } } },
      { $group: { _id: '$requestedBy', plays: { $sum: 1 } } },
      { $sort: { plays: -1, _id: 1 } },
    ]).toArray();
    const index = rows.findIndex((row) => String(row._id) === userId);
    return index < 0 ? null : { rank: index + 1, total: rows.length };
  }

  async firstPlayedAt(): Promise<Date | null> {
    const doc = await this.collection.findOne?.({}, { sort: { playedAt: 1 }, projection: { _id: 0, playedAt: 1 } });
    return doc?.playedAt instanceof Date ? doc.playedAt : null;
  }
}
