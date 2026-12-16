import type { Document } from 'mongodb';
import { byDay, dayExpr, dayList, DAY_MS, num, round, sinceDays, type CollectionSource } from './adminShared.ts';

type ShardDaily = { guilds?: number; members?: number; peakSessions?: number; peakListeners?: number; peakPlaying?: number };

function sumShards(shards: unknown, field: keyof ShardDaily): number | null {
  if (!shards || typeof shards !== 'object') return null;
  let total = 0;
  let seen = false;
  for (const entry of Object.values(shards as Record<string, ShardDaily>)) {
    const value = entry?.[field];
    if (value == null) continue;
    total += num(value);
    seen = true;
  }
  return seen ? total : null;
}

export async function guildEventDays(collection: CollectionSource, since: Date): Promise<Map<string, { joins: number; leaves: number }>> {
  const rows = await collection('guild_events').aggregate([
    { $match: { at: { $gte: since } } },
    { $group: { _id: { day: dayExpr('at'), kind: '$kind' }, n: { $sum: 1 } } },
  ]).toArray();
  const result = new Map<string, { joins: number; leaves: number }>();
  for (const row of rows) {
    const id = row._id as { day: string; kind: string };
    const entry = result.get(id.day) ?? { joins: 0, leaves: 0 };
    if (id.kind === 'join') entry.joins += num(row.n);
    if (id.kind === 'leave') entry.leaves += num(row.n);
    result.set(id.day, entry);
  }
  return result;
}

export async function overview(collection: CollectionSource, days: number, now: Date = new Date()) {
  const since = sinceDays(days, now);
  const sinceDay = since.toISOString().slice(0, 10);
  const [registryTotals, dailyDocs, events, commandRows, playRows] = await Promise.all([
    collection('guild_registry').aggregate([
      {
        $group: {
          _id: null,
          ever: { $sum: 1 },
          active: { $sum: { $cond: ['$active', 1, 0] } },
          members: { $sum: { $cond: ['$active', { $ifNull: ['$memberCount', 0] }, 0] } },
        },
      },
    ]).toArray(),
    collection('analytics_daily').find({ _id: { $gte: sinceDay } } as Document, { projection: { shards: 1 } }).toArray(),
    guildEventDays(collection, since),
    collection('analytics_events').aggregate([
      { $match: { kind: 'command', at: { $gte: since } } },
      {
        $group: {
          _id: dayExpr('at'),
          n: { $sum: 1 },
          errors: { $sum: { $cond: [{ $eq: ['$data.outcome', 'internal_error'] }, 1, 0] } },
          users: { $addToSet: '$userHash' },
        },
      },
      { $project: { n: 1, errors: 1, users: { $size: '$users' } } },
    ]).toArray(),
    collection('play_events').aggregate([
      { $match: { playedAt: { $gte: since } } },
      {
        $group: {
          _id: dayExpr('playedAt'),
          plays: { $sum: 1 },
          playedMs: { $sum: { $ifNull: ['$playedMs', 0] } },
          guilds: { $addToSet: '$guildId' },
          requesters: { $addToSet: '$requestedBy' },
        },
      },
      { $project: { plays: 1, playedMs: 1, guilds: { $size: '$guilds' }, requesters: { $size: '$requesters' } } },
    ]).toArray(),
  ]);

  const daily = new Map(dailyDocs.map((doc) => [String(doc._id), doc.shards]));
  const commands = byDay(commandRows);
  const plays = byDay(playRows);
  const series = dayList(since, now).map((day) => {
    const shards = daily.get(day);
    const command = commands.get(day);
    const play = plays.get(day);
    const event = events.get(day);
    return {
      day,
      guilds: sumShards(shards, 'guilds'),
      members: sumShards(shards, 'members'),
      peakSessions: sumShards(shards, 'peakSessions'),
      peakListeners: sumShards(shards, 'peakListeners'),
      joins: event?.joins ?? 0,
      leaves: event?.leaves ?? 0,
      commands: num(command?.n),
      commandErrors: num(command?.errors),
      commandUsers: num(command?.users),
      plays: num(play?.plays),
      listeningHours: round(num(play?.playedMs) / 3_600_000),
      activeGuilds: num(play?.guilds),
      activeUsers: num(play?.requesters),
    };
  });

  const totals = registryTotals[0] ?? {};
  return {
    days,
    registry: { active: num(totals.active), ever: num(totals.ever), left: num(totals.ever) - num(totals.active), members: num(totals.members) },
    series,
  };
}

const STAY_BUCKETS: Array<{ label: string; maxSec: number }> = [
  { label: '< 1 hour', maxSec: 3_600 },
  { label: '< 1 day', maxSec: 86_400 },
  { label: '< 1 week', maxSec: 7 * 86_400 },
  { label: '< 1 month', maxSec: 30 * 86_400 },
  { label: '1 month +', maxSec: Number.POSITIVE_INFINITY },
];

function weekStart(date: Date): string {
  const copy = new Date(date);
  copy.setUTCHours(0, 0, 0, 0);
  const weekday = (copy.getUTCDay() + 6) % 7;
  copy.setTime(copy.getTime() - weekday * DAY_MS);
  return copy.toISOString().slice(0, 10);
}

export async function growth(collection: CollectionSource, days: number, now: Date = new Date()) {
  const since = sinceDays(days, now);
  const [eventDays, recent, joinedDocs, playedGuilds] = await Promise.all([
    guildEventDays(collection, since),
    collection('guild_events').find({ at: { $gte: since } }, { sort: { at: -1 }, limit: 400 }).toArray(),
    collection('guild_registry').find(
      { joinedAt: { $gte: since }, backfilled: { $ne: true } },
      { projection: { _id: 1, name: 1, memberCount: 1, joinedAt: 1, active: 1 } },
    ).toArray(),
    collection('play_events').distinct('guildId', { playedAt: { $gte: since } }),
  ]);

  const played = new Set(playedGuilds.map(String));
  const stay = STAY_BUCKETS.map((bucket) => ({ label: bucket.label, count: 0 }));
  let stayUnknown = 0;
  for (const event of recent) {
    if (event.kind !== 'leave') continue;
    const stayed = event.stayedSec;
    if (stayed == null) {
      stayUnknown += 1;
      continue;
    }
    const index = STAY_BUCKETS.findIndex((bucket) => num(stayed) < bucket.maxSec);
    stay[index >= 0 ? index : stay.length - 1]!.count += 1;
  }

  const cohorts = new Map<string, { week: string; joined: number; stillActive: number; played: number; members: number }>();
  for (const doc of joinedDocs) {
    const joinedAt = doc.joinedAt instanceof Date ? doc.joinedAt : null;
    if (!joinedAt) continue;
    const week = weekStart(joinedAt);
    const entry = cohorts.get(week) ?? { week, joined: 0, stillActive: 0, played: 0, members: 0 };
    entry.joined += 1;
    if (doc.active) entry.stillActive += 1;
    if (played.has(String(doc._id))) entry.played += 1;
    entry.members += num(doc.memberCount);
    cohorts.set(week, entry);
  }

  const mapEvent = (event: Document) => ({
    guildId: String(event.guildId),
    name: event.name ?? null,
    memberCount: event.memberCount ?? null,
    at: event.at,
    rejoin: Boolean(event.rejoin),
    stayedSec: event.stayedSec ?? null,
    detectedBy: event.detectedBy ?? 'gateway',
    played: played.has(String(event.guildId)),
  });

  return {
    days,
    series: dayList(since, now).map((day) => ({ day, joins: eventDays.get(day)?.joins ?? 0, leaves: eventDays.get(day)?.leaves ?? 0 })),
    recentJoins: recent.filter((event) => event.kind === 'join').slice(0, 50).map(mapEvent),
    recentLeaves: recent.filter((event) => event.kind === 'leave').slice(0, 50).map(mapEvent),
    stay,
    stayUnknown,
    cohorts: [...cohorts.values()].sort((a, b) => a.week.localeCompare(b.week)),
  };
}
