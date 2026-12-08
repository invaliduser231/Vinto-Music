import test from 'node:test';
import assert from 'node:assert/strict';

import { buildPlayLogEntry, PlayLogRecorder } from '../src/bot/services/playLogRecorder.ts';
import { PlayLogStore, type PlayLogEntry } from '../src/bot/services/playLogStore.ts';
import { buildRecapContent, parseChartArgs, registerPlayLogCommands, replyPlayLogCharts } from '../src/bot/commands/playLogCommands.ts';
import { CommandRegistry } from '../src/bot/commandRegistry.ts';
import { createTranslator } from '../src/i18n/index.ts';

const now = new Date('2026-12-08T20:00:00Z');
const session = { guildId: '111111', connection: { channelId: '222222' } };

test('a finished track becomes one play log entry with its listeners', () => {
  const entry = buildPlayLogEntry({
    session,
    track: { title: 'Daft Punk - Around the World', url: 'https://x/1', source: 'youtube', duration: '7:09', requestedBy: '333333' },
    elapsedSeconds: 200,
    endReason: 'error',
  }, ['333333', '444444', 'bot', '444444'], 'bot', now);

  assert.deepEqual(entry, {
    guildId: '111111',
    requestedBy: '333333',
    listeners: ['333333', '444444'],
    title: 'Around the World',
    artist: 'Daft Punk',
    url: 'https://x/1',
    source: 'youtube',
    playedMs: 200_000,
    durationMs: 429_000,
    endReason: 'error',
    counted: true,
    playedAt: now,
  });
});

test('short plays are logged but not counted, seek restarts and tracks without a guild are skipped', () => {
  const track = { title: 'Song', requestedBy: '333333' };
  const short = buildPlayLogEntry({ session, track, elapsedSeconds: 10, skipped: true }, [], null, now);
  assert.equal(short?.counted, false);
  assert.equal(short?.endReason, 'skipped');
  assert.equal(short?.durationMs, null);
  assert.equal(buildPlayLogEntry({ session, track, elapsedSeconds: 100, seekRestart: true }, [], null, now), null);
  assert.equal(buildPlayLogEntry({ session: null, track, elapsedSeconds: 100 }, [], null, now), null);
});

test('the payload length wins over the track label and a natural end defaults to finished', () => {
  const entry = buildPlayLogEntry({ session, track: { title: 'Song', duration: '3:00' }, elapsedSeconds: 40, durationSeconds: 181 }, [], null, now);
  assert.equal(entry?.durationMs, 181_000);
  assert.equal(entry?.endReason, 'finished');
  assert.equal(entry?.counted, true);
});

test('startup errors are logged as uncounted error entries', async () => {
  const written: PlayLogEntry[] = [];
  const handlers = new Map<string, (payload?: unknown) => void>();
  const recorder = new PlayLogRecorder({
    store: { record: async (entry) => { written.push(entry); } },
    listenersIn: () => [],
    now: () => now,
  });
  recorder.bind({ on: (event, listener) => handlers.set(event, listener as (payload?: unknown) => void) });
  handlers.get('trackError')?.({ session, track: { title: 'Song', duration: '4:00' }, error: new Error('x') });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(written.length, 1);
  assert.equal(written[0]?.endReason, 'error');
  assert.equal(written[0]?.counted, false);
  assert.equal(written[0]?.playedMs, 0);
  assert.equal(written[0]?.durationMs, 240_000);
});

test('chart and recap queries only match counted plays', async () => {
  const pipelines: Array<Array<Record<string, unknown>>> = [];
  const store = new PlayLogStore({
    collection: {
      insertOne: async () => null,
      aggregate: (pipeline) => {
        pipelines.push(pipeline);
        return { toArray: async () => [] };
      },
    },
  });
  await store.topTracks({ guildId: '111111' });
  await store.topArtists({});
  await store.userRecap('333333', {});
  await store.djRank('111111', '333333', null);
  assert.ok(pipelines.length >= 7);
  for (const pipeline of pipelines) {
    const match = pipeline[0]?.$match as Record<string, unknown> | undefined;
    assert.deepEqual(match?.counted, { $ne: false });
  }
});

test('autoplay tracks are logged without a requester', () => {
  const entry = buildPlayLogEntry({ session, track: { title: 'Song', requestedBy: 'autoplay' }, elapsedSeconds: 60 }, ['444444'], null, now);
  assert.equal(entry?.requestedBy, null);
  assert.equal(entry?.title, 'Song');
});

test('the recorder writes entries for track ends', async () => {
  const written: unknown[] = [];
  const recorder = new PlayLogRecorder({
    store: { record: async (entry) => { written.push(entry); } },
    listenersIn: () => ['444444'],
    now: () => now,
  });
  await recorder.handleTrackEnd({ session, track: { title: 'Song' }, elapsedSeconds: 45 });
  assert.equal(written.length, 1);
});

test('chart arguments accept named periods, days, global and a user', () => {
  assert.deepEqual(parseChartArgs([], 7), { days: 7, global: false, userId: null });
  assert.deepEqual(parseChartArgs(['month', 'global'], 7), { days: 30, global: true, userId: null });
  assert.deepEqual(parseChartArgs(['all'], 7), { days: null, global: false, userId: null });
  assert.deepEqual(parseChartArgs(['14'], 7), { days: 14, global: false, userId: null });
  assert.deepEqual(parseChartArgs(['<@123456789>', 'week'], 365), { days: 7, global: false, userId: '123456789' });
  assert.equal(parseChartArgs(['9999'], 7).days, 400);
  assert.throws(() => parseChartArgs(['soon'], 7));
});

test('charts list tracks with artist and bold plays in the description', async () => {
  const replies: Array<{ text: string; title?: string | null }> = [];
  const longTitle = 'T'.repeat(150);
  const ctx = {
    guildId: '111111',
    args: [],
    t: createTranslator('en'),
    reply: {
      async info(text: string, _fields: unknown, options?: { title?: string | null }) {
        replies.push({ text, title: options?.title ?? null });
      },
      async warning() {},
    },
  };
  const playLog = {
    topTracks: async () => [
      { title: 'Kavinsky - Nightcall (Official Video)', url: 'https://example.com/n', artist: 'Kavinsky', plays: 12 },
      ...Array.from({ length: 9 }, (_, i) => ({ title: `${longTitle}${i}`, url: null, artist: null, plays: 9 - i })),
    ],
    topArtists: async () => [{ artist: 'Radiohead', plays: 31 }, { artist: 'Burial', plays: 11 }],
  };

  await replyPlayLogCharts(ctx as never, playLog as never);

  const reply = replies[0]!;
  assert.equal(reply.title, 'Most played here, last 7 days');
  const lines = reply.text.split('\n');
  assert.equal(lines[0], '1. [Nightcall](<https://example.com/n>), Kavinsky **12**');
  assert.match(lines[1] ?? '', /^2\. T+0 \*\*9\*\*$/);
  assert.equal(lines.at(-1), '-# Artists: Radiohead 31, Burial 11');
  assert.ok(reply.text.length <= 3900);
});

test('wrapped leads with the hours and fills one row with artist, hour and rank', async () => {
  const registry = new CommandRegistry();
  registerPlayLogCommands(registry);
  const execute = registry.resolve('wrapped')?.execute as ((ctx: unknown) => Promise<void>) | undefined;
  assert.ok(execute);
  const replies: Array<{ text: string; fields: Array<{ name: string; value: string; inline?: boolean }>; title?: string | null }> = [];

  await execute({
    guildId: '111111',
    authorId: '444444',
    args: ['year'],
    message: { author: { id: '444444', username: 'rainer_x', global_name: 'rainer' }, member: { nick: null } },
    t: createTranslator('en'),
    playLog: {
      userRecap: async () => ({
        listenedMs: 214.3 * 3_600_000,
        heard: 1820,
        requested: 312,
        topTracks: [{ title: 'Teardrop', url: null, artist: 'Massive Attack', plays: 14 }],
        topArtist: { artist: 'Radiohead', plays: 96 },
        peakHourUtc: 20,
        firstPlayedAt: null,
      }),
      djRank: async () => ({ rank: 3, total: 41 }),
    },
    reply: {
      async info(text: string, fields: Array<{ name: string; value: string; inline?: boolean }>, options?: { title?: string | null }) {
        replies.push({ text, fields, title: options?.title ?? null });
      },
      async warning() {},
    },
  });

  const reply = replies[0]!;
  assert.equal(reply.title, 'rainer, last 365 days');
  assert.equal(reply.text, '## 214 hours\n-# 1,820 tracks heard, 312 of them requested by <@444444>.');
  assert.deepEqual(reply.fields.map((field) => field.name), ['Top artist', 'Usually at', 'DJ rank', 'Top tracks']);
  assert.equal(reply.fields[0]?.value, 'Radiohead\n-# 96 plays');
  assert.equal(reply.fields[2]?.value, '#3\n-# of 41 here');
  assert.equal(reply.fields[3]?.value, '1. **Teardrop**, Massive Attack (14)');
});

test('the weekly recap uses the chart layout with requesters in the muted line', () => {
  const content = buildRecapContent(createTranslator('en'), {
    playCount: 42,
    topTracks: [{ title: 'Teardrop', plays: 5 }],
    topRequesters: [{ userId: '1', plays: 7 }, { userId: '2', plays: 3 }],
  });
  assert.equal(content.title, 'This week here');
  assert.equal(content.description, '1. Teardrop **5**\n\n-# 42 plays, most requests from <@1> 7, <@2> 3');
});
