const DAY_MS = 24 * 60 * 60 * 1000;

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function days(count: number): string[] {
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  return Array.from({ length: count }, (_, index) => new Date(today.getTime() - (count - 1 - index) * DAY_MS).toISOString().slice(0, 10));
}

const GUILD_NAMES = [
  'Lofi Corner', 'Brasil Gamer', 'Nightcore Lounge', 'The Study Hall', 'Café Fluxer', 'Pixel Pirates', 'Anime Paradise',
  'Rock Bunker', 'Sakura Garden', 'Vibes Only', 'Midnight Radio', 'Gaming Hub DE', 'K-Pop Stans', 'Chill Zone',
  'Synthwave City', 'Fortnite Squad', 'Minecraft Builders', 'Jazz Club', 'Trap House', 'The Library', 'Discordia',
  'Memes & Music', 'Valorant Crew', 'Ruhrpott Runde', 'Hip Hop Heads', 'Indie Garage', 'Retro Arcade', 'Phonk Drift',
];
const TRACKS: Array<[string, string, string]> = [
  ['Blinding Lights', 'The Weeknd', 'spotify'], ['Gusttavo Lima - Lodged Bullet', 'Gusttavo Lima', 'youtube'], ['Last Christmas', 'Wham!', 'spotify'],
  ['Espresso', 'Sabrina Carpenter', 'deezer'], ['Idol', 'YOASOBI', 'youtube'], ['Murder In My Mind', 'Kordhell', 'soundcloud'],
  ['Die With A Smile', 'Lady Gaga, Bruno Mars', 'spotify'], ['Sunshine Live', 'Radio', 'radio-stream'], ['APT.', 'ROSÉ, Bruno Mars', 'youtube'],
  ['Lass mich frei', 'Kontra K', 'spotify'], ['Nightcall', 'Kavinsky', 'deezer'], ['Bohemian Rhapsody', 'Queen', 'youtube'],
];
const COMMANDS = ['play', 'skip', 'queue', 'np', 'stop', 'pause', 'volume', 'lyrics', 'radio', 'playlist', 'loop', 'shuffle', 'help', 'filter', 'join', '247'];
const SOURCES = ['youtube', 'spotify', 'deezer', 'soundcloud', 'radio-stream', 'applemusic'];

function guildId(index: number): string {
  return String(1474874137937518680n + BigInt(index) * 4194304n * 7919n);
}

function overview(count: number) {
  const rand = random(7);
  let guilds = 2580;
  let members = 46100;
  const series = days(count).map((day, index) => {
    const joins = Math.round(6 + rand() * 14 + (index % 7 === 5 ? 8 : 0));
    const leaves = Math.round(2 + rand() * 8);
    guilds += joins - leaves;
    members += Math.round((joins - leaves) * 18 + rand() * 40);
    const weekend = [5, 6].includes(new Date(`${day}T00:00:00Z`).getUTCDay()) ? 1.25 : 1;
    const plays = Math.round((1700 + rand() * 600) * weekend);
    return {
      day,
      guilds,
      members,
      peakSessions: Math.round((44 + rand() * 18) * weekend),
      peakListeners: Math.round((58 + rand() * 26) * weekend),
      joins,
      leaves,
      commands: Math.round(plays * 1.6 + rand() * 300),
      commandErrors: Math.round(rand() * 12),
      commandUsers: Math.round(plays * 0.18),
      plays,
      listeningHours: Math.round(plays * 0.055 * 10) / 10,
      activeGuilds: Math.round(260 + rand() * 80),
      activeUsers: Math.round(plays * 0.21),
    };
  });
  return { days: count, registry: { active: guilds, ever: guilds + 940, left: 940, members }, series };
}

function guildRows() {
  const rand = random(11);
  return GUILD_NAMES.map((name, index) => {
    const active = index % 9 !== 4;
    const joinedAt = new Date(Date.now() - (5 + rand() * 120) * DAY_MS);
    const plays = Math.round(rand() ** 2 * 4200);
    return {
      id: guildId(index),
      name,
      icon: null,
      memberCount: Math.round(40 + rand() ** 3 * 9000),
      active,
      joinedAt,
      joinedKnown: true,
      firstSeenAt: joinedAt,
      leftAt: active ? null : new Date(joinedAt.getTime() + rand() * 4 * DAY_MS),
      joins: index % 11 === 3 ? 2 : 1,
      leaves: active ? (index % 11 === 3 ? 1 : 0) : 1,
      shard: index % 2,
      plays,
      listeningHours: Math.round(plays * 0.06 * 10) / 10,
      commands: Math.round(plays * 1.4),
      lastPlayedAt: plays ? new Date(Date.now() - rand() * 3 * DAY_MS) : null,
      blocked: index === 13,
    };
  });
}

function guilds(params: URLSearchParams) {
  const status = params.get('status') ?? 'active';
  const sort = params.get('sort') ?? 'members';
  const q = String(params.get('q') ?? '').toLowerCase();
  let rows = guildRows().filter((row) => (status === 'all' ? true : status === 'left' ? !row.active : row.active));
  if (q) rows = rows.filter((row) => row.name.toLowerCase().includes(q) || row.id === q);
  const key: Record<string, (row: ReturnType<typeof guildRows>[number]) => number | string> = {
    members: (row) => row.memberCount,
    plays: (row) => row.plays,
    listening: (row) => row.listeningHours,
    commands: (row) => row.commands,
    joined: (row) => row.joinedAt.getTime(),
    left: (row) => row.leftAt?.getTime() ?? 0,
    name: (row) => row.name.toLowerCase(),
  };
  const read = key[sort] ?? key.members!;
  rows.sort((a, b) => (sort === 'name' ? String(read(a)).localeCompare(String(read(b))) : Number(read(b)) - Number(read(a))));
  return { total: rows.length, offset: 0, limit: 50, sort, status, days: 30, guilds: rows };
}

function guild(params: URLSearchParams, count: number) {
  const id = String(params.get('guildId'));
  const row = guildRows().find((entry) => entry.id === id) ?? guildRows()[0]!;
  const rand = random(Number(id.slice(-6)));
  let members = row.memberCount - 120;
  return {
    guildId: row.id,
    days: count,
    blocked: row.blocked,
    registry: { _id: row.id, name: row.name, memberCount: row.memberCount, active: row.active, joinedAt: row.joinedAt, firstSeenAt: row.firstSeenAt, leftAt: row.leftAt, joins: row.joins, leaves: row.leaves, shard: row.shard, ownerHash: 'Qm9vZ2FsbG9vMTIzNDU2', backfilled: false },
    config: { prefix: '!', settings: { language: 'pt-BR', stayInVoiceEnabled: row.plays > 2000, volumePercent: 80, djRoleIds: [], commandChannelIds: [] }, createdAt: row.joinedAt, updatedAt: new Date() },
    events: [
      { kind: 'join', at: row.joinedAt, name: row.name, memberCount: row.memberCount - 200, rejoin: false, detectedBy: 'gateway' },
      ...(row.leftAt ? [{ kind: 'leave', at: row.leftAt, name: row.name, memberCount: row.memberCount, stayedSec: 3 * 86400, detectedBy: 'gateway' }] : []),
    ],
    series: days(count).map((day) => {
      members += Math.round(rand() * 9 - 2);
      const plays = Math.round(rand() * 160);
      return { day, members, plays, listeningHours: Math.round(plays * 0.06 * 10) / 10, requesters: Math.round(plays / 9) };
    }),
    topTracks: TRACKS.slice(0, 10).map(([title, artist, source], index) => ({ title, artist, source, plays: 90 - index * 7 })),
    sources: SOURCES.slice(0, 4).map((source, index) => ({ source, plays: 900 - index * 210 })),
    commands: COMMANDS.slice(0, 10).map((command, index) => ({ command, count: 1200 - index * 110, errors: index === 0 ? 4 : 0 })),
    sessions: [
      { reason: 'idle_timeout', count: 41, avgMinutes: 54.2, peakListeners: 9 },
      { reason: 'manual_command', count: 22, avgMinutes: 38.5, peakListeners: 7 },
      { reason: 'removed_from_voice', count: 6, avgMinutes: 12.1, peakListeners: 3 },
    ],
    errors: [
      { at: new Date(Date.now() - 3_600_000), source: 'youtube', urlHost: 'youtube.com', title: 'MURATİZM - AMI', error: 'NodeLink stream failed (500): Failed to get a working track URL' },
    ],
  };
}

function growth(count: number) {
  const data = overview(count);
  const rows = guildRows();
  const rand = random(21);
  return {
    days: count,
    series: data.series.map(({ day, joins, leaves }) => ({ day, joins, leaves })),
    recentJoins: rows.slice(0, 14).map((row, index) => ({ guildId: row.id, name: row.name, memberCount: row.memberCount, at: new Date(Date.now() - index * 5 * 3_600_000), rejoin: index === 3, stayedSec: null, detectedBy: 'gateway', played: index % 3 !== 1 })),
    recentLeaves: rows.slice(14).map((row, index) => ({ guildId: row.id, name: row.name, memberCount: row.memberCount, at: new Date(Date.now() - index * 7 * 3_600_000), rejoin: false, stayedSec: Math.round(rand() * 20 * 86400), detectedBy: index === 2 ? 'ready' : 'gateway', played: index % 2 === 0 })),
    stay: [
      { label: '< 1 hour', count: 18 },
      { label: '< 1 day', count: 31 },
      { label: '< 1 week', count: 44 },
      { label: '< 1 month', count: 29 },
      { label: '1 month +', count: 12 },
    ],
    stayUnknown: 4,
    cohorts: Array.from({ length: Math.min(8, Math.ceil(count / 7)) }, (_, index) => {
      const joined = Math.round(60 + rand() * 50);
      const week = new Date(Date.now() - (7 - index) * 7 * DAY_MS).toISOString().slice(0, 10);
      return { week, joined, stillActive: Math.round(joined * (0.62 + rand() * 0.25)), played: Math.round(joined * (0.45 + rand() * 0.2)), members: joined * 140 };
    }),
  };
}

function commands(count: number) {
  const rand = random(31);
  const stats = COMMANDS.map((command, index) => {
    const total = Math.round(26000 / (index + 1.4));
    const errors = Math.round(total * (index === 0 ? 0.004 : rand() * 0.002));
    return {
      command,
      count: total,
      success: Math.round(total * 0.93),
      validation: Math.round(total * 0.06),
      errors,
      guilds: Math.round(total / 18),
      users: Math.round(total / 6),
      avgMs: Math.round(command === 'play' ? 1480 : 120 + rand() * 300),
      p50Ms: Math.round(command === 'play' ? 1100 : 90 + rand() * 120),
      p95Ms: Math.round(command === 'play' ? 3900 : 400 + rand() * 600),
      lastAt: new Date(Date.now() - rand() * 600_000),
    };
  });
  const top = COMMANDS.slice(0, 8);
  return {
    days: count,
    total: stats.reduce((sum, row) => sum + row.count, 0),
    commands: stats,
    topCommands: top,
    series: days(count).map((day) => {
      const entry: Record<string, string | number> = { day };
      let total = 0;
      top.forEach((command, index) => {
        const value = Math.round((1400 / (index + 1.3)) * (0.8 + rand() * 0.4));
        entry[command] = value;
        total += value;
      });
      entry.other = Math.round(300 + rand() * 80);
      entry.total = total + Number(entry.other);
      return entry;
    }),
    prefixes: [{ key: 'default', count: 61200 }, { key: 'custom', count: 21400 }, { key: 'mention', count: 2300 }, { key: 'dm', count: 120 }],
    argKinds: [{ key: 'text', count: 39000 }, { key: 'none', count: 31000 }, { key: 'url', count: 12100 }, { key: 'number', count: 3100 }, { key: 'mention', count: 400 }],
    urlHosts: [{ key: 'youtube.com', count: 5200 }, { key: 'open.spotify.com', count: 3900 }, { key: 'youtu.be', count: 1400 }, { key: 'deezer.com', count: 610 }, { key: 'soundcloud.com', count: 540 }, { key: 'music.apple.com', count: 220 }],
    locales: [{ key: 'pt-BR', count: 31000 }, { key: 'en', count: 24000 }, { key: 'de', count: 9100 }, { key: 'ja', count: 6400 }, { key: 'es', count: 5100 }, { key: 'tr', count: 3000 }],
    outcomes: [{ key: 'success', count: 79300 }, { key: 'validation_error', count: 5100 }, { key: 'wrong_channel', count: 600 }, { key: 'internal_error', count: 110 }, { key: 'bot_timed_out', count: 40 }],
    recentErrors: [
      { at: new Date(Date.now() - 900_000), guildId: guildId(2), command: 'play', outcome: 'internal_error', error: 'No local participant available.', durationMs: 8120 },
      { at: new Date(Date.now() - 7_200_000), guildId: guildId(5), command: 'lyrics', outcome: 'internal_error', error: 'Lyrics provider timed out', durationMs: 5003 },
    ],
  };
}

function playback(count: number) {
  const rand = random(41);
  const sources = SOURCES.map((source, index) => ({ source, plays: Math.round(30000 / (index + 1.2)), listeningHours: Math.round(1800 / (index + 1.2)), earlySkips: Math.round(2400 / (index + 1.5)), errors: Math.round(90 / (index + 1)) }));
  return {
    days: count,
    totals: { plays: sources.reduce((sum, row) => sum + row.plays, 0), listeningHours: 4820, avgTrackMinutes: 3.7, guilds: 812, uniqueTracks: 21400 },
    sources,
    sourceSeries: days(count).map((day) => {
      const entry: Record<string, string | number> = { day };
      SOURCES.forEach((source, index) => { entry[source] = Math.round((1000 / (index + 1.2)) * (0.8 + rand() * 0.4)); });
      return entry;
    }),
    sourceKeys: SOURCES,
    topTracks: TRACKS.map(([title, artist, source], index) => ({ title, artist, source, plays: Math.round(640 / (index + 1)), guilds: Math.round(90 / (index + 1)) })),
    topArtists: TRACKS.map(([, artist], index) => ({ artist, plays: Math.round(900 / (index + 1)), guilds: Math.round(120 / (index + 1)) })),
    endReasons: [{ key: 'finished', count: 41000 }, { key: 'skipped', count: 22000 }, { key: 'stopped', count: 6100 }, { key: 'disconnected', count: 2100 }, { key: 'replaced', count: 900 }, { key: 'error', count: 410 }],
    heatmap: Array.from({ length: 7 * 24 }, (_, index) => {
      const weekday = Math.floor(index / 24) + 1;
      const hour = index % 24;
      const wave = Math.sin(((hour - 4) / 24) * Math.PI * 2) * 0.5 + 0.5;
      return { weekday, hour, count: Math.round((40 + wave * 220) * (weekday >= 6 ? 1.3 : 1) * (0.85 + rand() * 0.3)) };
    }),
    errorsBySource: [{ key: 'youtube', count: 210 }, { key: 'spotify', count: 96 }, { key: 'deezer', count: 41 }, { key: 'radio-stream', count: 12 }],
    errorMessages: [
      { error: 'NodeLink stream failed (500): No suitable alternative found', count: 88, lastAt: new Date() },
      { error: 'NodeLink stream failed (500): Failed to get a working track URL', count: 61, lastAt: new Date() },
      { error: 'Voice room is not connected.', count: 19, lastAt: new Date() },
    ],
    recentErrors: [
      { at: new Date(Date.now() - 600_000), guildId: guildId(1), source: 'spotify', urlHost: 'open.spotify.com', title: 'Worth My Time', error: 'NodeLink stream failed (500): No suitable alternative found' },
    ],
  };
}

function users(count: number) {
  const rand = random(51);
  return {
    days: count,
    active: { requesters: { day: 412, week: 1840, month: 5210 }, listeners: { day: 1130, week: 4720, month: 12300 } },
    retention: { thisWeek: 1840, lastWeek: 1710, returning: 1020, rate: 59.6 },
    series: days(count).map((day) => ({ day, requesters: Math.round(360 + rand() * 120), listeners: Math.round(980 + rand() * 300), commandUsers: Math.round(420 + rand() * 130) })),
    locales: [{ key: 'pt-BR', count: 2100 }, { key: 'en', count: 1600 }, { key: 'de', count: 640 }, { key: 'ja', count: 410 }, { key: 'es', count: 300 }],
  };
}

function stability(count: number) {
  const rand = random(61);
  const types = ['gateway_disconnect', 'gateway_reconnect', 'nodelink_down', 'nodelink_up', 'process_start', 'shutdown', 'voice_reconnect_failed'];
  const hours = Math.min(count, 14) * 24;
  return {
    days: count,
    eventTypes: types,
    eventSeries: days(count).map((day, index) => ({ day, gateway_disconnect: Math.round(rand() * 4), gateway_reconnect: Math.round(rand() * 4), process_start: index % 9 === 0 ? 2 : 0, shutdown: index % 9 === 0 ? 2 : 0, voice_reconnect_failed: Math.round(rand() * 20), nodelink_down: index === count - 6 ? 1 : 0, nodelink_up: index === count - 6 ? 1 : 0 })),
    restarts: [
      { at: new Date(Date.now() - 2 * DAY_MS), type: 'process_start', shard: 0, version: '0.22.1', details: { previousUptimeSeconds: 432000 } },
      { at: new Date(Date.now() - 2 * DAY_MS), type: 'process_start', shard: 1, version: '0.22.1', details: { previousUptimeSeconds: 431800 } },
    ],
    hourly: Array.from({ length: hours }, (_, index) => {
      const hour = new Date(Date.now() - (hours - index) * 3_600_000);
      hour.setUTCMinutes(0, 0, 0);
      const wave = Math.sin(((hour.getUTCHours() - 4) / 24) * Math.PI * 2) * 0.5 + 0.5;
      return {
        hour: hour.toISOString(),
        sessionsMax: Math.round(30 + wave * 30 + rand() * 4),
        sessionsAvg: Math.round(26 + wave * 26),
        listenersMax: Math.round(40 + wave * 50),
        rssMaxMb: Math.round(820 + rand() * 120 + (index % 120)),
        loopP99Max: Math.round((12 + rand() * 30) * 10) / 10,
        gatewayLatencyAvg: Math.round(96 + rand() * 8),
        voice_connect_failures_total: Math.round(rand() * 2),
        voice_join_refusals_total: Math.round(rand() * 1.4),
        voice_reconnects_total: Math.round(rand() * 6),
        nodelink_load_failures_total: Math.round(rand() * 3),
        track_errors_total: Math.round(rand() * 4),
        rest_rate_limited_total: Math.round(rand() * 1.2),
        gateway_reconnects_total: Math.round(rand() * 0.6),
      };
    }),
    voiceRefusals: [{ label: 'code=missing_connect', count: 41 }, { label: 'code=channel_full', count: 12 }, { label: 'code=timed_out', count: 4 }],
    voiceConnectFailures: [{ label: 'reason=timeout', count: 33 }, { label: 'reason=signal', count: 9 }],
    sessionEnds: [
      { reason: 'idle_timeout', count: 1840, avgMinutes: 46.1, avgTracks: 11.2, avgPeakListeners: 2.4 },
      { reason: 'manual_command', count: 920, avgMinutes: 31.4, avgTracks: 8.1, avgPeakListeners: 2.1 },
      { reason: 'removed_from_voice', count: 410, avgMinutes: 18.9, avgTracks: 4.6, avgPeakListeners: 1.8 },
      { reason: 'shutdown', count: 96, avgMinutes: 300.2, avgTracks: 62.1, avgPeakListeners: 4.3 },
      { reason: 'guild_left', count: 3, avgMinutes: 640.1, avgTracks: 120, avgPeakListeners: 0 },
    ],
    regions: [{ region: 'gru', sessions: 1520, avgMinutes: 41.2 }, { region: 'iad', sessions: 980, avgMinutes: 39.1 }, { region: 'fra', sessions: 640, avgMinutes: 36.4 }, { region: 'sin', sessions: 210, avgMinutes: 22.8 }, { region: 'nrt', sessions: 160, avgMinutes: 44.0 }],
  };
}

function system(hours: number) {
  const rand = random(71);
  const samples = [];
  const count = Math.min(hours, 48) * 12;
  for (let index = 0; index < count; index += 1) {
    const at = new Date(Date.now() - (count - index) * 5 * 60_000);
    for (const shard of [0, 1]) {
      samples.push({ at, shard, version: '0.22.1', sessions_active: Math.round((shard ? 15 : 32) + rand() * 4), listeners: Math.round((shard ? 20 : 41) + rand() * 6), process_rss_bytes: (shard ? 500 : 900) * 1_048_576 + rand() * 40_000_000, event_loop_delay_p99_ms: 10 + rand() * 20, gateway_heartbeat_latency_ms: 96 + rand() * 6 });
    }
  }
  return { hours, gauges: [], samples };
}

function live() {
  const rand = random(81);
  return {
    shards: [
      { shardId: 0, shardCount: 2, version: '0.22.1', startedAt: new Date(Date.now() - 2 * DAY_MS), guilds: 1361, rssMb: 902, heapMb: 214 },
      { shardId: 1, shardCount: 2, version: '0.22.1', startedAt: new Date(Date.now() - 2 * DAY_MS), guilds: 1355, rssMb: 503, heapMb: 160 },
    ],
    sessions: guildRows().slice(0, 18).map((row, index) => {
      const [title, artist, source] = TRACKS[index % TRACKS.length]!;
      return {
        shardId: row.shard,
        guildId: row.id,
        guildName: row.name,
        channelId: String(index),
        channelName: index % 3 === 0 ? 'Music' : index % 3 === 1 ? 'General' : 'Lounge',
        connected: true,
        endpoint: ['wss://f54834f.gru.fluxer.media', 'wss://a11.iad.fluxer.media', 'wss://b2.fra.fluxer.media'][index % 3],
        listeners: Math.round(rand() * 9),
        playing: index % 5 !== 2,
        paused: index % 5 === 2,
        track: { title, artist, source, url: null, duration: null },
        queue: Math.round(rand() * 40),
        volume: 100,
        loop: 'off',
        stayInVoice: index % 4 === 0,
        startedAt: new Date(Date.now() - rand() * 8 * 3_600_000),
      };
    }),
  };
}

export function adminPreviewResponse(route: string, params: URLSearchParams): unknown {
  const count = Math.min(400, Math.max(1, Number.parseInt(params.get('days') ?? '30', 10) || 30));
  switch (route) {
    case 'overview': return overview(count);
    case 'guilds': return guilds(params);
    case 'guild': return guild(params, count);
    case 'growth': return growth(count);
    case 'commands': return commands(count);
    case 'playback': return playback(count);
    case 'users': return users(count);
    case 'stability': return stability(count);
    case 'system': return system(Number.parseInt(params.get('hours') ?? '24', 10) || 24);
    case 'live': return live();
    case 'audit': return {
      entries: [
        { at: new Date(Date.now() - 3_600_000), adminId: '0', action: 'guild_block', target: guildId(13), details: { reason: 'spam', blocked: true, left: true }, ok: true },
        { at: new Date(Date.now() - 86_400_000), adminId: '0', action: 'announce', target: null, details: { sent: 41, failed: 2 }, ok: true },
      ],
    };
    case 'state': return {
      maintenance: { enabled: false, message: null, updatedAt: null },
      blocks: [{ type: 'guild', targetId: guildId(13), reason: 'spam', createdAt: new Date(Date.now() - 3_600_000), createdBy: '0', name: GUILD_NAMES[13] }],
    };
    default: return null;
  }
}
