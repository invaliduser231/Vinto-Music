import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { RoomEvent } from '@livekit/rtc-node';

import { VoiceConnection } from '../src/voice/VoiceConnection.ts';

type Grant = { guild_id: string; channel_id: string; connection_id?: string; endpoint: string; token: string; shard?: number | null };

function createGateway() {
  const emitter = new EventEmitter();
  return {
    emitter,
    joinVoice() {},
    leaveVoice() {},
    on(event: string, listener: (...args: unknown[]) => void) {
      emitter.on(event, listener);
    },
    off(event: string, listener: (...args: unknown[]) => void) {
      emitter.off(event, listener);
    },
  };
}

function createRoom(options: { onConnect?: () => void; failConnect?: boolean } = {}) {
  const emitter = new EventEmitter();
  return {
    emitter,
    connectedWith: null as { url: string; token: string } | null,
    disconnected: false,
    async connect(url: string, token: string) {
      options.onConnect?.();
      if (options.failConnect) throw new Error('connect failed');
      this.connectedWith = { url, token };
    },
    async disconnect() {
      this.disconnected = true;
    },
    on(event: string, listener: (...args: unknown[]) => void) {
      emitter.on(event, listener);
    },
    off(event: string, listener: (...args: unknown[]) => void) {
      emitter.off(event, listener);
    },
    removeAllListeners() {
      emitter.removeAllListeners();
    },
  };
}

function createConnection(gateway = createGateway()) {
  const connection = new VoiceConnection(gateway as never, 'guild-1', { logger: null });
  const audienceRoom = createRoom();
  const mainRoom = createRoom();
  connection.room = audienceRoom as never;
  connection.connectionId = 'audience-connection';
  connection._createRoom = () => mainRoom as never;
  return { connection, gateway, audienceRoom, mainRoom };
}

const MAIN_GRANT: Grant = {
  guild_id: 'guild-1',
  channel_id: 'stage-1',
  connection_id: 'main-connection',
  endpoint: 'main.fluxer.media',
  token: 'speaker-token',
  shard: null,
};

test('a main room grant after promotion moves the connection out of the audience room', async () => {
  const { connection, audienceRoom, mainRoom } = createConnection();

  await connection._adoptSpeakerGrant('stage-1', { ...MAIN_GRANT, token: 'audience-token', shard: 1 }, [MAIN_GRANT]);

  assert.deepEqual(mainRoom.connectedWith, { url: 'wss://main.fluxer.media', token: 'speaker-token' });
  assert.equal(connection.room, mainRoom);
  assert.equal(connection.connectionId, 'main-connection');
  assert.equal(audienceRoom.disconnected, true);
});

test('a connection that already sits in the main room keeps it', async () => {
  const { connection, audienceRoom, mainRoom } = createConnection();

  await connection._adoptSpeakerGrant('stage-1', MAIN_GRANT, []);

  assert.equal(connection.room, audienceRoom);
  assert.equal(mainRoom.connectedWith, null);
  assert.equal(audienceRoom.disconnected, false);
});

test('an audience room grant waits for the main room grant from the gateway', async () => {
  const { connection, gateway, mainRoom } = createConnection();

  const adopted = connection._adoptSpeakerGrant('stage-1', { ...MAIN_GRANT, token: 'audience-token', shard: 2 }, []);
  setTimeout(() => gateway.emitter.emit('VOICE_SERVER_UPDATE', MAIN_GRANT), 5);
  await adopted;

  assert.equal(mainRoom.connectedWith?.token, 'speaker-token');
  assert.equal(connection.room, mainRoom);
});

test('the old connection being replaced during the move does not trigger a reconnect', async () => {
  const gateway = createGateway();
  const connection = new VoiceConnection(gateway as never, 'guild-1', { logger: null });
  const audienceRoom = createRoom();
  const mainRoom = createRoom({ onConnect: () => audienceRoom.emitter.emit(RoomEvent.Disconnected, 2) });
  connection.room = audienceRoom as never;
  connection.channelId = 'stage-1';
  connection._attachRoomListeners(audienceRoom as never);
  connection._createRoom = () => mainRoom as never;
  let reconnects = 0;
  connection._handleUnexpectedRoomDisconnect = () => {
    reconnects += 1;
  };

  await connection._adoptSpeakerGrant('stage-1', { ...MAIN_GRANT, shard: 1 }, [MAIN_GRANT]);

  assert.equal(reconnects, 0);
  assert.equal(connection.room, mainRoom);
});

test('a failed move still leaves the audience room', async () => {
  const { connection, audienceRoom } = createConnection();
  connection._createRoom = () => createRoom({ failConnect: true }) as never;

  await assert.rejects(() => connection._adoptSpeakerGrant('stage-1', { ...MAIN_GRANT, shard: 1 }, [MAIN_GRANT]));
  assert.equal(audienceRoom.disconnected, true);
});

test('after connecting the bot unmutes itself, which a stage promotion leaves muted', async () => {
  const joins: Array<{ channelId: string; options: Record<string, unknown> }> = [];
  const gateway = {
    ...createGateway(),
    joinVoice(_guildId: string, channelId: string, options: Record<string, unknown> = {}) {
      joins.push({ channelId, options });
      return true;
    },
  };
  const connection = new VoiceConnection(gateway as never, 'guild-1', { logger: null });
  const room = { ...createRoom(), isConnected: false };
  room.connect = async function connect() {
    room.isConnected = true;
  };
  connection._createRoom = () => room as never;
  connection._waitForVoiceServer = async () => ({ ...MAIN_GRANT, connection_id: 'conn-1' }) as never;
  connection._ensureAudioTrack = async () => undefined;

  await connection._connect('stage-1');

  assert.equal(joins.length, 2);
  assert.deepEqual(joins[1], { channelId: 'stage-1', options: { selfDeaf: true, selfMute: false, connectionId: 'conn-1' } });
});

test('after a promotion a grant that arrives a moment later is still used', async () => {
  const { connection, mainRoom } = createConnection();
  const laterGrants: Grant[] = [];
  setTimeout(() => laterGrants.push(MAIN_GRANT), 120);

  await connection._adoptSpeakerGrant('stage-1', { ...MAIN_GRANT, token: 'audience-token' }, laterGrants, true);

  assert.equal(connection.room, mainRoom);
  assert.equal(mainRoom.connectedWith?.token, 'speaker-token');
});

test('without a promotion a regular channel does not wait for another grant', async () => {
  const { connection, audienceRoom } = createConnection();
  const started = Date.now();

  await connection._adoptSpeakerGrant('voice-1', { ...MAIN_GRANT, token: 'regular-token' }, [], false);

  assert.equal(connection.room, audienceRoom);
  assert.ok(Date.now() - started < 50);
});
