import type { Document } from 'mongodb';
import { dayExpr, dayList, escapeRegex, num, round, sinceDays, type CollectionSource } from './adminShared.ts';

const GUILD_SORTS = ['members', 'plays', 'listening', 'commands', 'joined', 'left', 'name'] as const;
type GuildSort = typeof GUILD_SORTS[number];

export type GuildListQuery = {
  q?: string | null;
  status?: string | null;
  sort?: string | null;
  days?: number;
  limit?: number;
  offset?: number;
};

type GuildActivity = { plays: number; playedMs: number; lastPlayedAt: Date | null; commands: number };

async function activityByGuild(collection: CollectionSource, since: Date, guildIds: string[] | null = null): Promise<Map<string, GuildActivity>> {
  const guildMatch = guildIds ? { guildId: { $in: guildIds } } : {};
  const [plays, commands] = await Promise.all([
    collection('play_events').aggregate([
      { $match: { playedAt: { $gte: since }, ...guildMatch } },
      { $group: { _id: '$guildId', plays: { $sum: 1 }, playedMs: { $sum: { $ifNull: ['$playedMs', 0] } }, last: { $max: '$playedAt' } } },
    ]).toArray(),
    collection('analytics_events').aggregate([
      { $match: { kind: 'command', at: { $gte: since }, ...guildMatch } },
      { $group: { _id: '$guildId', n: { $sum: 1 } } },
    ]).toArray(),
  ]);
  const result = new Map<string, GuildActivity>();
  const entry = (id: string) => {
    let value = result.get(id);
    if (!value) {
      value = { plays: 0, playedMs: 0, lastPlayedAt: null, commands: 0 };
      result.set(id, value);
    }
    return value;
  };
  for (const row of plays) {
    const value = entry(String(row._id));
    value.plays = num(row.plays);
    value.playedMs = num(row.playedMs);
    value.lastPlayedAt = row.last instanceof Date ? row.last : null;
  }
  for (const row of commands) {
    if (row._id == null) continue;
    entry(String(row._id)).commands = num(row.n);
  }
  return result;
}

function sortKey(sort: GuildSort, doc: Document, activity: GuildActivity | undefined): number | string {
  switch (sort) {
    case 'plays': return activity?.plays ?? 0;
    case 'listening': return activity?.playedMs ?? 0;
    case 'commands': return activity?.commands ?? 0;
    case 'joined': return (doc.joinedAt ?? doc.firstSeenAt)?.getTime?.() ?? 0;
    case 'left': return doc.leftAt?.getTime?.() ?? 0;
    case 'name': return String(doc.name ?? '').toLowerCase();
    default: return num(doc.memberCount);
  }
}

export async function listGuilds(
  collection: CollectionSource,
  query: GuildListQuery,
  isBlocked: (guildId: string) => boolean,
  now: Date = new Date(),
) {
  const sort: GuildSort = (GUILD_SORTS as readonly string[]).includes(String(query.sort)) ? query.sort as GuildSort : 'members';
  const status = query.status === 'left' || query.status === 'all' ? query.status : 'active';
  const days = query.days ?? 30;
  const limit = Math.min(Math.max(1, query.limit ?? 50), 200);
  const offset = Math.max(0, query.offset ?? 0);
  const filter: Document = {};
  if (status === 'active') filter.active = true;
  if (status === 'left') filter.active = false;
  const search = String(query.q ?? '').trim();
  if (search) {
    filter.$or = /^\d+$/.test(search)
      ? [{ _id: search }]
      : [{ name: { $regex: escapeRegex(search), $options: 'i' } }];
  }

  const [docs, activity] = await Promise.all([
    collection('guild_registry').find(filter, {
      projection: { name: 1, icon: 1, memberCount: 1, active: 1, joinedAt: 1, firstSeenAt: 1, leftAt: 1, joins: 1, leaves: 1, shard: 1, backfilled: 1 },
    }).toArray(),
    activityByGuild(collection, sinceDays(days, now)),
  ]);

  const direction = sort === 'name' ? 1 : -1;
  docs.sort((a, b) => {
    const left = sortKey(sort, a, activity.get(String(a._id)));
    const right = sortKey(sort, b, activity.get(String(b._id)));
    if (left === right) return num(b.memberCount) - num(a.memberCount);
    return (left > right ? 1 : -1) * direction;
  });

  return {
    total: docs.length,
    offset,
    limit,
    sort,
    status,
    days,
    guilds: docs.slice(offset, offset + limit).map((doc) => {
      const id = String(doc._id);
      const stats = activity.get(id);
      return {
        id,
        name: doc.name ?? null,
        icon: doc.icon ?? null,
        memberCount: doc.memberCount ?? null,
        active: Boolean(doc.active),
        joinedAt: doc.joinedAt ?? null,
        joinedKnown: !doc.backfilled || Boolean(doc.joinedAt),
        firstSeenAt: doc.firstSeenAt ?? null,
        leftAt: doc.leftAt ?? null,
        joins: num(doc.joins),
        leaves: num(doc.leaves),
        shard: num(doc.shard),
        plays: stats?.plays ?? 0,
        listeningHours: round((stats?.playedMs ?? 0) / 3_600_000),
        commands: stats?.commands ?? 0,
        lastPlayedAt: stats?.lastPlayedAt ?? null,
        blocked: isBlocked(id),
      };
    }),
  };
}

export async function guildDetail(
  collection: CollectionSource,
  guildId: string,
  days: number,
  isBlocked: (guildId: string) => boolean,
  now: Date = new Date(),
) {
  const since = sinceDays(days, now);
  const sinceDay = since.toISOString().slice(0, 10);
  const [registry, events, memberDocs, playDays, topTracks, sources, commands, sessions, errors, config] = await Promise.all([
    collection('guild_registry').findOne({ _id: guildId } as Document),
    collection('guild_events').find({ guildId }, { sort: { at: -1 }, limit: 50 }).toArray(),
    collection('analytics_daily').find({ _id: { $gte: sinceDay } } as Document, { projection: { [`members.${guildId}`]: 1 } }).toArray(),
    collection('play_events').aggregate([
      { $match: { guildId, playedAt: { $gte: since } } },
      {
        $group: {
          _id: dayExpr('playedAt'),
          plays: { $sum: 1 },
          playedMs: { $sum: { $ifNull: ['$playedMs', 0] } },
          requesters: { $addToSet: '$requestedBy' },
        },
      },
      { $project: { plays: 1, playedMs: 1, requesters: { $size: '$requesters' } } },
    ]).toArray(),
    collection('play_events').aggregate([
      { $match: { guildId, playedAt: { $gte: since } } },
      { $group: { _id: { title: '$title', artist: '$artist' }, plays: { $sum: 1 }, source: { $first: '$source' } } },
      { $sort: { plays: -1 } },
      { $limit: 15 },
    ]).toArray(),
    collection('play_events').aggregate([
      { $match: { guildId, playedAt: { $gte: since } } },
      { $group: { _id: '$source', plays: { $sum: 1 } } },
      { $sort: { plays: -1 } },
    ]).toArray(),
    collection('analytics_events').aggregate([
      { $match: { kind: 'command', guildId, at: { $gte: since } } },
      { $group: { _id: '$data.command', n: { $sum: 1 }, errors: { $sum: { $cond: [{ $eq: ['$data.outcome', 'internal_error'] }, 1, 0] } } } },
      { $sort: { n: -1 } },
    ]).toArray(),
    collection('analytics_events').aggregate([
      { $match: { kind: 'session_end', guildId, at: { $gte: since } } },
      {
        $group: {
          _id: '$data.reason',
          n: { $sum: 1 },
          lifetimeSec: { $sum: { $ifNull: ['$data.lifetimeSec', 0] } },
          peak: { $max: '$data.peakListeners' },
        },
      },
      { $sort: { n: -1 } },
    ]).toArray(),
    collection('analytics_events').find({ kind: 'track_error', guildId }, { sort: { at: -1 }, limit: 20 }).toArray(),
    collection('guild_configs').findOne({ guildId }, { projection: { _id: 0, prefix: 1, settings: 1, createdAt: 1, updatedAt: 1 } }),
  ]);

  const members = new Map<string, number>();
  for (const doc of memberDocs) {
    const value = (doc.members as Record<string, unknown> | undefined)?.[guildId];
    if (value != null) members.set(String(doc._id), num(value));
  }
  const plays = new Map(playDays.map((row) => [String(row._id), row]));

  return {
    guildId,
    days,
    blocked: isBlocked(guildId),
    registry: registry ?? null,
    config: config ?? null,
    events,
    series: dayList(since, now).map((day) => ({
      day,
      members: members.get(day) ?? null,
      plays: num(plays.get(day)?.plays),
      listeningHours: round(num(plays.get(day)?.playedMs) / 3_600_000),
      requesters: num(plays.get(day)?.requesters),
    })),
    topTracks: topTracks.map((row) => ({
      title: (row._id as { title?: string }).title ?? null,
      artist: (row._id as { artist?: string }).artist ?? null,
      plays: num(row.plays),
      source: row.source ?? null,
    })),
    sources: sources.map((row) => ({ source: row._id ?? 'unknown', plays: num(row.plays) })),
    commands: commands.map((row) => ({ command: String(row._id ?? 'unknown'), count: num(row.n), errors: num(row.errors) })),
    sessions: sessions.map((row) => ({
      reason: String(row._id ?? 'unknown'),
      count: num(row.n),
      avgMinutes: round(num(row.lifetimeSec) / Math.max(1, num(row.n)) / 60),
      peakListeners: num(row.peak),
    })),
    errors: errors.map((row) => ({ at: row.at, ...(row.data as Record<string, unknown>) })),
  };
}
