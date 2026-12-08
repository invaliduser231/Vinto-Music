import test from 'node:test';
import assert from 'node:assert/strict';

import { Gateway } from '../src/gateway.ts';

function captureIdentify(options: Record<string, unknown>) {
  const gateway = new Gateway({
    url: 'wss://gateway.example/',
    token: 'token',
    logger: null,
    ...options,
  } as never) as never as {
    _identify: () => void;
    _send: (op: number, payload: unknown) => void;
  };

  const sent: Array<{ op: number; payload: Record<string, unknown> }> = [];
  gateway._send = (op, payload) => {
    sent.push({ op, payload: payload as Record<string, unknown> });
  };
  gateway._identify();
  return sent[0]?.payload ?? {};
}

test('a single shard identifies without a shard field', () => {
  const payload = captureIdentify({});
  assert.equal('shard' in payload, false, 'an unsharded bot must not announce a shard');
});

test('a sharded bot announces its position', () => {
  const payload = captureIdentify({ shardId: 1, shardCount: 3 });
  assert.deepEqual(payload.shard, [1, 3]);
});

test('a shard id beyond the count is clamped instead of identifying wrong', () => {
  const payload = captureIdentify({ shardId: 9, shardCount: 2 });
  assert.deepEqual(payload.shard, [1, 2]);
});

test('the token survives next to the shard', () => {
  const payload = captureIdentify({ shardId: 0, shardCount: 2 });
  assert.equal(payload.token, 'token');
  assert.deepEqual(payload.shard, [0, 2]);
});

test('identify sends no intents because fluxer has none', () => {
  const payload = captureIdentify({ intents: 512 });
  assert.equal('intents' in payload, false);
});

test('identify asks fluxer to skip events the bot never reads', () => {
  const payload = captureIdentify({});
  const ignored = payload.ignored_events as string[];
  assert.ok(ignored.includes('TYPING_START'));
  assert.ok(ignored.includes('MESSAGE_UPDATE'));
  assert.ok(ignored.length <= 256);
  for (const handled of ['MESSAGE_CREATE', 'MESSAGE_REACTION_ADD', 'MESSAGE_REACTION_REMOVE', 'VOICE_STATE_UPDATE', 'VOICE_SERVER_UPDATE', 'GUILD_CREATE', 'STAGE_COUNTS_UPDATE']) {
    assert.equal(ignored.includes(handled), false, `${handled} must reach the bot`);
  }
});
