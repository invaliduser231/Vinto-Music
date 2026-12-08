import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { PERMISSION_FLAGS, ALL_PERMISSIONS } from '../src/bot/permissions/flags.ts';
import {
  applyChannelTypeMask,
  checkResolution,
  resolveMemberPermissions,
  withoutStageInapplicable,
} from '../src/bot/permissions/resolver.ts';
import { GuildStateCache } from '../src/bot/services/guildStateCache.ts';
import { PermissionService } from '../src/bot/services/permissionService.ts';
import { registerCommands } from '../src/bot/commands/index.ts';
import { CommandRegistry } from '../src/bot/commandRegistry.ts';
import { createTranslator } from '../src/i18n/index.ts';

const F = PERMISSION_FLAGS;
const VOICE_BITS = F.VIEW_CHANNEL | F.CONNECT | F.SPEAK | F.USE_VAD | F.REQUEST_TO_SPEAK | F.MODERATE_STAGE;

function guild(everyone: bigint) {
  return { id: 'g1', owner_id: 'owner-1', roles: [{ id: 'g1', permissions: String(everyone) }] };
}

test('a stage channel drops the speaking bits and keeps the stage bits', () => {
  const resolution = resolveMemberPermissions({
    member: { roles: [] },
    guild: guild(VOICE_BITS | F.PRIORITY_SPEAKER | F.DEAFEN_MEMBERS),
    channel: { type: 13, permission_overwrites: [] },
    userId: 'user-1',
  });
  assert.equal(resolution.stage, true);
  const bits = resolution.bits ?? 0n;
  for (const flag of ['SPEAK', 'USE_VAD', 'PRIORITY_SPEAKER', 'DEAFEN_MEMBERS'] as const) {
    assert.equal(bits & F[flag], 0n, flag);
  }
  assert.equal(bits & F.REQUEST_TO_SPEAK, F.REQUEST_TO_SPEAK);
  assert.equal(bits & F.MODERATE_STAGE, F.MODERATE_STAGE);
  assert.equal(bits & F.CONNECT, F.CONNECT);
});

test('other channels drop the stage bits and categories keep everything', () => {
  const voice = resolveMemberPermissions({
    member: { roles: [] },
    guild: guild(VOICE_BITS),
    channel: { type: 2 },
    userId: 'user-1',
  });
  assert.equal(voice.stage, false);
  assert.equal((voice.bits ?? 0n) & (F.REQUEST_TO_SPEAK | F.MODERATE_STAGE), 0n);
  assert.equal((voice.bits ?? 0n) & F.SPEAK, F.SPEAK);

  assert.equal(applyChannelTypeMask(VOICE_BITS, { type: 4 }), VOICE_BITS);
  assert.equal(applyChannelTypeMask(VOICE_BITS, {}), VOICE_BITS);
});

test('owners and administrators get the stage mask as well', () => {
  const owner = resolveMemberPermissions({
    member: null,
    guild: guild(0n),
    channel: { type: 13 },
    userId: 'owner-1',
  });
  assert.equal(owner.isOwner, true);
  assert.equal((owner.bits ?? 0n) & F.SPEAK, 0n);
  assert.equal(owner.bits, ALL_PERMISSIONS & ~(F.SPEAK | F.USE_VAD | F.PRIORITY_SPEAKER | F.DEAFEN_MEMBERS));

  const admin = resolveMemberPermissions({
    member: { roles: [] },
    guild: guild(F.ADMINISTRATOR),
    channel: { type: 0 },
    userId: 'user-1',
  });
  assert.equal(admin.isAdministrator, true);
  assert.equal((admin.bits ?? 0n) & F.MODERATE_STAGE, 0n);
});

test('a speak requirement is lifted on a stage only', () => {
  const stage = resolveMemberPermissions({
    member: { roles: [] },
    guild: guild(F.VIEW_CHANNEL | F.CONNECT),
    channel: { type: 13 },
    userId: 'user-1',
  });
  const strict = checkResolution(stage, ['VIEW_CHANNEL', 'CONNECT', 'SPEAK']);
  assert.equal(strict.ok, false);
  const relaxed = withoutStageInapplicable(strict);
  assert.equal(relaxed.ok, true);
  assert.deepEqual(relaxed.required, ['VIEW_CHANNEL', 'CONNECT']);

  const voice = checkResolution({ ...stage, stage: false }, ['VIEW_CHANNEL', 'CONNECT', 'SPEAK']);
  assert.equal(withoutStageInapplicable(voice).ok, false);
});

function stageCache() {
  const gateway = new EventEmitter();
  const cache = new GuildStateCache();
  cache.register(gateway);
  gateway.emit('READY', { user: { id: 'bot-1' }, guilds: [] });
  gateway.emit('GUILD_CREATE', {
    id: 'g1',
    properties: { id: 'g1', owner_id: 'owner-1' },
    roles: [{ id: 'g1', permissions: String(F.VIEW_CHANNEL | F.CONNECT | F.SPEAK) }],
    channels: [
      { id: 'stage-1', guild_id: 'g1', type: 13, name: 'Stage' },
      { id: 'voice-1', guild_id: 'g1', type: 2, name: 'Voice', permission_overwrites: [{ id: 'g1', type: 0, allow: '0', deny: String(F.SPEAK) }] },
    ],
    members: [{ user: { id: 'bot-1' }, roles: [], deaf: false }],
  });
  return cache;
}

test('the bot can join a stage without speak and still needs it in a voice channel', async () => {
  const cache = stageCache();
  const service = new PermissionService({ state: cache, botUserId: 'bot-1' });
  assert.equal(await service.canBotJoinAndSpeak('g1', 'stage-1'), true);
  assert.equal(await service.canBotJoinAndSpeak('g1', 'voice-1'), false);
});

test('the join pre-check lets a stage channel through', async () => {
  const registry = new CommandRegistry();
  registerCommands(registry);
  const execute = registry.resolve('join')?.execute;
  assert.ok(execute);
  const cache = stageCache();
  const service = new PermissionService({ state: cache, botUserId: 'bot-1' });

  const ctx = (channelId: string) => ({
    guildId: 'g1',
    channelId: 'text-1',
    botUserId: 'bot-1',
    args: [],
    prefix: '!',
    config: { prefix: '!' },
    message: { guild_id: 'g1', author: { id: 'user-1' } },
    voiceStateStore: { resolveMemberVoiceChannel: () => channelId },
    permissionService: service,
    guildStateCache: cache,
    sessions: {
      has: () => false,
      async ensure() {
        throw new Error('reached session');
      },
      bindTextChannel() {},
      async destroy() {},
    },
    t: createTranslator('en'),
    reply: { async success() {} },
  });

  await assert.rejects(async () => execute(ctx('stage-1') as never), /reached session/);
  await assert.rejects(async () => execute(ctx('voice-1') as never), /Speak/);
});
