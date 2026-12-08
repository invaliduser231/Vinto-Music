import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { GuildStateCache } from '../src/bot/services/guildStateCache.ts';
import { skipChannelActionsWhileTimedOut } from '../src/bot/services/communicationTimeout.ts';
import { SessionManager } from '../src/bot/sessionManager.ts';
import { CommandRouter } from '../src/bot/commandRouter.ts';
import { createAppMetrics } from '../src/app/metrics.ts';

function setup() {
  const gateway = new EventEmitter();
  const warnings: Array<Record<string, unknown> | undefined> = [];
  const cache = new GuildStateCache({ warn: (_message, context) => warnings.push(context) });
  cache.register(gateway);
  gateway.emit('READY', { user: { id: 'bot-1' }, guilds: [] });
  for (const guildId of ['g1', 'g2']) {
    gateway.emit('GUILD_CREATE', {
      id: guildId,
      properties: { id: guildId },
      roles: [{ id: guildId, permissions: '3072' }],
      channels: [{ id: `${guildId}-text`, guild_id: guildId, type: 0, name: 'general' }],
      members: [{ user: { id: 'bot-1' }, roles: [], communication_disabled_until: null }],
    });
  }
  return { gateway, cache, warnings };
}

function timeOut(gateway: EventEmitter, guildId: string, until: string | null) {
  gateway.emit('GUILD_MEMBER_UPDATE', {
    guild_id: guildId,
    user: { id: 'bot-1' },
    roles: [],
    communication_disabled_until: until,
  });
}

test('the bot timeout follows member updates and is logged once', () => {
  const { gateway, cache, warnings } = setup();
  assert.equal(cache.isBotTimedOut('g1'), false);

  timeOut(gateway, 'g1', new Date(Date.now() + 60_000).toISOString());
  assert.equal(cache.isBotTimedOut('g1'), true);
  assert.equal(cache.isBotTimedOut('g1'), true);
  assert.equal(cache.isBotTimedOutInChannel('g1-text'), true);
  assert.equal(cache.isBotTimedOutInChannel('g2-text'), false);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0]?.guildId, 'g1');

  timeOut(gateway, 'g1', new Date(Date.now() - 1_000).toISOString());
  assert.equal(cache.isBotTimedOut('g1'), false);

  gateway.emit('GUILD_MEMBER_UPDATE', {
    guild_id: 'g2',
    user: { id: 'someone' },
    communication_disabled_until: new Date(Date.now() + 60_000).toISOString(),
  });
  assert.equal(cache.isBotTimedOut('g2'), false);
});

test('sends, edits and reactions are skipped only in the timed out guild', async () => {
  const { gateway, cache } = setup();
  const calls: string[] = [];
  const rest = {
    marker: 'rest',
    async sendMessage(this: { marker: string }, channelId: string) {
      calls.push(`send:${channelId}:${this.marker}`);
      return { id: 'm1' };
    },
    async editMessage(channelId: string) {
      calls.push(`edit:${channelId}`);
      return { id: 'm1' };
    },
    async addReactionToMessage(channelId: string) {
      calls.push(`react:${channelId}`);
    },
    async getChannel(channelId: string) {
      calls.push(`get:${channelId}`);
    },
  };
  skipChannelActionsWhileTimedOut(rest, cache);
  timeOut(gateway, 'g1', new Date(Date.now() + 60_000).toISOString());

  assert.equal(await rest.sendMessage('g1-text'), null);
  await rest.editMessage('g1-text');
  await rest.addReactionToMessage('g1-text');
  await rest.getChannel('g1-text');
  assert.deepEqual(await rest.sendMessage('g2-text'), { id: 'm1' });
  await rest.sendMessage('unknown-channel');
  assert.deepEqual(calls, ['get:g1-text', 'send:g2-text:rest', 'send:unknown-channel:rest']);
});

test('a persistent session is not restored while the bot is timed out', async () => {
  const binding = { guildId: 'g1', voiceChannelId: 'v1', textChannelId: 't1' };
  const host = {
    isVoiceJoinBlocked: (guildId: string) => guildId === 'g1',
    _loadGuildConfig: async () => null,
    _inspectPersistentVoiceChannel: async () => 'present',
    has: () => false,
    ensure: async () => {
      throw new Error('should not join');
    },
  };
  const result = await SessionManager.prototype._restorePersistentBinding.call(host as never, binding);
  assert.equal(result.restored, false);
  assert.equal(result.permanent, false);
  assert.equal(result.reason, 'bot_timed_out');
});

test('commands are not run while the bot is timed out in the guild', async () => {
  const { gateway, cache } = setup();
  timeOut(gateway, 'g1', new Date(Date.now() + 60_000).toISOString());
  const metrics = createAppMetrics();
  const sent: string[] = [];
  const router = new CommandRouter({
    config: {
      prefix: '!',
      enableEmbeds: true,
      commandRateLimitEnabled: false,
      commandUserWindowMs: 10_000,
      commandUserMax: 10,
      commandGuildWindowMs: 10_000,
      commandGuildMax: 100,
      commandRateLimitBypass: [],
      sessionIdleMs: 300_000,
    },
    rest: {
      async sendTyping() {},
      async editMessage() {},
      async sendMessage(channelId: string) {
        sent.push(channelId);
        return { id: 'message-1' };
      },
    },
    gateway: { on() {}, off() {} },
    sessions: {
      on() {},
      sessions: new Map(),
      has() { return false; },
      bindTextChannel() { return null; },
      get() { return null; },
      destroy() { return Promise.resolve(null); },
    },
    guildConfigs: null,
    voiceStateStore: {
      resolveMemberVoiceChannel() { return null; },
      countUsersInChannel() { return 1; },
    },
    lyrics: null,
    library: null,
    permissionService: null,
    guildStateCache: cache,
    botUserId: 'bot-1',
    startedAt: Date.now(),
    metrics,
  } as ConstructorParameters<typeof CommandRouter>[0]);

  try {
    await router.handleMessage({ content: '!ping', channel_id: 'g1-text', guild_id: 'g1', author: { id: 'user-1', bot: false } });
  } finally {
    if (router.weeklySweepHandle) clearInterval(router.weeklySweepHandle);
    if (router.ephemeralCleanupHandle) clearInterval(router.ephemeralCleanupHandle);
  }

  assert.deepEqual(sent, []);
  const sample = [...metrics.commandsTotal.samples.values()][0];
  assert.deepEqual(sample?.labels, { command: 'ping', outcome: 'bot_timed_out' });
});
