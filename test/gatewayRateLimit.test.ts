import test from 'node:test';
import assert from 'node:assert/strict';

import { Gateway } from '../src/gateway.ts';

type GatewayInternals = {
  _handlePacket: (packet: unknown) => void;
  _scheduleReconnect: (reason: string | number) => void;
  _openSocket: () => void;
  reconnectTimeoutHandle: ReturnType<typeof setTimeout> | null;
  isGuildDegraded: (guildId: string) => boolean;
  on: (event: string, listener: (payload: unknown) => void) => void;
};

function createGateway() {
  const gateway = new Gateway({
    url: 'wss://gateway.example/',
    token: 'token',
    logger: null,
    reconnectBaseDelayMs: 1_000,
  } as never) as never as GatewayInternals;
  gateway._openSocket = () => {};
  return gateway;
}

function scheduledDelay(gateway: GatewayInternals) {
  const delays: number[] = [];
  const original = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void, ms: number) => {
    delays.push(ms);
    return original(() => {}, 0);
  }) as typeof setTimeout;
  try {
    gateway._scheduleReconnect(4008);
  } finally {
    globalThis.setTimeout = original;
  }
  return delays[0] ?? 0;
}

test('a refused identify waits for retry_after before the next attempt', () => {
  const gateway = createGateway();
  gateway._handlePacket({ op: 0, t: 'RATE_LIMITED', d: { opcode: 2, retry_after: 42, meta: {} } });

  const delay = scheduledDelay(gateway);
  assert.ok(delay >= 41_000, `delay ${delay}`);
  assert.ok(delay <= 42_400, `delay ${delay}`);
});

test('a member request rate limit does not slow down reconnects', () => {
  const gateway = createGateway();
  gateway._handlePacket({ op: 0, t: 'RATE_LIMITED', d: { opcode: 8, retry_after: 30, meta: { guild_id: '1' } } });

  const delay = scheduledDelay(gateway);
  assert.ok(delay < 2_000, `delay ${delay}`);
});

test('guild health updates mark and clear degraded guilds', () => {
  const gateway = createGateway();
  gateway._handlePacket({ op: 0, t: 'GUILD_HEALTH_UPDATE', d: { guild_id: '123', degraded: true } });
  assert.equal(gateway.isGuildDegraded('123'), true);

  gateway._handlePacket({ op: 0, t: 'GUILD_HEALTH_UPDATE', d: { guild_id: '123', degraded: false } });
  assert.equal(gateway.isGuildDegraded('123'), false);
});

test('commands in a degraded guild get one notice per interval', async () => {
  const { CommandRouter } = await import('../src/bot/commandRouter.ts');
  const warnings: string[] = [];
  const router = {
    gateway: { isGuildDegraded: (guildId: string) => guildId === 'slow' },
    degradedNoticeAt: new Map<string, number>(),
  };
  const context = (guildId: string) => ({
    guildId,
    t: (key: string) => key,
    reply: { warning: async (text: string) => { warnings.push(text); } },
  });
  const notice = CommandRouter.prototype._noticeDegradedGuild as (this: unknown, context: unknown) => void;

  notice.call(router, context('slow'));
  notice.call(router, context('slow'));
  notice.call(router, context('fast'));
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(warnings, ['errors.guildDegraded']);
});

test('the weekly recap sweep reads guilds from the gateway instead of the api', async () => {
  const { runWeeklyRecapSweep } = await import('../src/bot/commandRouterOperations.ts');
  let apiCalls = 0;
  const checked: string[] = [];
  await runWeeklyRecapSweep({
    config: { shardId: 0, shardCount: 1 },
    gateway: { ownGuildIds: new Set(['10', '20']) },
    rest: {
      async sendMessage() { return null; },
      async listCurrentUserGuilds() { apiCalls += 1; return []; },
    },
    library: {
      buildGuildRecap: async () => null,
      getRecapState: async () => null,
      markRecapSent: async () => null,
      getGuildFeatureConfig: async (guildId: string) => { checked.push(guildId); return null; },
    },
  } as never);

  assert.equal(apiCalls, 0);
  assert.deepEqual(checked, ['10', '20']);
});
