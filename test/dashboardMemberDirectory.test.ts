import test from 'node:test';
import assert from 'node:assert/strict';

import { DashboardMemberDirectory } from '../src/dashboard/memberDirectory.ts';
import { Gateway } from '../src/gateway.ts';

type GatewayRequest = { guildId: string; userIds: string[]; nonce: string };

function member(id: string, name: string, extra: Record<string, unknown> = {}) {
  return { user: { id, username: name.toLowerCase(), global_name: name, avatar: null }, nick: null, ...extra };
}

test('a requester seen in the queueing message needs no lookup', async () => {
  const requests: GatewayRequest[] = [];
  const restCalls: string[] = [];
  const directory = new DashboardMemberDirectory({
    requestMembers: (guildId, userIds, nonce) => {
      requests.push({ guildId, userIds, nonce });
      return true;
    },
    fetchMember: async (_guildId, userId) => {
      restCalls.push(userId);
      return null;
    },
  });

  directory.noteMessage({
    guild_id: 'g1',
    author: { id: '10', username: 'rainer', global_name: 'Rainer', avatar: null },
    member: { nick: 'DJ R', avatar: null },
  });
  directory.noteTracksAdded('g1', [{ requestedBy: '10' }]);

  const profiles = await directory.resolve('g1', ['10']);
  assert.equal(profiles.get('10')?.username, 'DJ R');
  assert.equal(requests.length, 0);
  assert.equal(restCalls.length, 0);
});

test('missing requesters are fetched in one gateway batch per 100 users', async () => {
  const requests: GatewayRequest[] = [];
  const restCalls: string[] = [];
  const directory = new DashboardMemberDirectory({
    requestMembers: (guildId, userIds, nonce) => {
      requests.push({ guildId, userIds, nonce });
      queueMicrotask(() => directory.handleChunk({
        guild_id: guildId,
        nonce,
        chunk_index: 0,
        chunk_count: 1,
        members: userIds.map((id) => member(id, `User${id}`)),
      }));
      return true;
    },
    fetchMember: async (_guildId, userId) => {
      restCalls.push(userId);
      return null;
    },
  });

  const ids = Array.from({ length: 150 }, (_, index) => String(1000 + index));
  const profiles = await directory.resolve('g1', ids);

  assert.equal(requests.length, 2);
  assert.equal(requests[0]?.userIds.length, 100);
  assert.equal(requests[1]?.userIds.length, 50);
  assert.equal(profiles.size, 150);
  assert.equal(profiles.get('1000')?.username, 'User1000');
  assert.equal(restCalls.length, 0);

  await directory.resolve('g1', ids);
  assert.equal(requests.length, 2);
});

test('an unanswered gateway request falls back to REST after the timeout', async () => {
  const restCalls: string[] = [];
  const directory = new DashboardMemberDirectory({
    chunkTimeoutMs: 20,
    requestMembers: () => true,
    fetchMember: async (_guildId, userId) => {
      restCalls.push(userId);
      return member(userId, 'Fallback');
    },
  });

  const profiles = await directory.resolve('g1', ['7']);
  assert.deepEqual(restCalls, ['7']);
  assert.equal(profiles.get('7')?.username, 'Fallback');
});

test('a closed gateway goes straight to REST', async () => {
  const restCalls: string[] = [];
  const directory = new DashboardMemberDirectory({
    chunkTimeoutMs: 60_000,
    requestMembers: () => false,
    fetchMember: async (_guildId, userId) => {
      restCalls.push(userId);
      return member(userId, 'Rest');
    },
  });

  const profiles = await directory.resolve('g1', ['8']);
  assert.deepEqual(restCalls, ['8']);
  assert.equal(profiles.get('8')?.username, 'Rest');
});

test('users missing from a complete chunk are not looked up again', async () => {
  let requests = 0;
  const restCalls: string[] = [];
  const directory = new DashboardMemberDirectory({
    requestMembers: (guildId, _userIds, nonce) => {
      requests += 1;
      queueMicrotask(() => directory.handleChunk({ guild_id: guildId, nonce, chunk_index: 0, chunk_count: 1, members: [] }));
      return true;
    },
    fetchMember: async (_guildId, userId) => {
      restCalls.push(userId);
      return null;
    },
  });

  assert.equal((await directory.resolve('g1', ['9'])).size, 0);
  assert.equal((await directory.resolve('g1', ['9'])).size, 0);
  assert.equal(requests, 1);
  assert.equal(restCalls.length, 0);
});

test('concurrent lookups for the same user share one request', async () => {
  const requests: GatewayRequest[] = [];
  const directory = new DashboardMemberDirectory({
    requestMembers: (guildId, userIds, nonce) => {
      requests.push({ guildId, userIds, nonce });
      setTimeout(() => directory.handleChunk({
        guild_id: guildId,
        nonce,
        chunk_index: 0,
        chunk_count: 1,
        members: userIds.map((id) => member(id, 'Shared')),
      }), 5);
      return true;
    },
  });

  const [first, second] = await Promise.all([
    directory.resolve('g1', ['11']),
    directory.resolve('g1', ['11']),
  ]);
  assert.equal(requests.length, 1);
  assert.equal(first.get('11')?.username, 'Shared');
  assert.equal(second.get('11')?.username, 'Shared');
});

test('gateway requests stay under the request guild members budget', async () => {
  let requests = 0;
  const restCalls: string[] = [];
  const directory = new DashboardMemberDirectory({
    requestMembers: (guildId, userIds, nonce) => {
      requests += 1;
      queueMicrotask(() => directory.handleChunk({
        guild_id: guildId,
        nonce,
        chunk_index: 0,
        chunk_count: 1,
        members: userIds.map((id) => member(id, 'Budget')),
      }));
      return true;
    },
    fetchMember: async (_guildId, userId) => {
      restCalls.push(userId);
      return member(userId, 'Budget');
    },
  });

  for (let index = 0; index < 12; index += 1) {
    await directory.resolve('g1', [String(5000 + index)]);
  }
  assert.equal(requests, 10);
  assert.equal(restCalls.length, 2);
});

test('requestGuildMembers sends opcode 8 with user ids and a nonce', () => {
  const gateway = new Gateway({ url: 'wss://gateway.example/', token: 'token', logger: null } as never) as never as {
    requestGuildMembers: (guildId: string, userIds: string[], nonce?: string) => boolean;
    _send: (op: number, payload: unknown) => boolean;
  };
  const sent: Array<{ op: number; payload: unknown }> = [];
  gateway._send = (op, payload) => {
    sent.push({ op, payload });
    return true;
  };

  assert.equal(gateway.requestGuildMembers('g1', ['1', '2', '1'], 'vm1'), true);
  assert.deepEqual(sent, [{ op: 8, payload: { guild_id: 'g1', user_ids: ['1', '2'], presences: false, nonce: 'vm1' } }]);

  const tooMany = Array.from({ length: 101 }, (_, index) => String(index + 1));
  assert.equal(gateway.requestGuildMembers('g1', tooMany), false);
  assert.equal(sent.length, 1);
});
