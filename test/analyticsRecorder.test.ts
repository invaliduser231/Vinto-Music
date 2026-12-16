import test from 'node:test';
import assert from 'node:assert/strict';

import { AnalyticsRecorder, describeArgs, errorSummary, urlHost, type AnalyticsEvent } from '../src/analytics/analyticsRecorder.ts';
import { createUserHasher } from '../src/analytics/userHash.ts';
import { voiceRegion } from '../src/app/analyticsBinding.ts';

function createRecorder() {
  const written: AnalyticsEvent[] = [];
  const recorder = new AnalyticsRecorder({
    collection: { insertMany: async (docs: AnalyticsEvent[]) => { written.push(...docs); } },
    shard: 1,
    version: '9.9.9',
    hashUser: createUserHasher('secret-for-tests'),
    now: () => new Date('2026-12-16T12:00:00Z'),
    flushDelayMs: 0,
  });
  return { recorder, written };
}

test('arguments are described by shape, never by content', () => {
  assert.deepEqual(describeArgs([]), { argKind: 'none', argCount: 0, urlHost: null });
  assert.deepEqual(describeArgs(['https://www.YouTube.com/watch?v=abc']), { argKind: 'url', argCount: 1, urlHost: 'youtube.com' });
  assert.deepEqual(describeArgs(['never', 'gonna', 'give']), { argKind: 'text', argCount: 3, urlHost: null });
  assert.deepEqual(describeArgs(['1:30']), { argKind: 'number', argCount: 1, urlHost: null });
  assert.deepEqual(describeArgs(['<@123456789>']), { argKind: 'mention', argCount: 1, urlHost: null });
  assert.equal(urlHost('not a url'), null);
});

test('error summaries drop urls and are capped', () => {
  assert.equal(errorSummary(new Error('failed https://cdn.example.com/a?token=1 twice')), 'failed <url> twice');
  assert.equal(errorSummary('x'.repeat(400))?.length, 160);
  assert.equal(errorSummary(null), null);
});

test('user ids are hashed with the secret and stay stable', () => {
  const hash = createUserHasher('secret-for-tests');
  const other = createUserHasher('another-secret');
  assert.equal(hash('1474874137937518680'), hash('1474874137937518680'));
  assert.notEqual(hash('1474874137937518680'), other('1474874137937518680'));
  assert.notEqual(hash('1474874137937518680'), '1474874137937518680');
  assert.equal(hash('not-a-snowflake'), null);
  assert.equal(createUserHasher(null)('1474874137937518680'), null);
});

test('a command is recorded with outcome, timing and argument shape', async () => {
  const { recorder, written } = createRecorder();
  recorder.recordCommand({
    command: 'play',
    alias: 'p',
    outcome: 'success',
    guildId: '1474874137937518680',
    userId: '1485394316330348923',
    args: ['https://open.spotify.com/track/1'],
    durationMs: 812.4,
    locale: 'de',
    prefixKind: 'custom',
  });
  await recorder.drain(1_000);

  assert.equal(written.length, 1);
  const [event] = written;
  assert.equal(event!.kind, 'command');
  assert.equal(event!.shard, 1);
  assert.equal(event!.version, '9.9.9');
  assert.equal(event!.guildId, '1474874137937518680');
  assert.ok(event!.userHash && event!.userHash !== '1485394316330348923');
  assert.deepEqual(event!.data, {
    command: 'play',
    alias: 'p',
    outcome: 'success',
    durationMs: 812,
    argKind: 'url',
    argCount: 1,
    urlHost: 'open.spotify.com',
    locale: 'de',
    prefixKind: 'custom',
    error: null,
  });
});

test('session ends and track errors keep their context', async () => {
  const { recorder, written } = createRecorder();
  recorder.recordSessionEnd({ guildId: '1', channelId: '2', reason: 'idle_timeout', lifetimeSec: 61.6, stayInVoice: false, tracks: 3, peakListeners: 4, voiceRegion: 'gru' });
  recorder.recordTrackError({ guildId: '1', source: 'youtube', url: 'https://youtube.com/watch?v=x', title: 'Song', error: new Error('NodeLink stream failed (500)') });
  await recorder.drain(1_000);

  assert.deepEqual(written.map((event) => event.kind), ['session_end', 'track_error']);
  assert.deepEqual(written[0]!.data, { channelId: '2', reason: 'idle_timeout', lifetimeSec: 62, stayInVoice: false, tracks: 3, peakListeners: 4, voiceRegion: 'gru' });
  assert.deepEqual(written[1]!.data, { source: 'youtube', urlHost: 'youtube.com', title: 'Song', error: 'NodeLink stream failed (500)' });
});

test('failed writes are retried instead of lost', async () => {
  const written: AnalyticsEvent[] = [];
  let calls = 0;
  const recorder = new AnalyticsRecorder({
    collection: {
      insertMany: async (docs: AnalyticsEvent[]) => {
        calls += 1;
        if (calls === 1) throw new Error('mongo down');
        written.push(...docs);
      },
    },
    shard: 0,
    version: null,
    hashUser: () => null,
    flushDelayMs: 0,
  });
  recorder.writer.retryDelayMs = 1_000;
  recorder.recordCommand({ command: 'skip', outcome: 'success' });
  await recorder.writer.flush();
  assert.equal(written.length, 0);
  assert.equal(recorder.writer.queue.length, 1);
  await recorder.drain(1_000);
  assert.equal(written.length, 1);
  recorder.stop();
});

test('the voice region comes from the endpoint host', () => {
  assert.equal(voiceRegion('wss://f54834f.gru.fluxer.media'), 'gru');
  assert.equal(voiceRegion('3f5d59a.sin.fluxer.media'), 'sin');
  assert.equal(voiceRegion('localhost'), null);
  assert.equal(voiceRegion(null), null);
});
