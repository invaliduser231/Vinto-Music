import test from 'node:test';
import assert from 'node:assert/strict';

import { buildPlayLogEntry, PlayLogRecorder } from '../src/bot/services/playLogRecorder.ts';
import { PlayLogStore, type PlayLogEntry } from '../src/bot/services/playLogStore.ts';
import { parseChartArgs, replyPlayLogCharts } from '../src/bot/commands/playLogCommands.ts';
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

test('chart fields end on a whole line when the titles are long', async () => {
  const fields: Array<{ name: string; value: string }> = [];
  const longTitle = 'T'.repeat(150);
  const ctx = {
    guildId: '111111',
    args: [],
    t: createTranslator('en'),
    reply: {
      async info(_text: string, replyFields: Array<{ name: string; value: string }>) {
        fields.push(...replyFields);
      },
      async warning() {},
    },
  };
  const playLog = {
    topTracks: async () => Array.from({ length: 10 }, (_, i) => ({ title: `${longTitle}${i}`, url: null, plays: 10 - i })),
    topArtists: async () => [{ artist: 'Artist', plays: 3 }],
  };

  await replyPlayLogCharts(ctx as never, playLog as never);

  const tracks = fields[0]?.value ?? '';
  assert.ok(tracks.length <= 1024);
  for (const line of tracks.split('\n')) {
    assert.match(line, /^(\d+\. T+\d \(\d+\)|\.\.\.and \d+ more)$/);
  }
});
