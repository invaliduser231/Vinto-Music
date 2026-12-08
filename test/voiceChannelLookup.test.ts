import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { VoiceStateStore } from '../src/bot/voiceStateStore.ts';
import { GuildStateCache } from '../src/bot/services/guildStateCache.ts';

function setup(channels: Array<Record<string, unknown>>) {
  const gateway = new EventEmitter();
  const cache = new GuildStateCache();
  const store = new VoiceStateStore();
  store.register(gateway as never);
  cache.register(gateway);
  store.useChannelSource(cache);
  gateway.emit('GUILD_CREATE', {
    id: 'g1',
    properties: { id: 'g1' },
    roles: [{ id: 'g1', permissions: '0' }],
    channels,
    voice_states: [
      { guild_id: 'g1', user_id: 'u1', channel_id: 'v1', self_deaf: true },
      { guild_id: 'g1', user_id: 'u2', channel_id: 'v1' },
    ],
  });
  const calls: string[] = [];
  const rest = {
    async getVoiceState(_guildId: string, userId: string) {
      calls.push(`voice-state:${userId}`);
      return null;
    },
    async getGuildMember(_guildId: string, userId: string) {
      calls.push(`member:${userId}`);
      return { voice_channel_id: 'v9' };
    },
  };
  return { gateway, store, rest, calls };
}

const VOICE_ONLY = [{ id: 'v1', guild_id: 'g1', type: 2, name: 'Voice' }];

test('a guild create with an empty voice state list clears the guild', () => {
  const { gateway, store } = setup(VOICE_ONLY);
  assert.deepEqual(store.getUsersInChannel('g1', 'v1').sort(), ['u1', 'u2']);
  assert.equal(store.isDeafened('u1'), true);

  gateway.emit('GUILD_CREATE', { id: 'g1', properties: { id: 'g1' }, roles: [], channels: VOICE_ONLY, voice_states: [] });
  assert.deepEqual(store.getUsersInChannel('g1', 'v1'), []);
  assert.equal(store.isDeafened('u1'), false);
});

test('a payload without a voice state list keeps the known states', () => {
  const { gateway, store } = setup(VOICE_ONLY);
  gateway.emit('READY', { guilds: [{ id: 'g1', unavailable: true }] });
  assert.equal(store.getUsersInChannel('g1', 'v1').length, 2);
});

test('the member object is not read for a voice channel', () => {
  const { store } = setup(VOICE_ONLY);
  const message = { guild_id: 'g1', author: { id: 'u3' }, member: { voice_channel_id: 'v1', voice_state: { channel_id: 'v1' } } };
  assert.equal(store.resolveMemberVoiceChannel(message), null);
  assert.equal(store.resolveMemberVoiceChannel({ guild_id: 'g1', author: { id: 'u2' } }), 'v1');
});

test('without a stage channel a miss only waits for the gateway', async () => {
  const { gateway, store, rest, calls } = setup(VOICE_ONLY);
  assert.equal(await store.resolveMemberVoiceChannelWithFallback({ guild_id: 'g1', author: { id: 'u3' } }, rest, 10), null);

  const pending = store.resolveMemberVoiceChannelWithFallback({ guild_id: 'g1', author: { id: 'u4' } }, rest, 1_000);
  gateway.emit('VOICE_STATE_UPDATE', { guild_id: 'g1', user_id: 'u4', channel_id: 'v1' });
  assert.equal(await pending, 'v1');
  assert.deepEqual(calls, []);
});

test('with a stage channel a miss asks the voice state route once', async () => {
  const { store, rest, calls } = setup([...VOICE_ONLY, { id: 's1', guild_id: 'g1', type: 13, name: 'Stage' }]);
  assert.equal(await store.resolveMemberVoiceChannelWithFallback({ guild_id: 'g1', author: { id: 'u3' } }, rest, 10), null);
  assert.deepEqual(calls, ['voice-state:u3']);
});
