import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { DashboardServer } from '../src/monitoring/dashboardServer.ts';
import type { SessionManager } from '../src/bot/sessionManager.ts';
import type { GuildStateCache } from '../src/bot/services/guildStateCache.ts';
import type { ShardTotals } from '../src/bot/services/shardRegistry.ts';
import { VoiceStateStore } from '../src/bot/voiceStateStore.ts';

function createServer(port: number, options: {
  shardCount?: number;
  shardTotals?: (() => Promise<ShardTotals | null>) | null;
  localGuildCount?: number;
}) {
  const sessions = Object.assign(new EventEmitter(), { listByGuild: () => [], get: () => null });
  return new DashboardServer({
    enabled: true,
    host: '127.0.0.1',
    port,
    secret: 'local-secret',
    sessions: sessions as unknown as SessionManager,
    voiceStateStore: new VoiceStateStore(),
    botUserId: 'bot-1',
    shardAssignment: { shardId: 0, shardCount: options.shardCount ?? 1 },
    shardTotals: options.shardTotals ?? null,
    guildStateCache: { guildCount: () => options.localGuildCount ?? 0 } as unknown as GuildStateCache,
  });
}

async function getStats(port: number, token = 'local-secret') {
  return fetch(`http://127.0.0.1:${port}/api/v1/stats`, {
    headers: { Authorization: `Bearer ${token}` },
  });
}

test('stats report the totals of every shard', async () => {
  const server = createServer(19141, {
    shardCount: 2,
    shardTotals: async () => ({
      shardCount: 2,
      guildCount: 512,
      memberCount: 40_000,
      uncountedGuildCount: 0,
      playingCount: 48,
      listenerCount: 90,
    }),
    localGuildCount: 300,
  });
  await server.start();
  try {
    const response = await getStats(19141);
    assert.equal(response.status, 200);
    const body = await response.json() as Record<string, unknown>;
    assert.equal(body.guilds, 512);
    assert.equal(body.members, 40_000);
    assert.equal(body.playing, 48);
    assert.equal(body.listeners, 90);
  } finally {
    await server.stop();
  }
});

test('a single shard falls back to its own guild count', async () => {
  const server = createServer(19142, { localGuildCount: 37 });
  await server.start();
  try {
    const response = await getStats(19142);
    assert.equal(response.status, 200);
    const body = await response.json() as Record<string, unknown>;
    assert.equal(body.guilds, 37);
    assert.equal(body.members, null);
  } finally {
    await server.stop();
  }
});

test('a sharded bot does not report one shard as the total', async () => {
  const server = createServer(19143, { shardCount: 2, shardTotals: async () => null, localGuildCount: 300 });
  await server.start();
  try {
    const response = await getStats(19143);
    assert.equal(response.status, 503);
  } finally {
    await server.stop();
  }
});

test('stats need the dashboard secret', async () => {
  const server = createServer(19144, { localGuildCount: 37 });
  await server.start();
  try {
    const response = await getStats(19144, 'wrong');
    assert.equal(response.status, 401);
  } finally {
    await server.stop();
  }
});
