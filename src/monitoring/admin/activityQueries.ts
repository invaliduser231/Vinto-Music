import type { Document } from 'mongodb';
import { dayExpr, dayList, DAY_MS, num, round, sinceDays, type CollectionSource } from './adminShared.ts';

function counts(rows: Document[], key = 'key'): Array<{ [k: string]: string | number }> {
  return rows.map((row) => ({ [key]: row._id == null ? 'unknown' : String(row._id), count: num(row.n) }));
}

export async function commandStats(collection: CollectionSource, days: number, now: Date = new Date()) {
  const since = sinceDays(days, now);
  const match = { $match: { kind: 'command', at: { $gte: since } } };
  const events = collection('analytics_events');
  const [byCommand, perDay, prefixes, argKinds, hosts, locales, outcomes, recentErrors] = await Promise.all([
    events.aggregate([
      match,
      {
        $group: {
          _id: '$data.command',
          n: { $sum: 1 },
          success: { $sum: { $cond: [{ $eq: ['$data.outcome', 'success'] }, 1, 0] } },
          validation: { $sum: { $cond: [{ $eq: ['$data.outcome', 'validation_error'] }, 1, 0] } },
          errors: { $sum: { $cond: [{ $eq: ['$data.outcome', 'internal_error'] }, 1, 0] } },
          guilds: { $addToSet: '$guildId' },
          users: { $addToSet: '$userHash' },
          avgMs: { $avg: '$data.durationMs' },
          pct: { $percentile: { input: '$data.durationMs', p: [0.5, 0.95], method: 'approximate' } },
          last: { $max: '$at' },
        },
      },
      { $project: { n: 1, success: 1, validation: 1, errors: 1, avgMs: 1, pct: 1, last: 1, guilds: { $size: '$guilds' }, users: { $size: '$users' } } },
      { $sort: { n: -1 } },
    ]).toArray(),
    events.aggregate([
      match,
      { $group: { _id: { day: dayExpr('at'), command: '$data.command' }, n: { $sum: 1 } } },
    ]).toArray(),
    events.aggregate([match, { $group: { _id: '$data.prefixKind', n: { $sum: 1 } } }, { $sort: { n: -1 } }]).toArray(),
    events.aggregate([match, { $group: { _id: '$data.argKind', n: { $sum: 1 } } }, { $sort: { n: -1 } }]).toArray(),
    events.aggregate([
      { $match: { kind: 'command', at: { $gte: since }, 'data.urlHost': { $ne: null } } },
      { $group: { _id: '$data.urlHost', n: { $sum: 1 } } },
      { $sort: { n: -1 } },
      { $limit: 15 },
    ]).toArray(),
    events.aggregate([match, { $group: { _id: '$data.locale', n: { $sum: 1 } } }, { $sort: { n: -1 } }]).toArray(),
    events.aggregate([match, { $group: { _id: '$data.outcome', n: { $sum: 1 } } }, { $sort: { n: -1 } }]).toArray(),
    events.find({ kind: 'command', at: { $gte: since }, 'data.outcome': 'internal_error' }, { sort: { at: -1 }, limit: 30 }).toArray(),
  ]);

  const top = byCommand.slice(0, 8).map((row) => String(row._id));
  const daily = new Map<string, Record<string, number>>();
  for (const row of perDay) {
    const id = row._id as { day: string; command: string };
    const entry = daily.get(id.day) ?? {};
    const name = top.includes(String(id.command)) ? String(id.command) : 'other';
    entry[name] = (entry[name] ?? 0) + num(row.n);
    entry.total = (entry.total ?? 0) + num(row.n);
    daily.set(id.day, entry);
  }

  return {
    days,
    total: byCommand.reduce((sum, row) => sum + num(row.n), 0),
    commands: byCommand.map((row) => ({
      command: String(row._id ?? 'unknown'),
      count: num(row.n),
      success: num(row.success),
      validation: num(row.validation),
      errors: num(row.errors),
      guilds: num(row.guilds),
      users: num(row.users),
      avgMs: Math.round(num(row.avgMs)),
      p50Ms: Math.round(num((row.pct as number[] | undefined)?.[0])),
      p95Ms: Math.round(num((row.pct as number[] | undefined)?.[1])),
      lastAt: row.last ?? null,
    })),
    topCommands: top,
    series: dayList(since, now).map((day) => ({ day, ...(daily.get(day) ?? {}) })),
    prefixes: counts(prefixes),
    argKinds: counts(argKinds),
    urlHosts: counts(hosts),
    locales: counts(locales),
    outcomes: counts(outcomes),
    recentErrors: recentErrors.map((row) => ({ at: row.at, guildId: row.guildId, ...(row.data as Record<string, unknown>) })),
  };
}

export async function playbackStats(collection: CollectionSource, days: number, now: Date = new Date()) {
  const since = sinceDays(days, now);
  const plays = collection('play_events');
  const match = { $match: { playedAt: { $gte: since } } };
  const [bySource, topTracks, topArtists, endReasons, heat, perDay, totals, errorsBySource, errorMessages, recentErrors] = await Promise.all([
    plays.aggregate([
      match,
      {
        $group: {
          _id: '$source',
          n: { $sum: 1 },
          playedMs: { $sum: { $ifNull: ['$playedMs', 0] } },
          early: { $sum: { $cond: [{ $and: [{ $eq: ['$endReason', 'skipped'] }, { $lt: ['$playedMs', 30_000] }] }, 1, 0] } },
          errors: { $sum: { $cond: [{ $eq: ['$endReason', 'error'] }, 1, 0] } },
        },
      },
      { $sort: { n: -1 } },
    ]).toArray(),
    plays.aggregate([
      match,
      { $group: { _id: { title: '$title', artist: '$artist' }, n: { $sum: 1 }, guilds: { $addToSet: '$guildId' }, source: { $first: '$source' } } },
      { $project: { n: 1, source: 1, guilds: { $size: '$guilds' } } },
      { $sort: { n: -1 } },
      { $limit: 25 },
    ]).toArray(),
    plays.aggregate([
      { $match: { playedAt: { $gte: since }, artist: { $nin: [null, ''] } } },
      { $group: { _id: '$artist', n: { $sum: 1 }, guilds: { $addToSet: '$guildId' } } },
      { $project: { n: 1, guilds: { $size: '$guilds' } } },
      { $sort: { n: -1 } },
      { $limit: 25 },
    ]).toArray(),
    plays.aggregate([match, { $group: { _id: '$endReason', n: { $sum: 1 } } }, { $sort: { n: -1 } }]).toArray(),
    plays.aggregate([
      match,
      { $group: { _id: { weekday: { $isoDayOfWeek: '$playedAt' }, hour: { $hour: '$playedAt' } }, n: { $sum: 1 } } },
    ]).toArray(),
    plays.aggregate([
      match,
      { $group: { _id: { day: dayExpr('playedAt'), source: '$source' }, n: { $sum: 1 } } },
    ]).toArray(),
    plays.aggregate([
      match,
      {
        $group: {
          _id: null,
          n: { $sum: 1 },
          playedMs: { $sum: { $ifNull: ['$playedMs', 0] } },
          durationMs: { $avg: '$durationMs' },
          guilds: { $addToSet: '$guildId' },
          tracks: { $addToSet: '$url' },
        },
      },
      { $project: { n: 1, playedMs: 1, durationMs: 1, guilds: { $size: '$guilds' }, tracks: { $size: '$tracks' } } },
    ]).toArray(),
    collection('analytics_events').aggregate([
      { $match: { kind: 'track_error', at: { $gte: since } } },
      { $group: { _id: '$data.source', n: { $sum: 1 } } },
      { $sort: { n: -1 } },
    ]).toArray(),
    collection('analytics_events').aggregate([
      { $match: { kind: 'track_error', at: { $gte: since } } },
      { $group: { _id: '$data.error', n: { $sum: 1 }, last: { $max: '$at' } } },
      { $sort: { n: -1 } },
      { $limit: 15 },
    ]).toArray(),
    collection('analytics_events').find({ kind: 'track_error', at: { $gte: since } }, { sort: { at: -1 }, limit: 30 }).toArray(),
  ]);

  const sources = bySource.map((row) => String(row._id ?? 'unknown'));
  const daily = new Map<string, Record<string, number>>();
  for (const row of perDay) {
    const id = row._id as { day: string; source: string | null };
    const entry = daily.get(id.day) ?? {};
    entry[String(id.source ?? 'unknown')] = num(row.n);
    daily.set(id.day, entry);
  }
  const total = totals[0] ?? {};

  return {
    days,
    totals: {
      plays: num(total.n),
      listeningHours: round(num(total.playedMs) / 3_600_000),
      avgTrackMinutes: round(num(total.durationMs) / 60_000),
      guilds: num(total.guilds),
      uniqueTracks: num(total.tracks),
    },
    sources: bySource.map((row) => ({
      source: String(row._id ?? 'unknown'),
      plays: num(row.n),
      listeningHours: round(num(row.playedMs) / 3_600_000),
      earlySkips: num(row.early),
      errors: num(row.errors),
    })),
    sourceSeries: dayList(since, now).map((day) => ({ day, ...(daily.get(day) ?? {}) })),
    sourceKeys: sources,
    topTracks: topTracks.map((row) => ({
      title: (row._id as { title?: string }).title ?? null,
      artist: (row._id as { artist?: string }).artist ?? null,
      plays: num(row.n),
      guilds: num(row.guilds),
      source: row.source ?? null,
    })),
    topArtists: topArtists.map((row) => ({ artist: String(row._id), plays: num(row.n), guilds: num(row.guilds) })),
    endReasons: counts(endReasons),
    heatmap: heat.map((row) => ({ weekday: num((row._id as { weekday: number }).weekday), hour: num((row._id as { hour: number }).hour), count: num(row.n) })),
    errorsBySource: counts(errorsBySource),
    errorMessages: errorMessages.map((row) => ({ error: row._id ?? 'unknown', count: num(row.n), lastAt: row.last ?? null })),
    recentErrors: recentErrors.map((row) => ({ at: row.at, guildId: row.guildId, ...(row.data as Record<string, unknown>) })),
  };
}

async function distinctCount(collection: CollectionSource, name: string, field: string, match: Document): Promise<number> {
  const rows = await collection(name).aggregate([
    { $match: match },
    ...(field === 'listeners' ? [{ $unwind: '$listeners' }] : []),
    { $group: { _id: `$${field}` } },
    { $count: 'n' },
  ]).toArray();
  return num(rows[0]?.n);
}

export async function userStats(collection: CollectionSource, days: number, now: Date = new Date()) {
  const since = sinceDays(days, now);
  const windows = [1, 7, 30].map((span) => new Date(now.getTime() - span * DAY_MS));
  const previousWeek = new Date(now.getTime() - 14 * DAY_MS);
  const [perDay, listenerDays, commandDays, active, thisWeek, lastWeek, locales] = await Promise.all([
    collection('play_events').aggregate([
      { $match: { playedAt: { $gte: since } } },
      { $group: { _id: { day: dayExpr('playedAt'), user: '$requestedBy' } } },
      { $group: { _id: '$_id.day', n: { $sum: 1 } } },
    ]).toArray(),
    collection('play_events').aggregate([
      { $match: { playedAt: { $gte: since } } },
      { $unwind: '$listeners' },
      { $group: { _id: { day: dayExpr('playedAt'), user: '$listeners' } } },
      { $group: { _id: '$_id.day', n: { $sum: 1 } } },
    ]).toArray(),
    collection('analytics_events').aggregate([
      { $match: { kind: 'command', at: { $gte: since }, userHash: { $ne: null } } },
      { $group: { _id: { day: dayExpr('at'), user: '$userHash' } } },
      { $group: { _id: '$_id.day', n: { $sum: 1 } } },
    ]).toArray(),
    Promise.all(windows.flatMap((start) => [
      distinctCount(collection, 'play_events', 'requestedBy', { playedAt: { $gte: start } }),
      distinctCount(collection, 'play_events', 'listeners', { playedAt: { $gte: start } }),
    ])),
    collection('play_events').distinct('requestedBy', { playedAt: { $gte: windows[1] } }),
    collection('play_events').distinct('requestedBy', { playedAt: { $gte: previousWeek, $lt: windows[1] } }),
    collection('analytics_events').aggregate([
      { $match: { kind: 'command', at: { $gte: since } } },
      { $group: { _id: { locale: '$data.locale', user: '$userHash' } } },
      { $group: { _id: '$_id.locale', n: { $sum: 1 } } },
      { $sort: { n: -1 } },
    ]).toArray(),
  ]);

  const requesters = new Map(perDay.map((row) => [String(row._id), num(row.n)]));
  const listeners = new Map(listenerDays.map((row) => [String(row._id), num(row.n)]));
  const commandUsers = new Map(commandDays.map((row) => [String(row._id), num(row.n)]));
  const previous = new Set(lastWeek.map(String));
  const returning = thisWeek.filter((user) => previous.has(String(user))).length;

  return {
    days,
    active: {
      requesters: { day: active[0], week: active[2], month: active[4] },
      listeners: { day: active[1], week: active[3], month: active[5] },
    },
    retention: {
      thisWeek: thisWeek.length,
      lastWeek: lastWeek.length,
      returning,
      rate: lastWeek.length ? round((returning / lastWeek.length) * 100) : null,
    },
    series: dayList(since, now).map((day) => ({
      day,
      requesters: requesters.get(day) ?? 0,
      listeners: listeners.get(day) ?? 0,
      commandUsers: commandUsers.get(day) ?? 0,
    })),
    locales: counts(locales),
  };
}

const HOURLY_KEYS = [
  'voice_connect_failures_total',
  'voice_join_refusals_total',
  'voice_reconnects_total',
  'nodelink_load_failures_total',
  'track_errors_total',
  'rest_rate_limited_total',
  'gateway_reconnects_total',
];

function sumPrefixed(values: Record<string, unknown> | undefined, prefix: string): number {
  if (!values) return 0;
  let total = 0;
  for (const [key, value] of Object.entries(values)) {
    if (key === prefix || key.startsWith(`${prefix}|`)) total += num(value);
  }
  return total;
}

function labelled(values: Record<string, unknown> | undefined, prefix: string, target: Map<string, number>): void {
  if (!values) return;
  for (const [key, value] of Object.entries(values)) {
    if (!key.startsWith(`${prefix}|`)) continue;
    const label = key.slice(prefix.length + 1);
    target.set(label, (target.get(label) ?? 0) + num(value));
  }
}

export async function stabilityStats(collection: CollectionSource, days: number, now: Date = new Date()) {
  const since = sinceDays(days, now);
  const [botEvents, restarts, hourly, sessionEnds, regions] = await Promise.all([
    collection('bot_events').aggregate([
      { $match: { at: { $gte: since } } },
      { $group: { _id: { day: dayExpr('at'), type: '$type' }, n: { $sum: 1 } } },
    ]).toArray(),
    collection('bot_events').find({ type: { $in: ['process_start', 'watchdog_exit'] }, at: { $gte: since } }, { sort: { at: -1 }, limit: 40 }).toArray(),
    collection('system_hourly').find({ hour: { $gte: since } }, { sort: { hour: 1 } }).toArray(),
    collection('analytics_events').aggregate([
      { $match: { kind: 'session_end', at: { $gte: since } } },
      {
        $group: {
          _id: '$data.reason',
          n: { $sum: 1 },
          lifetimeSec: { $avg: '$data.lifetimeSec' },
          tracks: { $avg: '$data.tracks' },
          peak: { $avg: '$data.peakListeners' },
        },
      },
      { $sort: { n: -1 } },
    ]).toArray(),
    collection('analytics_events').aggregate([
      { $match: { kind: 'session_end', at: { $gte: since } } },
      { $group: { _id: '$data.voiceRegion', n: { $sum: 1 }, lifetimeSec: { $avg: '$data.lifetimeSec' } } },
      { $sort: { n: -1 } },
    ]).toArray(),
  ]);

  const eventDays = new Map<string, Record<string, number>>();
  const eventTypes = new Set<string>();
  for (const row of botEvents) {
    const id = row._id as { day: string; type: string };
    eventTypes.add(id.type);
    const entry = eventDays.get(id.day) ?? {};
    entry[id.type] = num(row.n);
    eventDays.set(id.day, entry);
  }

  const hours = new Map<string, Record<string, number>>();
  const refusals = new Map<string, number>();
  const connectFailures = new Map<string, number>();
  for (const doc of hourly) {
    const key = (doc.hour as Date).toISOString();
    const entry = hours.get(key) ?? { sessionsMax: 0, sessionsAvg: 0, listenersMax: 0, rssMaxMb: 0, loopP99Max: 0, gatewayLatencyAvg: 0 };
    const samples = Math.max(1, num(doc.samples));
    const gMax = doc.gMax as Record<string, unknown> | undefined;
    const gSum = doc.gSum as Record<string, unknown> | undefined;
    entry.sessionsMax! += num(gMax?.sessions_active);
    entry.sessionsAvg! += round(num(gSum?.sessions_active) / samples);
    entry.listenersMax! += num(gMax?.listeners);
    entry.rssMaxMb = Math.max(entry.rssMaxMb!, round(num(gMax?.process_rss_bytes) / 1_048_576, 0));
    entry.loopP99Max = Math.max(entry.loopP99Max!, round(num(gMax?.event_loop_delay_p99_ms)));
    entry.gatewayLatencyAvg = Math.max(entry.gatewayLatencyAvg!, round(num(gSum?.gateway_heartbeat_latency_ms) / samples, 0));
    const deltas = doc.d as Record<string, unknown> | undefined;
    for (const metric of HOURLY_KEYS) entry[metric] = (entry[metric] ?? 0) + sumPrefixed(deltas, metric);
    labelled(deltas, 'voice_join_refusals_total', refusals);
    labelled(deltas, 'voice_connect_failures_total', connectFailures);
    hours.set(key, entry);
  }

  return {
    days,
    eventTypes: [...eventTypes].sort(),
    eventSeries: dayList(since, now).map((day) => ({ day, ...(eventDays.get(day) ?? {}) })),
    restarts: restarts.map((row) => ({
      at: row.at,
      type: row.type,
      shard: row.shard,
      version: row.version ?? null,
      details: row.details ?? {},
    })),
    hourly: [...hours.entries()].map(([hour, values]) => ({ hour, ...values })),
    voiceRefusals: [...refusals.entries()].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count),
    voiceConnectFailures: [...connectFailures.entries()].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count),
    sessionEnds: sessionEnds.map((row) => ({
      reason: String(row._id ?? 'unknown'),
      count: num(row.n),
      avgMinutes: round(num(row.lifetimeSec) / 60),
      avgTracks: round(num(row.tracks)),
      avgPeakListeners: round(num(row.peak)),
    })),
    regions: regions.map((row) => ({ region: String(row._id ?? 'unknown'), sessions: num(row.n), avgMinutes: round(num(row.lifetimeSec) / 60) })),
  };
}

const SYSTEM_GAUGES = [
  'sessions_active',
  'sessions_playing',
  'listeners',
  'process_rss_bytes',
  'process_heap_used_bytes',
  'event_loop_delay_p99_ms',
  'gateway_heartbeat_latency_ms',
  'mongo_ping_latency_ms',
  'audio_capture_threads',
  'nodelink_up',
];

export async function systemSamples(collection: CollectionSource, hours: number, now: Date = new Date()) {
  const since = new Date(now.getTime() - Math.min(Math.max(1, hours), 24 * 14) * 60 * 60 * 1000);
  const projection: Document = { at: 1, shard: 1, version: 1 };
  for (const key of SYSTEM_GAUGES) projection[`g.${key}`] = 1;
  const docs = await collection('system_samples').find({ at: { $gte: since } }, { projection, sort: { at: 1 } }).toArray();
  const step = docs.length > 4_000 ? Math.ceil(docs.length / 4_000) : 1;
  return {
    hours,
    gauges: SYSTEM_GAUGES,
    samples: docs.filter((_, index) => index % step === 0).map((doc) => ({
      at: doc.at,
      shard: num(doc.shard),
      version: doc.version ?? null,
      ...(doc.g as Record<string, number>),
    })),
  };
}
