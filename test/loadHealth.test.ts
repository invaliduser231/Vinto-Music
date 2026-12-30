import test from 'node:test';
import assert from 'node:assert/strict';

import { refusalReason } from '../src/analytics/analyticsRecorder.ts';
import { ValidationError } from '../src/core/errors.ts';
import { LoadHealth } from '../src/monitoring/loadHealth.ts';

function createHealth() {
  const changes: string[] = [];
  let now = 0;
  const health = new LoadHealth({
    now: () => now,
    onChange: ({ down, failed, total }) => changes.push(down ? `down ${failed}/${total}` : 'up'),
  });
  return {
    changes,
    feed: (results: string, stepMs = 1_000) => {
      for (const result of results) {
        now += stepMs;
        health.record(result === '+');
      }
    },
  };
}

test('an outage is reported once and so is the recovery', () => {
  const { changes, feed } = createHealth();
  feed('++------------');
  assert.deepEqual(changes, ['down 6/8']);
  feed('+-++');
  assert.equal(changes.length, 1);
  feed('++++');
  assert.deepEqual(changes, ['down 6/8', 'up']);
});

test('single failures and old failures stay quiet', () => {
  const mixed = createHealth();
  mixed.feed('+-+-+--++-+-+-+-');
  assert.deepEqual(mixed.changes, []);

  const slow = createHealth();
  slow.feed('------------', 15 * 60_000);
  assert.deepEqual(slow.changes, []);
});

test('refusal reasons never contain what someone typed', () => {
  assert.equal(refusalReason(new ValidationError('x', { translationKey: 'errors.loadUnavailable' })), 'errors.loadUnavailable');
  assert.equal(
    refusalReason(new ValidationError('No results for `my song` in <#1558590655419129857> at https://a.b/c, **Artist**')),
    'No results for <text> in <id> at <url> <text>',
  );
  assert.equal(refusalReason(null), null);
});
