import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { DashboardServer } from '../src/monitoring/dashboardServer.ts';
import { VoiceStateStore } from '../src/bot/voiceStateStore.ts';
import { GuildStateCache } from '../src/bot/services/guildStateCache.ts';

function createServer(options: { cache: GuildStateCache | null; calls: string[] }) {
  const sessions = new EventEmitter() as EventEmitter & { listByGuild: () => unknown[]; get: () => null };
  sessions.listByGuild = () => [];
  sessions.get = () => null;
  return new DashboardServer({
    enabled: false,
    host: '127.0.0.1',
    port: 0,
    secret: 'local-secret',
    sessions: sessions as unknown as import('../src/bot/sessionManager.ts').SessionManager,
    voiceStateStore: new VoiceStateStore(),
    botUserId: 'bot-1',
    guildStateCache: options.cache,
    listGuildMembers: async (_guildId, page) => {
      options.calls.push(`members:${page.limit}:${page.after ?? ''}`);
      if (!page.after) {
        return Array.from({ length: 1000 }, (_, index) => ({ user: { id: String(1000 + index), username: `user${index}` } }));
      }
      return [{ user: { id: '5000', username: 'last' } }];
    },
    listGuildRoles: async () => {
      options.calls.push('roles');
      return [{ id: 'r-rest', name: 'Rest role' }];
    },
    listGuildChannels: async () => {
      options.calls.push('channels');
      return [{ id: 'c-rest', name: 'rest-text', type: 0 }];
    },
  });
}

test('the guild directory pages members by 1000 and takes roles and channels from the cache', async () => {
  const gateway = new EventEmitter();
  const cache = new GuildStateCache();
  cache.register(gateway);
  gateway.emit('GUILD_CREATE', {
    id: 'g1',
    properties: { id: 'g1', name: 'Guild' },
    roles: [{ id: 'g1', name: '@everyone', permissions: '0' }, { id: 'r-dj', name: 'DJ', permissions: '0' }],
    channels: [
      { id: 't1', guild_id: 'g1', type: 0, name: 'general' },
      { id: 'v1', guild_id: 'g1', type: 2, name: 'Lounge' },
      { id: 's1', guild_id: 'g1', type: 13, name: 'Stage' },
    ],
  });
  const calls: string[] = [];
  const server = createServer({ cache, calls });

  const directory = await server._buildGuildDirectory('g1');
  assert.deepEqual(calls, ['members:1000:', 'members:1000:1999']);
  assert.equal(directory.members.length, 1001);
  assert.deepEqual(directory.roles.map((role) => role.id), ['g1', 'r-dj']);
  assert.deepEqual(directory.textChannels, [{ id: 't1', name: 'general' }]);
  assert.deepEqual(directory.voiceChannels.map((channel) => channel.id), ['v1', 's1']);
});

test('a guild the cache does not know still reads roles and channels from rest', async () => {
  const calls: string[] = [];
  const server = createServer({ cache: new GuildStateCache(), calls });
  const directory = await server._buildGuildDirectory('g9');
  assert.deepEqual(calls.filter((call) => !call.startsWith('members')).sort(), ['channels', 'roles']);
  assert.deepEqual(directory.textChannels, [{ id: 'c-rest', name: 'rest-text' }]);
});
