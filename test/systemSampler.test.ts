import test from 'node:test';
import assert from 'node:assert/strict';

import { MetricsRegistry } from '../src/monitoring/metrics.ts';
import { SystemSampler, seriesKey, type SystemSampleDoc } from '../src/analytics/systemSampler.ts';

function createSampler(clock: { now: Date }) {
  const registry = new MetricsRegistry({ prefix: 'fluxer_bot_' });
  const sessions = registry.gauge('sessions_active', 'sessions');
  const commands = registry.counter('commands_total', 'commands');
  const build = registry.gauge('build_info', 'build');
  const samples: SystemSampleDoc[] = [];
  const hourly: Array<{ filter: Record<string, unknown>; update: Record<string, Record<string, unknown>> }> = [];
  const daily: Array<{ filter: Record<string, unknown>; update: Record<string, Record<string, unknown>> }> = [];
  const sampler = new SystemSampler({
    registry,
    samples: { insertOne: async (doc: SystemSampleDoc) => { samples.push(doc); } },
    hourly: { updateOne: async (filter: Record<string, unknown>, update: Record<string, unknown>) => { hourly.push({ filter, update: update as Record<string, Record<string, unknown>> }); } },
    daily: { updateOne: async (filter: Record<string, unknown>, update: Record<string, unknown>) => { daily.push({ filter, update: update as Record<string, Record<string, unknown>> }); } },
    shard: 1,
    version: '1.0.0',
    extraGauges: () => ({ listeners: 7 }),
    now: () => clock.now,
    rollupEveryTicks: 2,
  });
  return { sampler, sessions, commands, build, samples, hourly, daily };
}

test('series keys are safe mongo field names', () => {
  assert.equal(seriesKey('fluxer_bot_build_info', { version: '0.22.1' }), 'build_info|version=0_22_1');
  assert.equal(seriesKey('fluxer_bot_commands_total', { outcome: 'success', command: 'play' }), 'commands_total|command=play,outcome=success');
});

test('samples keep gauges and only the counter growth since the last tick', async () => {
  const clock = { now: new Date('2026-12-16T10:00:00Z') };
  const { sampler, sessions, commands, samples } = createSampler(clock);
  sessions.set(12);
  commands.inc(3, { command: 'play', outcome: 'success' });
  await sampler.tick();
  commands.inc(2, { command: 'play', outcome: 'success' });
  clock.now = new Date('2026-12-16T10:01:00Z');
  await sampler.tick();
  clock.now = new Date('2026-12-16T10:02:00Z');
  await sampler.tick();

  assert.equal(samples.length, 3);
  assert.equal(samples[0]!.g.sessions_active, 12);
  assert.equal(samples[0]!.g.listeners, 7);
  assert.deepEqual(samples[0]!.d, { 'commands_total|command=play,outcome=success': 3 });
  assert.deepEqual(samples[1]!.d, { 'commands_total|command=play,outcome=success': 2 });
  assert.deepEqual(samples[2]!.d, {});
});

test('the hourly rollup sums growth and keeps peaks per day', async () => {
  const clock = { now: new Date('2026-12-16T10:00:00Z') };
  const { sampler, sessions, commands, hourly, daily } = createSampler(clock);
  sessions.set(10);
  commands.inc(4, { command: 'skip', outcome: 'success' });
  await sampler.tick();
  sessions.set(14);
  clock.now = new Date('2026-12-16T10:01:00Z');
  await sampler.tick();

  assert.equal(hourly.length, 1);
  assert.deepEqual(hourly[0]!.filter, { _id: '2026-12-16T10:00:00.000Z|1' });
  assert.equal(hourly[0]!.update.$inc!.samples, 2);
  assert.equal(hourly[0]!.update.$inc!['d.commands_total|command=skip,outcome=success'], 4);
  assert.equal(hourly[0]!.update.$inc!['gSum.sessions_active'], 24);
  assert.equal(hourly[0]!.update.$max!['gMax.sessions_active'], 14);
  assert.deepEqual(daily[0]!.filter, { _id: '2026-12-16' });
  assert.deepEqual(daily[0]!.update.$max, { 'shards.1.peakSessions': 14, 'shards.1.peakListeners': 7 });
});

test('a new hour flushes the previous one', async () => {
  const clock = { now: new Date('2026-12-16T10:59:00Z') };
  const { sampler, sessions, hourly } = createSampler(clock);
  sampler.rollupEveryTicks = 100;
  sessions.set(3);
  await sampler.tick();
  clock.now = new Date('2026-12-16T11:00:00Z');
  await sampler.tick();
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(hourly.map((entry) => entry.filter._id), ['2026-12-16T10:00:00.000Z|1']);
  await sampler.stop();
  assert.deepEqual(hourly.map((entry) => entry.filter._id), ['2026-12-16T10:00:00.000Z|1', '2026-12-16T11:00:00.000Z|1']);
});
