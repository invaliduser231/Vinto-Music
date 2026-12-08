import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import {
  BotEventLog,
  previousUptimeSeconds,
  retryableDocs,
  type BotEventCollection,
  type BotEventDocument,
} from '../src/bot/services/botEventLog.ts';
import { bindBotEvents } from '../src/app/botEventsBinding.ts';
import { reportStabilitySignal } from '../src/monitoring/stabilitySignals.ts';

type StoredDoc = Record<string, unknown>;

function createCollection(seed: StoredDoc[] = []) {
  const docs: StoredDoc[] = [...seed];
  const updates: Array<{ filter: StoredDoc; update: StoredDoc }> = [];
  let failNext: unknown = null;
  const matches = (doc: StoredDoc, filter: StoredDoc) => Object.entries(filter).every(([key, condition]) => {
    const value = doc[key];
    if (condition && typeof condition === 'object' && !(condition instanceof Date)) {
      const spec = condition as { $in?: unknown[]; $gte?: Date };
      if (spec.$in && !spec.$in.includes(value)) return false;
      if (spec.$gte && !(value instanceof Date && value >= spec.$gte)) return false;
      return true;
    }
    return value === condition;
  });
  const collection: BotEventCollection = {
    async insertMany(batch: BotEventDocument[]) {
      if (failNext) {
        const err = failNext;
        failNext = null;
        throw err;
      }
      docs.push(...batch.map((doc) => ({ ...doc })));
    },
    async updateOne(filter, update) {
      updates.push({ filter, update });
    },
    find(filter) {
      let result = docs.filter((doc) => matches(doc, filter));
      const cursor = {
        sort(spec: Record<string, 1 | -1>) {
          const [key, direction] = Object.entries(spec)[0] ?? ['at', 1];
          result = [...result].sort((a, b) => (Number(a[key]) - Number(b[key])) * direction);
          return cursor;
        },
        limit(count: number) {
          result = result.slice(0, count);
          return cursor;
        },
        async toArray() {
          return result;
        },
      };
      return cursor;
    },
  };
  return {
    collection,
    docs,
    updates,
    failOnce(err: unknown) {
      failNext = err;
    },
  };
}

function createLog(collection: BotEventCollection, clock: { now: number }, options: Partial<ConstructorParameters<typeof BotEventLog>[0]> = {}) {
  return new BotEventLog({
    collection,
    shard: 1,
    shardCount: 2,
    version: '0.18.7',
    now: () => new Date(clock.now),
    flushDelayMs: 60_000,
    ...options,
  });
}

test('identical events are written once per minute and carry the suppressed count', async () => {
  const store = createCollection();
  const clock = { now: Date.parse('2026-12-08T10:00:00Z') };
  const log = createLog(store.collection, clock);

  log.record('gateway_disconnect', { code: 1006 });
  log.record('gateway_disconnect', { code: 1006 });
  log.record('gateway_disconnect', { code: 1006 });
  log.record('gateway_disconnect', { code: 4009 });
  clock.now += 61_000;
  log.record('gateway_disconnect', { code: 1006 });
  await log.flush();
  log.stop();

  assert.equal(store.docs.length, 3);
  assert.deepEqual(store.docs.map((doc) => doc.details), [{ code: 1006 }, { code: 4009 }, { code: 1006, suppressed: 2 }]);
  assert.equal(store.docs[0]?.shard, 1);
  assert.equal(store.docs[0]?.version, '0.18.7');
});

test('a burst of distinct events is capped per minute while lifecycle events always pass', async () => {
  const store = createCollection();
  const clock = { now: Date.parse('2026-12-08T10:00:00Z') };
  const log = createLog(store.collection, clock, { maxPerMinute: 3 });

  for (let index = 0; index < 10; index += 1) log.record('voice_reconnect_failed', { guildId: String(index) });
  log.record('shutdown', { signal: 'SIGTERM' });
  await log.flush();
  log.stop();

  assert.equal(store.docs.filter((doc) => doc.type === 'voice_reconnect_failed').length, 3);
  assert.equal(store.docs.filter((doc) => doc.type === 'shutdown').length, 1);
  assert.equal(log.dropped, 7);
});

test('failed writes stay queued for a retry and never throw', async () => {
  const store = createCollection();
  const clock = { now: Date.parse('2026-12-08T10:00:00Z') };
  const log = createLog(store.collection, clock, { retryDelayMs: 60_000 });

  log.record('mongo_down');
  store.failOnce(new Error('connection closed'));
  await log.flush();
  assert.equal(store.docs.length, 0);
  assert.equal(log.queue.length, 1);

  log.record('mongo_up');
  await log.drain(500);
  log.stop();
  assert.deepEqual(store.docs.map((doc) => doc.type), ['mongo_down', 'mongo_up']);
});

test('only failed documents of a partial write are retried', () => {
  const batch = ['a', 'b', 'c'];
  assert.deepEqual(retryableDocs(new Error('network'), batch), batch);
  assert.deepEqual(retryableDocs({ writeErrors: [{ index: 1, code: 11000 }, { index: 2, code: 91 }] }, batch), ['c']);
  assert.deepEqual(retryableDocs({ writeErrors: { err: { index: 0, code: 6 } } }, batch), ['a']);
});

test('draining gives up after the timeout when the database hangs', async () => {
  const clock = { now: Date.parse('2026-12-08T10:00:00Z') };
  const log = createLog({
    insertMany: () => new Promise(() => {}),
    updateOne: async () => null,
    find: () => ({ sort() { return this; }, limit() { return this; }, toArray: async () => [] }),
  }, clock);
  log.record('shutdown', { signal: 'SIGTERM' });
  const started = Date.now();
  await log.drain(30);
  log.stop();
  assert.ok(Date.now() - started < 1_000);
});

test('a start records the uptime of the previous run', async () => {
  const startedAt = new Date('2026-12-08T08:00:00Z');
  const store = createCollection([
    { _id: 'a', type: 'process_start', shard: 1, at: startedAt, lastSeenAt: new Date('2026-12-08T09:00:00Z') },
    { _id: 'b', type: 'process_start', shard: 0, at: new Date('2026-12-08T09:30:00Z') },
  ]);
  const clock = { now: Date.parse('2026-12-08T10:00:00Z') };
  const log = createLog(store.collection, clock);

  await log.recordStart();
  await log.flush();
  await log.markAlive();
  log.stop();

  const start = store.docs.find((doc) => doc.type === 'process_start' && doc.shard === 1 && doc._id !== 'a');
  assert.equal((start?.details as { previousUptimeSeconds?: number }).previousUptimeSeconds, 3_600);
  assert.equal(store.updates[0]?.filter._id, start?._id);
});

test('previous uptime prefers the shutdown report over the alive marker', () => {
  const start = { at: new Date('2026-12-08T08:00:00Z'), lastSeenAt: new Date('2026-12-08T08:10:00Z') };
  assert.equal(previousUptimeSeconds(start, { details: { uptimeSeconds: 700 } }), 700);
  assert.equal(previousUptimeSeconds(start, null), 600);
  assert.equal(previousUptimeSeconds(null, null), null);
});

test('gateway outages, voice reconnect failures and health transitions become events', () => {
  const recorded: Array<{ type: string; details?: Record<string, unknown> }> = [];
  const gateway = new EventEmitter();
  const binding = bindBotEvents({ record: (type, details) => recorded.push({ type, ...(details ? { details } : {}) }) }, gateway);

  gateway.emit('READY');
  gateway.emit('close', 1006);
  gateway.emit('close', 1006);
  gateway.emit('invalid_session', { canResume: false });
  gateway.emit('RESUMED');
  reportStabilitySignal({ type: 'voice_reconnect', outcome: 'failed', guildId: '42', reason: 'attempts_exhausted' });
  reportStabilitySignal({ type: 'voice_reconnect', outcome: 'restored', guildId: '42', reason: null });
  binding.noteNodeLink(true);
  binding.noteNodeLink(false);
  binding.noteNodeLink(false);
  binding.noteNodeLink(true);
  binding.noteMongo(false);
  binding.unbind();
  gateway.emit('close', 1000);

  assert.deepEqual(recorded.map((entry) => entry.type), [
    'gateway_disconnect',
    'gateway_invalid_session',
    'gateway_reconnect',
    'voice_reconnect_failed',
    'nodelink_down',
    'nodelink_up',
    'mongo_down',
  ]);
  assert.equal(recorded[2]?.details?.kind, 'resume');
  assert.equal(recorded[3]?.details?.guildId, '42');
});
