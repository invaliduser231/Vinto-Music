import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';

import { AdminApi } from '../src/monitoring/admin/adminApi.ts';
import { AdminControls } from '../src/monitoring/admin/adminControls.ts';
import { clampDays, dayList, sinceDays } from '../src/monitoring/admin/adminShared.ts';

type Doc = Record<string, unknown>;

function memoryCollections() {
  const store = new Map<string, Doc[]>();
  const docs = (name: string) => {
    if (!store.has(name)) store.set(name, []);
    return store.get(name)!;
  };
  const collection = (name: string) => ({
    createIndex: async () => 'ok',
    find: () => ({ toArray: async () => [...docs(name)] }),
    findOne: async (filter: Doc) => docs(name).find((doc) => doc._id === filter._id) ?? null,
    insertOne: async (doc: Doc) => { docs(name).push(doc); },
    updateOne: async (filter: Doc, update: { $set?: Doc; $setOnInsert?: Doc }) => {
      const list = docs(name);
      const existing = list.find((doc) => doc._id === filter._id);
      if (existing) Object.assign(existing, update.$set ?? {});
      else list.push({ _id: filter._id, ...(update.$setOnInsert ?? {}), ...(update.$set ?? {}) });
    },
    deleteOne: async (filter: Doc) => {
      const list = docs(name);
      const index = list.findIndex((doc) => doc._id === filter._id);
      if (index >= 0) list.splice(index, 1);
    },
  });
  return { store, collection: collection as never };
}

async function startApi(overrides: { destroyed?: string[]; rest?: string[] } = {}) {
  const { store, collection } = memoryCollections();
  const controls = new AdminControls({ collection });
  const session = { guildId: '1474874137937518680', textChannelId: '55', targetVoiceChannelId: '77', player: { skip: () => true } };
  const api = new AdminApi({
    collection,
    controls,
    adminUserIds: ['42'],
    shardId: 0,
    shardCount: 1,
    version: '1.0.0',
    startedAt: Date.now(),
    sessions: {
      sessions: new Map([['s', session]]),
      destroy: async (guildId: string) => {
        overrides.destroyed?.push(guildId);
        return true;
      },
    },
    guilds: { guildName: () => 'Lofi Corner', channelName: () => 'Music', guildCount: () => 1 },
    usersInChannel: () => ['1', '2', '99'],
    botUserId: () => '99',
    rest: {
      request: async (method: string, path: string) => { overrides.rest?.push(`${method} ${path}`); },
      sendMessage: async (channelId: string) => { overrides.rest?.push(`message ${channelId}`); },
    },
  });
  const server = http.createServer((req, res) => {
    void api.handle(req, res, new URL(req.url ?? '/', 'http://admin.local'));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  const call = async (path: string, userId: string | null, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/v1/admin/${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { ...(userId ? { 'x-user-id': userId } : {}), 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, payload: await response.json() as Record<string, unknown> };
  };
  return { call, store, controls, close: () => server.close() };
}

test('only configured admins reach the admin api', async () => {
  const api = await startApi();
  try {
    assert.equal((await api.call('live', null)).status, 403);
    assert.equal((await api.call('live', '7')).status, 403);
    assert.equal((await api.call('nope', '42')).status, 404);
  } finally {
    api.close();
  }
});

test('the live view lists sessions without counting the bot as a listener', async () => {
  const api = await startApi();
  try {
    const { status, payload } = await api.call('live', '42');
    assert.equal(status, 200);
    const sessions = payload.sessions as Array<Record<string, unknown>>;
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]!.guildName, 'Lofi Corner');
    assert.equal(sessions[0]!.listeners, 2);
  } finally {
    api.close();
  }
});

test('blocking a guild leaves it, takes effect at once and lands in the audit log', async () => {
  const destroyed: string[] = [];
  const rest: string[] = [];
  const api = await startApi({ destroyed, rest });
  try {
    const { status } = await api.call('action', '42', { action: 'guild_block', guildId: '1474874137937518680', reason: 'spam' });
    assert.equal(status, 200);
    assert.equal(api.controls.isGuildBlocked('1474874137937518680'), true);
    assert.deepEqual(destroyed, ['1474874137937518680']);
    assert.deepEqual(rest, ['DELETE /users/@me/guilds/1474874137937518680']);
    const audit = api.store.get('admin_audit') ?? [];
    assert.equal(audit.length, 1);
    assert.equal(audit[0]!.action, 'guild_block');
    assert.equal(audit[0]!.adminId, '42');

    await api.call('action', '42', { action: 'guild_unblock', guildId: '1474874137937518680' });
    assert.equal(api.controls.isGuildBlocked('1474874137937518680'), false);
  } finally {
    api.close();
  }
});

test('maintenance, announcements and failed actions', async () => {
  const rest: string[] = [];
  const api = await startApi({ rest });
  try {
    await api.call('action', '42', { action: 'maintenance', enabled: true, message: 'Back soon' });
    assert.equal(api.controls.maintenance.enabled, true);
    assert.equal(api.controls.maintenance.message, 'Back soon');

    const announce = await api.call('action', '42', { action: 'announce', message: 'Hello' });
    assert.equal(announce.payload.sent, 1);
    assert.ok(rest.includes('message 55'));

    const failed = await api.call('action', '42', { action: 'session_skip', guildId: '1488115521506995110' });
    assert.equal(failed.status, 400);
    const audit = api.store.get('admin_audit') ?? [];
    assert.equal(audit[audit.length - 1]!.ok, false);

    assert.equal((await api.call('action', '42', { action: 'nonsense' })).status, 400);
  } finally {
    api.close();
  }
});

test('ranges are clamped and day lists are complete', () => {
  assert.equal(clampDays('9999'), 400);
  assert.equal(clampDays('abc'), 30);
  assert.equal(clampDays('7'), 7);
  const now = new Date('2026-12-16T12:00:00Z');
  const since = sinceDays(3, now);
  assert.equal(since.toISOString(), '2026-12-14T00:00:00.000Z');
  assert.deepEqual(dayList(since, now), ['2026-12-14', '2026-12-15', '2026-12-16']);
});
