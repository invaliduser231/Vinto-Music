import test from 'node:test';
import assert from 'node:assert/strict';

import { MetricsRegistry } from '../src/monitoring/metrics.ts';

test('histograms render cumulative buckets, sum and count', () => {
  const registry = new MetricsRegistry();
  const histogram = registry.histogram('session_lifetime_seconds', 'Session lifetime', [60, 10, 600]);
  histogram.observe(5);
  histogram.observe(30);
  histogram.observe(1_000);
  histogram.observe(Number.NaN);

  const output = registry.renderPrometheus();
  assert.match(output, /# TYPE fluxer_bot_session_lifetime_seconds histogram/);
  assert.match(output, /fluxer_bot_session_lifetime_seconds_bucket\{le="10"\} 1\n/);
  assert.match(output, /fluxer_bot_session_lifetime_seconds_bucket\{le="60"\} 2\n/);
  assert.match(output, /fluxer_bot_session_lifetime_seconds_bucket\{le="600"\} 2\n/);
  assert.match(output, /fluxer_bot_session_lifetime_seconds_bucket\{le="\+Inf"\} 3\n/);
  assert.match(output, /fluxer_bot_session_lifetime_seconds_sum 1035\n/);
  assert.match(output, /fluxer_bot_session_lifetime_seconds_count 3\n/);
});

test('an empty histogram still renders zero buckets and labels stay separate', () => {
  const registry = new MetricsRegistry();
  const histogram = registry.histogram('wait_seconds', 'Wait', [1]);
  assert.match(registry.renderPrometheus(), /fluxer_bot_wait_seconds_bucket\{le="1"\} 0\n/);

  histogram.observe(0.5, { kind: 'a' });
  histogram.observe(2, { kind: 'b' });
  const output = registry.renderPrometheus();
  assert.match(output, /fluxer_bot_wait_seconds_bucket\{kind="a",le="1"\} 1\n/);
  assert.match(output, /fluxer_bot_wait_seconds_bucket\{kind="b",le="1"\} 0\n/);
  assert.match(output, /fluxer_bot_wait_seconds_count\{kind="b"\} 1\n/);
  assert.equal(registry.histogram('wait_seconds', 'Wait', [5]), histogram);
});
