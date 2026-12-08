import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { GuildStateCache } from '../src/bot/services/guildStateCache.ts';
import { PermissionService } from '../src/bot/services/permissionService.ts';
import { VoiceStateStore } from '../src/bot/voiceStateStore.ts';
import { ensureBotNotDeafened } from '../src/bot/commands/helpers/context.ts';
import { registerCommands } from '../src/bot/commands/index.ts';
import { CommandRegistry } from '../src/bot/commandRegistry.ts';
import { createTranslator } from '../src/i18n/index.ts';

const VIEW = 1n << 10n;
const SEND = 1n << 11n;
const CONNECT = 1n << 20n;
const MANAGE_GUILD = 1n << 5n;
const BOT_ID = 'bot-1';

function guildCreate(overrides: Record<string, unknown> = {}) {
  return {
    id: 'g1',
    properties: { id: 'g1', name: 'Guild One', owner_id: 'owner-1' },
    roles: [
      { id: 'g1', name: '@everyone', permissions: String(VIEW) },
      { id: 'role-bot', name: 'Bot', permissions: String(SEND | CONNECT) },
      { id: 'role-dj', name: 'DJ', permissions: '0' },
    ],
    channels: [
      { id: 'text-1', guild_id: 'g1', type: 0, name: 'general', permission_overwrites: [] },
      {
        id: 'text-2',
        guild_id: 'g1',
        type: 0,
        name: 'locked',
        permission_overwrites: [{ id: 'role-bot', type: 0, allow: '0', deny: String(SEND) }],
      },
      { id: 'voice-1', guild_id: 'g1', type: 2, name: 'Lounge', bitrate: 96000, permission_overwrites: [] },
      { id: 'cat-1', guild_id: 'g1', type: 4, name: 'Category' },
    ],
    members: [
      { user: { id: BOT_ID }, roles: ['role-bot'], deaf: false, communication_disabled_until: null },
    ],
    voice_states: [],
    member_count: 3,
    ...overrides,
  };
}

function setup() {
  const gateway = new EventEmitter();
  const cache = new GuildStateCache();
  cache.register(gateway);
  gateway.emit('READY', { user: { id: BOT_ID }, guilds: [{ id: 'g1', unavailable: true }] });
  gateway.emit('GUILD_CREATE', guildCreate());
  const calls: string[] = [];
  const rest = {
    async getChannel(channelId: string) {
      calls.push(`channel:${channelId}`);
      return { id: channelId, type: 0, permission_overwrites: [] };
    },
    async getGuildMember(_guildId: string, userId: string) {
      calls.push(`member:${userId}`);
      return { roles: ['role-dj'] };
    },
    async getGuild(guildId: string) {
      calls.push(`guild:${guildId}`);
      return { id: guildId, owner_id: 'owner-9', roles: [{ id: guildId, permissions: String(VIEW | SEND) }] };
    },
  };
  const service = new PermissionService({ state: cache, rest, botUserId: BOT_ID });
  return { gateway, cache, service, calls };
}

test('bot permissions resolve from the gateway cache without rest calls', async () => {
  const { service, calls } = setup();
  assert.equal(await service.canBotSendMessages('g1', 'text-1'), true);
  assert.equal(await service.canBotSendMessages('g1', 'text-2'), false);
  assert.deepEqual(calls, []);
});

test('role, channel and member events keep the cached permissions current', async () => {
  const { gateway, cache, service, calls } = setup();

  gateway.emit('GUILD_ROLE_UPDATE_BULK', { guild_id: 'g1', roles: [{ id: 'role-bot', name: 'Bot', permissions: String(CONNECT) }] });
  assert.equal(await service.canBotSendMessages('g1', 'text-1'), false);

  gateway.emit('GUILD_MEMBER_UPDATE', { guild_id: 'g1', user: { id: BOT_ID }, roles: ['role-bot', 'role-dj'] });
  gateway.emit('GUILD_ROLE_UPDATE', { guild_id: 'g1', role: { id: 'role-dj', name: 'DJ', permissions: String(SEND) } });
  assert.equal(await service.canBotSendMessages('g1', 'text-1'), true);

  gateway.emit('CHANNEL_UPDATE', {
    id: 'text-1',
    guild_id: 'g1',
    type: 0,
    name: 'general',
    permission_overwrites: [{ id: BOT_ID, type: 1, allow: '0', deny: String(SEND) }],
  });
  assert.equal(await service.canBotSendMessages('g1', 'text-1'), false);

  gateway.emit('GUILD_MEMBER_UPDATE', { guild_id: 'g1', user: { id: 'someone-else' }, roles: [] });
  assert.deepEqual(cache.botMember('g1')?.roles, ['role-bot', 'role-dj']);
  assert.deepEqual(calls, []);
});

test('a channel the cache does not know falls back to rest for that channel only', async () => {
  const { gateway, service, calls } = setup();
  gateway.emit('CHANNEL_DELETE', { id: 'text-1', guild_id: 'g1', type: 0 });
  assert.equal(await service.canBotSendMessages('g1', 'text-1'), true);
  assert.deepEqual(calls, ['channel:text-1']);
});

test('guild create replaces the stored channels and roles', async () => {
  const { gateway, cache } = setup();
  gateway.emit('GUILD_CREATE', guildCreate({
    roles: [{ id: 'g1', name: '@everyone', permissions: String(VIEW) }],
    channels: [{ id: 'text-9', guild_id: 'g1', type: 0, name: 'new' }],
    members: [],
  }));
  assert.equal(cache.channel('text-1'), null);
  assert.equal(cache.channelName('text-9'), 'new');
  assert.equal(cache.channelPermissions('g1', 'cat-1'), null);
  assert.deepEqual(cache.guildPermissions('g1')?.roles.map((role) => role.id), ['g1']);
  assert.deepEqual(cache.botMember('g1')?.roles, ['role-bot']);
  assert.equal(cache.guildName('g1'), 'Guild One');
});

test('a guild the cache has not seen yet uses rest as before', async () => {
  const { service, calls } = setup();
  assert.equal(await service.canBotSendMessages('g2', 'text-x'), true);
  assert.deepEqual(calls.sort(), ['channel:text-x', 'guild:g2', 'member:bot-1']);
});

test('member roles from the message skip the member lookup for other users', async () => {
  const { service, calls } = setup();
  const resolution = await service.resolveMemberPermissions('g1', 'text-1', 'user-7', ['role-bot']);
  assert.equal(resolution.known, true);
  assert.equal(((resolution.bits ?? 0n) & SEND) === SEND, true);
  const withoutRoles = await service.resolveMemberPermissions('g1', 'text-1', 'user-8');
  assert.equal(withoutRoles.known, true);
  assert.deepEqual(calls, ['member:user-8']);
});

test('the voice state store reads channel type and bitrate from the shared cache', () => {
  const { gateway, cache } = setup();
  const store = new VoiceStateStore();
  store.register(gateway);
  store.useChannelSource(cache);
  gateway.emit('CHANNEL_CREATE', { id: 'stage-1', guild_id: 'g1', type: 13, name: 'Stage', bitrate: 64000 });
  assert.equal(store.voiceChannels.size, 0);
  assert.equal(store.isStageChannel('stage-1'), true);
  assert.equal(store.isStageChannel('voice-1'), false);
  assert.equal(store.channelBitrate('voice-1'), 96000);
  assert.equal(store.channelBitrate('text-1'), null);
  assert.equal(store.guildHasStageChannel('g1'), true);
  gateway.emit('CHANNEL_DELETE', { id: 'stage-1', guild_id: 'g1', type: 13 });
  assert.equal(store.guildHasStageChannel('g1'), false);
});

test('the deafen check reads the cached bot member and only asks rest after lifting it', async () => {
  const { gateway, cache } = setup();
  const memberCalls: string[] = [];
  const rest = {
    async getGuildMember() {
      memberCalls.push('get');
      return { deaf: false };
    },
    async setGuildMemberDeaf() {
      memberCalls.push('patch');
    },
  };
  const ctx = { guildId: 'g1', botUserId: BOT_ID, t: (key: string) => key, rest, guildStateCache: cache } as never;

  await ensureBotNotDeafened(ctx);
  assert.deepEqual(memberCalls, []);

  gateway.emit('GUILD_MEMBER_UPDATE', { guild_id: 'g1', user: { id: BOT_ID }, roles: ['role-bot'], deaf: true });
  await ensureBotNotDeafened(ctx);
  assert.deepEqual(memberCalls, ['patch', 'get']);
});

function manageGuildCtx(cache: GuildStateCache, roles: string[]) {
  const restCalls: string[] = [];
  let replied = false;
  const ctx = {
    guildId: 'g1',
    authorId: 'user-1',
    args: [],
    message: { guild_id: 'g1', author: { id: 'user-1' }, member: { roles } },
    guildStateCache: cache,
    rest: {
      async getGuildMember() {
        restCalls.push('member');
        return null;
      },
      async getGuild() {
        restCalls.push('guild');
        return null;
      },
      async listGuildRoles() {
        restCalls.push('roles');
        return [];
      },
    },
    guildConfigs: {
      async get() {
        return { guildId: 'g1', prefix: '!', settings: { dedupeEnabled: false, djRoleIds: [] } };
      },
    },
    sessions: { applyGuildConfig() {} },
    t: createTranslator('en'),
    reply: {
      async info() {
        replied = true;
      },
    },
  };
  return { ctx, restCalls, replied: () => replied };
}

test('manage guild checks use the message roles and the cached everyone role', async () => {
  const registry = new CommandRegistry();
  registerCommands(registry);
  const execute = registry.resolve('dedupe')?.execute;
  assert.ok(execute);

  const { gateway, cache } = setup();
  const denied = manageGuildCtx(cache, []);
  await assert.rejects(async () => execute(denied.ctx as never));
  assert.deepEqual(denied.restCalls, []);

  gateway.emit('GUILD_ROLE_UPDATE', { guild_id: 'g1', role: { id: 'g1', name: '@everyone', permissions: String(VIEW | MANAGE_GUILD) } });
  const allowed = manageGuildCtx(cache, []);
  await execute(allowed.ctx as never);
  assert.equal(allowed.replied(), true);
  assert.deepEqual(allowed.restCalls, []);
});
