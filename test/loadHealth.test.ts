import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { refusalReason } from '../src/analytics/analyticsRecorder.ts';
import { ValidationError } from '../src/core/errors.ts';
import { LoadHealth } from '../src/monitoring/loadHealth.ts';
import { MusicPlayer } from '../src/player/MusicPlayer.ts';
import { NodeLinkClient } from '../src/player/musicPlayer/NodeLinkClient.ts';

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

test('links and searches both tell the listener when NodeLink does not answer', async (t) => {
  const hanging = createServer(() => {});
  hanging.listen(0, '127.0.0.1');
  await once(hanging, 'listening');
  t.after(() => {
    hanging.closeAllConnections();
    hanging.close();
  });
  const client = new NodeLinkClient({
    baseUrl: `http://127.0.0.1:${(hanging.address() as AddressInfo).port}`,
    requestTimeoutMs: 50,
    linkTimeoutMs: 50,
  });
  const player = new MusicPlayer({ connected: false } as never, { nodeLinkEnabled: true, nodeLinkRoutingMode: 'all', nodeLinkClient: client } as never);
  player.nodeLinkClient = client;

  for (const query of ['https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'some song']) {
    await assert.rejects(player.previewTracks(query, { requestedBy: '1', limit: 1 }), { translationKey: 'errors.loadUnavailable' });
  }
});
