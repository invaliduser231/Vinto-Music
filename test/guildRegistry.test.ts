import test from 'node:test';
import assert from 'node:assert/strict';

import { GuildRegistry, guildSnapshotFromPayload, type GuildEventDoc, type GuildRegistryDoc } from '../src/analytics/guildRegistry.ts';

type Doc = Partial<GuildRegistryDoc> & { _id: string };

function matches(doc: Doc | undefined, filter: Record<string, unknown>): boolean {
  if (!doc) return false;
  return Object.entries(filter).every(([key, value]) => {
    const actual = (doc as Record<string, unknown>)[key];
    return value === null ? actual == null : actual === value;
  });
}

type Update = Record<string, unknown>;

function applyUpdate(doc: Doc | undefined, id: string, update: Update, upsert: boolean): Doc | null {
  if (!doc && !upsert) return null;
  const part = (key: string) => (update[key] ?? {}) as Record<string, unknown>;
  const next: Record<string, unknown> = doc ? { ...doc } : { _id: id, ...part('$setOnInsert') };
  Object.assign(next, part('$set'));
  for (const [key, value] of Object.entries(part('$inc'))) next[key] = Number(next[key] ?? 0) + Number(value);
  return next as Doc;
}

function createStore() {
  const docs = new Map<string, Doc>();
  const events: GuildEventDoc[] = [];
  const registry = {
    find: (filter: Record<string, unknown>) => ({
      toArray: async () => [...docs.values()].filter((doc) => matches(doc, filter)),
    }),
    findOneAndUpdate: async (filter: Record<string, unknown>, update: Update, options: Record<string, unknown> = {}) => {
      const id = String(filter._id);
      const before = docs.get(id);
      const next = applyUpdate(before, id, update, Boolean(options.upsert));
      if (next) docs.set(id, next);
      return before ? { ...before } : null;
    },
    bulkWrite: async (raw: Array<Record<string, unknown>>) => {
      const operations = raw as Array<{ updateOne: { filter: Record<string, unknown>; update: Update; upsert?: boolean } }>;
      for (const { updateOne } of operations) {
        const id = String(updateOne.filter._id);
        const before = docs.get(id);
        if (before && !matches(before, updateOne.filter)) continue;
        if (!before && Object.keys(updateOne.filter).length > 1) continue;
        const next = applyUpdate(before, id, updateOne.update, Boolean(updateOne.upsert));
        if (next) docs.set(id, next);
      }
    },
    countDocuments: async (filter: Record<string, unknown>) => [...docs.values()].filter((doc) => matches(doc, filter)).length,
  };
  const eventCollection = { insertMany: async (batch: GuildEventDoc[]) => { events.push(...batch); } };
  return { docs, events, registry, eventCollection };
}

const GUILD_A = '1474874137937518680';
const GUILD_B = '1488115521506995110';
const GUILD_C = '1475000000000000000';

function createRegistry(now: () => Date) {
  const store = createStore();
  const registry = new GuildRegistry({
    registry: store.registry,
    events: store.eventCollection,
    shard: 0,
    shardCount: 1,
    hashUser: (id) => (id ? `h:${String(id)}` : null),
    now,
    flushDelayMs: 0,
  });
  return { store, registry };
}

test('guild payloads give name, owner, member count and the bot join date', () => {
  const snapshot = guildSnapshotFromPayload({
    id: GUILD_A,
    name: 'Lofi Corner',
    owner_id: '42',
    member_count: 812,
    members: [{ user: { id: '99' }, joined_at: '2026-11-01T10:00:00Z' }],
  }, '99');
  assert.deepEqual(snapshot, {
    id: GUILD_A,
    name: 'Lofi Corner',
    icon: null,
    ownerId: '42',
    memberCount: 812,
    joinedAt: new Date('2026-11-01T10:00:00Z'),
  });
  assert.equal(guildSnapshotFromPayload({ id: 'nope' }, null), null);
});

test('a join and a later leave record events with the time the bot stayed', async () => {
  let clock = new Date('2026-12-01T00:00:00Z');
  const { store, registry } = createRegistry(() => clock);

  await registry.recordJoin({ id: GUILD_A, name: 'Lofi Corner', icon: null, ownerId: '42', memberCount: 812, joinedAt: null });
  clock = new Date('2026-12-03T00:00:00Z');
  await registry.recordLeave(GUILD_A);

  assert.deepEqual(store.events.map((event) => [event.kind, event.guildId, event.rejoin, event.stayedSec]), [
    ['join', GUILD_A, false, null],
    ['leave', GUILD_A, false, 2 * 24 * 3600],
  ]);
  assert.equal(store.events[1]!.name, 'Lofi Corner');
  assert.equal(store.events[1]!.memberCount, 812);
  const doc = store.docs.get(GUILD_A)!;
  assert.equal(doc.active, false);
  assert.equal(doc.joins, 1);
  assert.equal(doc.leaves, 1);
  assert.equal(doc.ownerHash, 'h:42');

  clock = new Date('2026-12-05T00:00:00Z');
  await registry.recordJoin({ id: GUILD_A, name: 'Lofi Corner', icon: null, ownerId: '42', memberCount: 830, joinedAt: null });
  assert.equal(store.events[2]!.rejoin, true);
  assert.equal(store.docs.get(GUILD_A)!.active, true);
  assert.equal(store.docs.get(GUILD_A)!.joins, 2);
});

test('the first ready seeds the registry without join events', async () => {
  const { store, registry } = createRegistry(() => new Date('2026-12-01T00:00:00Z'));
  await registry.reconcile([GUILD_A, GUILD_B]);
  registry.noteGuild({ id: GUILD_A, name: 'A', icon: null, ownerId: null, memberCount: 10, joinedAt: new Date('2026-10-01T00:00:00Z') });
  registry.noteGuild({ id: GUILD_B, name: 'B', icon: null, ownerId: null, memberCount: 20, joinedAt: null });
  await registry.flush();

  assert.equal(store.events.length, 0);
  assert.equal(store.docs.get(GUILD_A)!.active, true);
  assert.equal(store.docs.get(GUILD_A)!.backfilled, true);
  assert.deepEqual(store.docs.get(GUILD_A)!.joinedAt, new Date('2026-10-01T00:00:00Z'));
  assert.equal(store.docs.get(GUILD_B)!.memberCount, 20);
});

test('a later ready records the joins and leaves that happened while offline', async () => {
  const { store, registry } = createRegistry(() => new Date('2026-12-01T00:00:00Z'));
  for (const id of [GUILD_A, GUILD_B]) {
    registry.noteGuild({ id, name: id, icon: null, ownerId: null, memberCount: 5, joinedAt: null });
  }
  await registry.flush();

  await registry.reconcile([GUILD_A, GUILD_C]);

  assert.deepEqual(store.events.map((event) => [event.kind, event.guildId, event.detectedBy]), [
    ['leave', GUILD_B, 'ready'],
    ['join', GUILD_C, 'ready'],
  ]);
  assert.equal(store.docs.get(GUILD_B)!.active, false);
  assert.equal(store.docs.get(GUILD_C)!.active, true);
});

test('a ready that misses many guilds at once does not mark them as left', async () => {
  const { store, registry } = createRegistry(() => new Date('2026-12-01T00:00:00Z'));
  const ids = Array.from({ length: 40 }, (_, index) => String(1474874137937518680n + BigInt(index)));
  for (const id of ids) registry.noteGuild({ id, name: null, icon: null, ownerId: null, memberCount: null, joinedAt: null });
  await registry.flush();

  await registry.reconcile(ids.slice(0, 20));

  assert.equal(store.events.length, 0);
  assert.equal(await registry.countActive(), 40);
});

test('guilds of other shards are ignored', async () => {
  const store = createStore();
  const registry = new GuildRegistry({
    registry: store.registry,
    events: store.eventCollection,
    shard: 1,
    shardCount: 2,
    hashUser: () => null,
    flushDelayMs: 0,
  });
  await registry.recordJoin({ id: GUILD_A, name: 'A', icon: null, ownerId: null, memberCount: 1, joinedAt: null });
  await registry.recordJoin({ id: '1485394316330348923', name: 'B', icon: null, ownerId: null, memberCount: 1, joinedAt: null });
  assert.deepEqual(store.events.map((event) => event.guildId), ['1485394316330348923']);
});
