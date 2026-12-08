import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { Gateway } from '../src/gateway.ts';
import { VoiceConnection, VoiceJoinRefusedError } from '../src/voice/VoiceConnection.ts';
import {
  VOICE_JOIN_QUEUE_JITTER_MS,
  parseVoiceJoinRefusal,
  voiceJoinQueueDelayMs,
  withVoiceJoinSlot,
} from '../src/voice/voiceJoin.ts';
import {
  connectPreparedSession,
  describeVoiceJoinRefusal,
  isRetryableVoiceConnectFailure,
} from '../src/bot/commands/helpers/context.ts';

function createGateway() {
  const events = new EventEmitter();
  const joins: Array<{ guildId: string; channelId: string; at: number }> = [];
  const leaves: Array<{ guildId: string; connectionId: string | null }> = [];
  return {
    joins,
    leaves,
    joinVoice(guildId: string, channelId: string) {
      joins.push({ guildId, channelId, at: Date.now() });
      return true;
    },
    leaveVoice(guildId: string, connectionId: string | null = null) {
      leaves.push({ guildId, connectionId });
      return true;
    },
    on(event: string, listener: (data: unknown) => void) {
      events.on(event, listener);
    },
    off(event: string, listener: (data: unknown) => void) {
      events.off(event, listener);
    },
    emit(event: string, data: unknown) {
      events.emit(event, data);
    },
    listenerCount(event: string) {
      return events.listenerCount(event);
    },
  };
}

function createConnection(gateway: ReturnType<typeof createGateway>, guildId = 'guild-1', connectTimeoutMs = 2_000) {
  return new VoiceConnection(gateway as never, guildId, { logger: null, connectTimeoutMs } as never);
}

async function waitFor(check: () => boolean, timeoutMs = 1_000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not reached in time');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

test('a refused join fails at once with the refusal code instead of timing out', async () => {
  const gateway = createGateway();
  const connection = createConnection(gateway, 'guild-1', 10_000);

  const startedAt = Date.now();
  const pending = connection._connect('voice-a');
  await waitFor(() => gateway.joins.length === 1);
  gateway.emit('GATEWAY_ERROR', { code: 'VOICE_CHANNEL_FULL', message: 'Voice channel is full' });

  await assert.rejects(pending, (err: unknown) => {
    assert.ok(err instanceof VoiceJoinRefusedError);
    assert.equal(err.code, 'VOICE_CHANNEL_FULL');
    assert.equal(err.retryable, false);
    return true;
  });
  assert.ok(Date.now() - startedAt < 1_000, 'the refusal must not wait for the connect timeout');
  assert.deepEqual(gateway.leaves, [], 'a refused join holds no connection to leave');
  assert.equal(gateway.listenerCount('GATEWAY_ERROR'), 0);
  assert.equal(gateway.listenerCount('VOICE_JOIN_QUEUED'), 0);
  assert.equal(gateway.listenerCount('VOICE_SERVER_UPDATE'), 0);
});

test('a gateway error about a missing connection id is not taken as a join refusal', async () => {
  const gateway = createGateway();
  const connection = createConnection(gateway);

  const pending = connection._waitForVoiceServer('voice-a', () => true);
  gateway.emit('GATEWAY_ERROR', { code: 'VOICE_MISSING_CONNECTION_ID' });
  gateway.emit('VOICE_SERVER_UPDATE', { guild_id: 'guild-1', channel_id: 'voice-a', connection_id: 'conn-a', endpoint: 'wss://a', token: 't' });

  const update = await pending;
  assert.equal(update.connection_id, 'conn-a');
});

test('a promotion wait without a join of its own ignores gateway errors', async () => {
  const gateway = createGateway();
  const connection = createConnection(gateway, 'guild-1', 60);

  const pending = connection._waitForVoiceServer('voice-a');
  gateway.emit('GATEWAY_ERROR', { code: 'VOICE_CHANNEL_FULL' });

  await assert.rejects(pending, /Timeout waiting for VOICE_SERVER_UPDATE/);
});

test('joins on one gateway wait for each other so a refusal reaches the right one', async () => {
  const gateway = createGateway();
  const first = createConnection(gateway, 'guild-1');
  const second = createConnection(gateway, 'guild-2');

  const firstPending = first._connect('voice-a');
  const secondPending = second._connect('voice-b');
  await waitFor(() => gateway.joins.length === 1);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(gateway.joins.length, 1, 'the second join must wait until the first one is answered');

  gateway.emit('GATEWAY_ERROR', { code: 'VOICE_PERMISSION_DENIED' });
  await assert.rejects(firstPending, (err: unknown) => err instanceof VoiceJoinRefusedError && err.code === 'VOICE_PERMISSION_DENIED');

  await waitFor(() => gateway.joins.length === 2);
  assert.equal(gateway.joins[1]?.guildId, 'guild-2');
  gateway.emit('VOICE_SERVER_UPDATE', { guild_id: 'guild-2', channel_id: 'voice-b', connection_id: 'conn-b', endpoint: '', token: '' });
  await assert.rejects(secondPending, /missing endpoint or token/);
});

test('joins on different gateways do not block each other', async () => {
  const shardA = createGateway();
  const shardB = createGateway();
  const first = createConnection(shardA, 'guild-1', 200);
  const second = createConnection(shardB, 'guild-2', 200);

  const firstPending = first._connect('voice-a');
  const secondPending = second._connect('voice-b');
  await waitFor(() => shardA.joins.length === 1 && shardB.joins.length === 1);

  await assert.rejects(firstPending, /Timeout/);
  await assert.rejects(secondPending, /Timeout/);
});

test('the join slot is released when the waiting join throws', async () => {
  const gateway = {};
  await assert.rejects(withVoiceJoinSlot(gateway, async () => { throw new Error('boom'); }), /boom/);
  const value = await withVoiceJoinSlot(gateway, async () => 'next');
  assert.equal(value, 'next');
});

test('a queued stage join is sent again after the given wait and keeps waiting past the timeout', async () => {
  const gateway = createGateway();
  const connection = createConnection(gateway, 'guild-1', 80);

  const pending = connection._connect('stage-a');
  await waitFor(() => gateway.joins.length === 1);
  const queuedAt = Date.now();
  gateway.emit('VOICE_JOIN_QUEUED', { guild_id: 'guild-1', channel_id: 'stage-a', retry_after_ms: 120 });

  await waitFor(() => gateway.joins.length === 2, 1_000);
  const resentAfter = (gateway.joins[1]?.at ?? 0) - queuedAt;
  assert.ok(resentAfter >= 115, `the join was sent again after ${resentAfter}ms, before retry_after_ms`);
  assert.ok(resentAfter < 120 + VOICE_JOIN_QUEUE_JITTER_MS + 100, `the join was sent again after ${resentAfter}ms`);
  assert.equal(gateway.joins[1]?.channelId, 'stage-a');

  gateway.emit('VOICE_SERVER_UPDATE', { guild_id: 'guild-1', channel_id: 'stage-a', connection_id: 'conn-a', endpoint: '', token: '' });
  await assert.rejects(pending, /missing endpoint or token/, 'the queued join must end with the grant, not a timeout');
});

test('a queue notice for another channel does not touch the pending join', async () => {
  const gateway = createGateway();
  const connection = createConnection(gateway, 'guild-1', 60);

  const pending = connection._connect('voice-a');
  await waitFor(() => gateway.joins.length === 1);
  gateway.emit('VOICE_JOIN_QUEUED', { guild_id: 'guild-1', channel_id: 'stage-b', retry_after_ms: 10 });

  await assert.rejects(pending, /Timeout waiting for VOICE_SERVER_UPDATE/);
  assert.equal(gateway.joins.length, 1);
});

test('the queue delay adds at most the documented jitter', () => {
  assert.equal(voiceJoinQueueDelayMs(1_000, () => 0), 1_000);
  assert.equal(voiceJoinQueueDelayMs(1_000, () => 0.999_999), 1_000 + VOICE_JOIN_QUEUE_JITTER_MS);
  assert.equal(voiceJoinQueueDelayMs('nonsense', () => 0), 0);
  assert.equal(voiceJoinQueueDelayMs(-5, () => 0), 0);
});

test('only a token failure counts as a refusal worth retrying', () => {
  assert.equal(isRetryableVoiceConnectFailure(new VoiceJoinRefusedError('VOICE_TOKEN_FAILED')), true);
  for (const code of ['VOICE_CHANNEL_FULL', 'STAGE_FULL', 'VOICE_PERMISSION_DENIED', 'VOICE_MEMBER_TIMED_OUT', 'VOICE_CONNECTION_LIMIT_REACHED']) {
    assert.equal(isRetryableVoiceConnectFailure(new VoiceJoinRefusedError(code)), false, code);
  }
  assert.equal(parseVoiceJoinRefusal({}), null);
  assert.equal(parseVoiceJoinRefusal(null), null);
});

test('refusals map to specific messages and unknown codes to a generic one', () => {
  const t = ((key: string, params?: Record<string, unknown>) => (params?.code ? `${key}:${params.code}` : key)) as never;
  assert.equal(describeVoiceJoinRefusal(t, new VoiceJoinRefusedError('VOICE_CHANNEL_FULL')), 'errors.voiceChannelFull');
  assert.equal(describeVoiceJoinRefusal(t, new VoiceJoinRefusedError('STAGE_FULL')), 'errors.voiceStageFull');
  assert.equal(describeVoiceJoinRefusal(t, new VoiceJoinRefusedError('VOICE_PERMISSION_DENIED')), 'errors.voicePermissionDenied');
  assert.equal(describeVoiceJoinRefusal(t, new VoiceJoinRefusedError('VOICE_CAMERA_USER_LIMIT')), 'errors.voiceJoinRefused:VOICE_CAMERA_USER_LIMIT');
  assert.equal(describeVoiceJoinRefusal(t, new Error('Timeout waiting for VOICE_SERVER_UPDATE.')), null);
});

function makeCommandContext() {
  return {
    guildId: 'guild-1',
    t: (key: string) => key,
    sessions: {
      adoptVoiceChannel: () => {},
      syncPersistentVoiceState: async () => {},
      destroy: async () => {},
    },
    rest: { getGuildMember: async () => ({ deaf: false }) },
    botUserId: 'bot-1',
  } as never;
}

test('a command does not retry a full channel and tells the user why', async () => {
  let attempts = 0;
  const session = {
    sessionId: 's1',
    connection: {
      connected: false,
      async connect() {
        attempts += 1;
        throw new VoiceJoinRefusedError('VOICE_CHANNEL_FULL');
      },
    },
  } as never;

  await assert.rejects(
    connectPreparedSession(makeCommandContext(), { hadSession: false, hasUsablePlayer: true, resolvedVoice: 'vc-1', session } as never),
    /errors\.voiceChannelFull/,
  );
  assert.equal(attempts, 1);
});

test('a command retries a failed voice token', async () => {
  let attempts = 0;
  const session = {
    sessionId: 's1',
    connection: {
      connected: false,
      async connect() {
        attempts += 1;
        if (attempts === 1) throw new VoiceJoinRefusedError('VOICE_TOKEN_FAILED');
      },
    },
  } as never;

  await connectPreparedSession(makeCommandContext(), { hadSession: true, hasUsablePlayer: true, resolvedVoice: 'vc-1', session } as never);
  assert.equal(attempts, 2);
});

test('auto reconnect gives up at once when the join is refused for good', async () => {
  const gateway = createGateway();
  const connection = createConnection(gateway);
  connection._reconnectBaseDelayMs = 1;
  connection._reconnectMaxDelayMs = 1;
  let attempts = 0;
  connection.connect = async () => {
    attempts += 1;
    throw new VoiceJoinRefusedError('VOICE_PERMISSION_DENIED');
  };
  const failures: unknown[] = [];
  connection.onReconnectFailed = (err) => { failures.push(err); };

  await connection._runAutoReconnect('voice-a');

  assert.equal(attempts, 1);
  assert.equal(failures.length, 1);
  assert.equal((failures[0] as VoiceJoinRefusedError).code, 'VOICE_PERMISSION_DENIED');
});

test('the gateway passes a voice join queue notice on to listeners', () => {
  const gateway = new Gateway({ url: 'wss://gateway.example/', token: 'token', logger: null });
  const received: unknown[] = [];
  gateway.on('VOICE_JOIN_QUEUED', (data) => received.push(data));
  gateway.on('GATEWAY_ERROR', (data) => received.push(data));
  (gateway as unknown as { _send: () => boolean })._send = () => true;

  gateway._handlePacket({ op: 0, t: 'VOICE_JOIN_QUEUED', s: 1, d: { guild_id: 'guild-1', channel_id: 'stage-a', retry_after_ms: 500 } });
  gateway._handlePacket({ op: 12, d: { code: 'STAGE_FULL', message: 'This stage is full' } });

  assert.deepEqual(received, [
    { guild_id: 'guild-1', channel_id: 'stage-a', retry_after_ms: 500 },
    { code: 'STAGE_FULL', message: 'This stage is full' },
  ]);
});
