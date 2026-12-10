import test from 'node:test';
import assert from 'node:assert/strict';

import { PublicStatsSource, readPublicStats } from '../src/lib/public-stats';

function createFetch(responses: Array<{ status: number; body?: unknown } | Error>) {
  const calls: Array<{ input: string; authorization: string | undefined }> = [];
  const fetchImpl = async (input: string, init: { headers: Record<string, string> }) => {
    calls.push({ input, authorization: init.headers.authorization });
    const next = responses.shift() ?? { status: 500 };
    if (next instanceof Error) throw next;
    return { ok: next.status >= 200 && next.status < 300, status: next.status, json: async () => next.body };
  };
  return { fetchImpl, calls };
}

test('only the counts reach the public payload', () => {
  const stats = readPublicStats({ guilds: 512, members: 40_000, playing: 48, listeners: 90, secret: 'x', ts: 1 }, 0);
  assert.deepEqual(stats, {
    guilds: 512,
    members: 40_000,
    playing: 48,
    listeners: 90,
    updatedAt: '1970-01-01T00:00:00.000Z',
  });
  assert.equal(readPublicStats({ guilds: -1 }, 0), null);
  assert.equal(readPublicStats({ guilds: '512' }, 0), null);
  assert.equal(readPublicStats(null, 0), null);
});

test('stats are fetched with the secret and cached for a minute', async () => {
  let now = 1_000;
  const { fetchImpl, calls } = createFetch([
    { status: 200, body: { guilds: 10 } },
    { status: 200, body: { guilds: 11 } },
  ]);
  const source = new PublicStatsSource({ baseUrl: 'http://app:9092/', secret: 's3', fetchImpl, now: () => now });

  assert.equal((await source.get())?.guilds, 10);
  now += 30_000;
  assert.equal((await source.get())?.guilds, 10);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { input: 'http://app:9092/api/v1/stats', authorization: 'Bearer s3' });

  now += 31_000;
  assert.equal((await source.get())?.guilds, 11);
  assert.equal(calls.length, 2);
});

test('the last known stats stay available while the bot is unreachable', async () => {
  let now = 0;
  const { fetchImpl } = createFetch([
    { status: 200, body: { guilds: 10 } },
    new Error('connect ECONNREFUSED'),
    { status: 503, body: { error: 'stats unavailable' } },
  ]);
  const source = new PublicStatsSource({ baseUrl: 'http://app:9092', secret: 's3', fetchImpl, now: () => now });

  assert.equal((await source.get())?.guilds, 10);
  now += 120_000;
  assert.equal((await source.get())?.guilds, 10);
  now += 120_000;
  assert.equal((await source.get())?.guilds, 10);
});

test('no stats are invented before the bot answered once', async () => {
  const { fetchImpl } = createFetch([{ status: 503 }]);
  const source = new PublicStatsSource({ baseUrl: 'http://app:9092', secret: 's3', fetchImpl });
  assert.equal(await source.get(), null);
});
