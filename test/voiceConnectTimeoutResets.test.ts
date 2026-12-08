import test from 'node:test';
import assert from 'node:assert/strict';

import { VoiceConnection } from '../src/voice/VoiceConnection.ts';

function createGateway() {
  const calls: Array<{ op: string; guildId: string; connectionId?: string | null }> = [];
  return {
    calls,
    joinVoice(guildId: string) { calls.push({ op: 'join', guildId }); },
    leaveVoice(guildId: string, connectionId: string | null = null) { calls.push({ op: 'leave', guildId, connectionId }); },
    on() {},
    off() {},
  };
}

function createConnection(gateway: ReturnType<typeof createGateway>) {
  return new VoiceConnection(gateway as never, 'guild-1', {
    logger: null,
    connectTimeoutMs: 40,
  } as never);
}

test('a voice server timeout sends no leave without a connection id', async () => {
  const gateway = createGateway();
  const connection = createConnection(gateway);

  await assert.rejects(
    connection._connect('voice-1'),
    /Timeout waiting for VOICE_SERVER_UPDATE/,
  );

  assert.deepEqual(
    gateway.calls.map((entry) => entry.op),
    ['join'],
    'fluxer refuses a guild leave without a connection id, so none may be sent',
  );
});

test('a retry after a timeout issues a fresh join', async () => {
  const gateway = createGateway();
  const connection = createConnection(gateway);

  await assert.rejects(connection._connect('voice-1'));
  await assert.rejects(connection._connect('voice-1'));

  assert.deepEqual(gateway.calls.map((entry) => entry.op), ['join', 'join']);
});

test('an incomplete voice server payload releases the connection it named', async () => {
  const gateway = createGateway();
  const connection = createConnection(gateway);
  connection._waitForVoiceServer = async () => ({ guild_id: 'guild-1', connection_id: 'conn-1', endpoint: '', token: '' }) as never;

  await assert.rejects(connection._connect('voice-1'), /missing endpoint or token/);
  assert.deepEqual(gateway.calls, [
    { op: 'join', guildId: 'guild-1' },
    { op: 'leave', guildId: 'guild-1', connectionId: 'conn-1' },
  ]);
  assert.equal(connection.connectionId, null);
});

test('a retry releases the connection of the previous attempt before it joins again', async () => {
  const gateway = createGateway();
  const connection = createConnection(gateway);
  connection.connectionId = 'conn-old';
  connection._needsVoiceStateReset = true;

  await assert.rejects(connection._connect('voice-1'));

  assert.deepEqual(gateway.calls.map((entry) => [entry.op, entry.connectionId ?? null]), [
    ['leave', 'conn-old'],
    ['join', null],
  ]);
});

test('a gateway that throws on leave does not mask the original failure', async () => {
  const gateway = createGateway();
  gateway.leaveVoice = () => { throw new Error('gateway is gone'); };
  const connection = createConnection(gateway);
  connection._waitForVoiceServer = async () => ({ guild_id: 'guild-1', connection_id: 'conn-1', endpoint: '', token: '' }) as never;

  await assert.rejects(
    connection._connect('voice-1'),
    /missing endpoint or token/,
  );
});
