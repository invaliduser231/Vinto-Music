import test from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';

import { Gateway, VOICE_STATE_UPDATE_WINDOW_MS } from '../src/gateway.ts';
import { VoiceConnection } from '../src/voice/VoiceConnection.ts';
import { runtimeMethods } from '../src/bot/sessionManager/runtimeMethods.ts';

type Sent = { op: number; d: Record<string, unknown> };

function createGateway() {
  const gateway = new Gateway({ url: 'wss://gateway.example/', token: 'token', logger: null });
  const sent: Sent[] = [];
  gateway.ws = {
    readyState: WebSocket.OPEN,
    send: (raw: string) => sent.push(JSON.parse(raw) as Sent),
  } as never;
  return { gateway, sent };
}

function createConnection() {
  const joins: Array<Record<string, unknown>> = [];
  const gateway = {
    joinVoice(_guildId: string, _channelId: string, options: Record<string, unknown> = {}) {
      joins.push(options);
      return true;
    },
    leaveVoice() {
      return true;
    },
    on() {},
    off() {},
  };
  const connection = new VoiceConnection(gateway as never, 'guild-1', { logger: null });
  connection.room = { isConnected: true } as never;
  connection.channelId = 'voice-1';
  connection.connectionId = 'conn-1';
  return { connection, joins };
}

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 450));
}

test('pausing mutes the bot and resuming unmutes it with the connection id', async () => {
  const { connection, joins } = createConnection();

  assert.equal(connection.pauseAudio(), true);
  await settle();
  assert.deepEqual(joins.at(-1), { selfDeaf: true, selfMute: true, connectionId: 'conn-1' });

  assert.equal(connection.resumeAudio(), true);
  await settle();
  assert.deepEqual(joins.at(-1), { selfDeaf: true, selfMute: false, connectionId: 'conn-1' });
  assert.equal(joins.length, 2);
});

test('a quick pause and resume sends no voice state update at all', async () => {
  const { connection, joins } = createConnection();

  connection.pauseAudio();
  connection.resumeAudio();
  await settle();

  assert.equal(joins.length, 0);
});

test('a fresh connection starts unmuted', async () => {
  const { connection } = createConnection();
  connection.setSelfMute(true);
  connection._clearSelfMuteTimer();
  connection._waitForVoiceServer = async () => ({ guild_id: 'guild-1', channel_id: 'voice-1', connection_id: 'conn-2' }) as never;

  await connection._connect('voice-1').catch(() => null);

  assert.equal(connection.selfMuted, false);
});

test('a 24/7 session mutes itself once the queue runs dry', async () => {
  const muted: boolean[] = [];
  const session = {
    settings: { stayInVoiceEnabled: true },
    player: { playing: false, currentTrack: null },
    connection: { setSelfMute: (value: boolean) => muted.push(value) },
  };
  const host = { emit() {}, _clearIdleTimer() {}, _scheduleIdleTimeout() {} };

  await runtimeMethods._handleQueueEmpty.call(host as never, session as never);
  assert.deepEqual(muted, [true]);

  session.settings.stayInVoiceEnabled = false;
  await runtimeMethods._handleQueueEmpty.call(host as never, session as never);
  assert.deepEqual(muted, [true]);
});

test('voice state updates beyond two per second are queued and merged per connection', async () => {
  const { gateway, sent } = createGateway();

  gateway.joinVoice('guild-1', 'voice-1');
  gateway.joinVoice('guild-1', 'voice-2');
  gateway.joinVoice('guild-1', 'voice-1', { connectionId: 'conn-1', selfMute: true });
  gateway.joinVoice('guild-1', 'voice-1', { connectionId: 'conn-1', selfMute: false });
  gateway.joinVoice('guild-1', 'voice-2', { connectionId: 'conn-2', selfMute: true });

  assert.equal(sent.length, 2);
  assert.equal(gateway.pendingVoiceStateUpdates.size, 2);

  await new Promise((resolve) => setTimeout(resolve, VOICE_STATE_UPDATE_WINDOW_MS + 50));

  assert.deepEqual(sent.slice(2).map((entry) => [entry.d.connection_id, entry.d.self_mute]), [
    ['conn-1', false],
    ['conn-2', true],
  ]);
  gateway._clearTimers();
});

test('leaving drops an update that is still waiting for that connection', () => {
  const { gateway, sent } = createGateway();
  gateway.joinVoice('guild-1', 'voice-1');
  gateway.joinVoice('guild-1', 'voice-2');
  gateway.joinVoice('guild-1', 'voice-1', { connectionId: 'conn-1', selfMute: true });

  gateway.leaveVoice('guild-1', 'conn-1');

  assert.equal(gateway.pendingVoiceStateUpdates.size, 0);
  assert.equal(sent.at(-1)?.d.channel_id, null);
  gateway._clearTimers();
});
