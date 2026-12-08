import test from 'node:test';
import assert from 'node:assert/strict';

import {
  StabilityReport,
  classifyRestarts,
  earlyStopPipeline,
  formatStabilityFields,
  summarizeEarlyStops,
  type LifecycleEvent,
} from '../src/bot/services/stabilityReport.ts';

process.env.BOT_OWNER_USER_ID = '999999';
const { registerCommands } = await import('../src/bot/commands/index.ts');
const { CommandRegistry } = await import('../src/bot/commandRegistry.ts');

const at = (iso: string) => new Date(iso);

test('a start after a shutdown is clean, after a watchdog exit is a watchdog restart, otherwise a crash', () => {
  const events: LifecycleEvent[] = [
    { type: 'process_start', shard: 0, at: at('2026-11-01T00:00:00Z') },
    { type: 'shutdown', shard: 0, at: at('2026-12-02T00:00:00Z') },
    { type: 'process_start', shard: 0, at: at('2026-12-02T00:01:00Z') },
    { type: 'process_start', shard: 0, at: at('2026-12-04T00:00:00Z') },
    { type: 'watchdog_exit', shard: 0, at: at('2026-12-05T00:00:00Z') },
    { type: 'process_start', shard: 0, at: at('2026-12-05T00:01:00Z') },
    { type: 'process_start', shard: 1, at: at('2026-12-03T00:00:00Z') },
  ];
  assert.deepEqual(classifyRestarts(events, at('2026-12-01T00:00:00Z')), {
    total: 4,
    clean: 1,
    watchdog: 1,
    crash: 1,
    unknown: 1,
  });
});

test('early stop totals skip thin days when picking the worst one', () => {
  const summary = summarizeEarlyStops([
    { day: '2026-12-01', ends: 100, early: 2 },
    { day: '2026-12-02', ends: 50, early: 5 },
    { day: '2026-12-03', ends: 4, early: 4 },
  ]);
  assert.equal(summary.trackEnds, 154);
  assert.equal(summary.earlyStops, 11);
  assert.deepEqual(summary.worstDay, { day: '2026-12-02', rate: 0.1, ends: 50 });
  assert.equal(summarizeEarlyStops([]).earlyStopRate, null);
});

test('the early stop pipeline only counts error and disconnect ends before 90 percent', () => {
  const pipeline = earlyStopPipeline(at('2026-12-01T00:00:00Z'));
  const text = JSON.stringify(pipeline);
  assert.match(text, /"error","disconnected"/);
  assert.match(text, /0\.9/);
  assert.deepEqual((pipeline[0]?.$match as Record<string, unknown>).endReason, { $type: 'string' });
});

function createReport() {
  const lifecycle = [
    { type: 'shutdown', shard: 0, at: at('2026-11-20T00:00:00Z') },
    { type: 'process_start', shard: 0, at: at('2026-12-07T00:00:00Z') },
    { type: 'process_start', shard: 0, at: at('2026-12-08T00:00:00Z') },
  ];
  return new StabilityReport({
    now: () => at('2026-12-09T00:00:00Z'),
    botEvents: {
      find(filter: Record<string, unknown>) {
        const range = filter.at as { $gte?: Date; $lt?: Date };
        let rows = lifecycle.filter((event) => (
          (!range.$gte || event.at >= range.$gte) && (!range.$lt || event.at < range.$lt)
        ));
        const cursor = {
          sort(spec: Record<string, 1 | -1>) {
            const direction = spec.at ?? 1;
            rows = [...rows].sort((a, b) => (a.at.getTime() - b.at.getTime()) * direction);
            return cursor;
          },
          limit(count: number) {
            rows = rows.slice(0, count);
            return cursor;
          },
          async toArray() {
            return rows as Array<Record<string, unknown>>;
          },
        };
        return cursor;
      },
      aggregate: () => ({ toArray: async () => [{ _id: 'gateway_disconnect', count: 3 }, { _id: 'nodelink_down', count: 1 }] }),
    },
    playEvents: {
      aggregate: () => ({ toArray: async () => [{ _id: '2026-12-08', ends: 40, early: 2 }] }),
    },
  });
}

test('a window combines restarts, early stops and outage counts', async () => {
  const window = await createReport().window(7);
  assert.deepEqual(window.restarts, { total: 2, clean: 1, watchdog: 0, crash: 1, unknown: 0 });
  assert.equal(window.restartsPerWeek, 2);
  assert.equal(window.earlyStopRate, 0.05);
  assert.equal(window.events.gateway_disconnect, 3);

  const fields = formatStabilityFields([window]);
  const text = fields.map((field) => `${field.name}: ${field.value}`).join('\n');
  assert.match(text, /Restarts: 7d: 2 \(1 clean, 1 crash\)/);
  assert.match(text, /Early stops: 7d: 5\.0% of 40 track ends/);
  assert.match(text, /NodeLink outages: 7d: 1/);
  const forbidden = new Set([183, 8226, 8211, 8212]);
  assert.equal([...text].some((char) => forbidden.has(char.codePointAt(0) ?? 0)), false);
});

test('diag stability replies with the 7 and 30 day summary', async () => {
  const registry = new CommandRegistry();
  registerCommands(registry);
  const diag = registry.resolve('diag');
  const replies: Array<{ title: string; fields: Array<{ name: string; value: string }> }> = [];
  await diag?.execute?.({
    guildId: '111111',
    channelId: '222222',
    authorId: '999999',
    prefix: '!',
    args: ['stability'],
    stability: createReport(),
    reply: {
      async info(title: string, fields: Array<{ name: string; value: string }>) {
        replies.push({ title, fields });
      },
      async warning() {},
    },
  } as never);

  assert.equal(replies.length, 1);
  assert.equal(replies[0]?.title, 'Stability (last 7 and 30 days)');
  assert.match(replies[0]?.fields[0]?.value ?? '', /^7d: .*\n30d: /);
});
