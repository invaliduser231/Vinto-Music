import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { VoiceConnection } from '../src/voice/VoiceConnection.ts';
import { SessionManager } from '../src/bot/sessionManager.ts';
import { handleBotVoiceRemoval, type WatchdogHost } from '../src/bot/sessionManager/voiceWatchdog.ts';
import type { Session } from '../src/types/domain.ts';

type Grant = { guild_id: string; channel_id: string; connection_id: string; endpoint: string; token: string };

function createGateway() {
  const emitter = new EventEmitter();
  return {
    emitter,
    joinVoice() {
      return true;
    },
    leaveVoice() {
      return true;
    },
    on(event: string, listener: (...args: unknown[]) => void) {
      emitter.on(event, listener);
    },
    off(event: string, listener: (...args: unknown[]) => void) {
      emitter.off(event, listener);
    },
  };
}

function createRoom(name: string, log: string[], options: { failConnect?: boolean } = {}) {
  const emitter = new EventEmitter();
  return {
    name,
    isConnected: false,
    token: null as string | null,
    async connect(_url: string, token: string) {
      log.push(`connect:${name}`);
      if (options.failConnect) throw new Error('connect failed');
      this.token = token;
      this.isConnected = true;
    },
    async disconnect() {
      log.push(`disconnect:${name}`);
      this.isConnected = false;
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

const FIRST: Grant = { guild_id: 'guild-1', channel_id: '1000001', connection_id: 'conn-1', endpoint: 'one.fluxer.media', token: 'token-1' };

async function connectedConnection(options: { failSecondRoom?: boolean } = {}) {
  const gateway = createGateway();
  const log: string[] = [];
  const connection = new VoiceConnection(gateway as never, 'guild-1', { logger: null });
  const rooms = [createRoom('first', log), createRoom('second', log, { failConnect: options.failSecondRoom === true })];
  connection._createRoom = () => rooms.shift() as never;
  connection._waitForVoiceServer = async () => FIRST as never;
  connection._ensureAudioTrack = async () => undefined;
  connection._moveAudioTrack = async () => {
    log.push('publish');
    return null;
  };
  const moves: Array<[string, string | null]> = [];
  connection.onMoved = (channelId, previousChannelId) => moves.push([channelId, previousChannelId]);
  await connection.connect('1000001');
  return { gateway, connection, log, moves };
}

test('a moderator move connects the new room first and keeps the connection', async () => {
  const { gateway, connection, log, moves } = await connectedConnection();

  gateway.emitter.emit('VOICE_SERVER_UPDATE', { ...FIRST, channel_id: '1000002', endpoint: 'two.fluxer.media', token: 'token-2' });
  assert.ok(connection._grantSwap);
  await connection._grantSwap;

  assert.deepEqual(log, ['connect:first', 'connect:second', 'publish', 'disconnect:first']);
  assert.equal(connection.channelId, '1000002');
  assert.equal(connection.connectionId, 'conn-1');
  assert.equal(connection.connected, true);
  assert.equal(connection.connectingPromise, null);
  assert.deepEqual(moves, [['1000002', '1000001']]);
});

test('a region change swaps rooms without reporting a move', async () => {
  const { gateway, connection, log, moves } = await connectedConnection();

  gateway.emitter.emit('VOICE_SERVER_UPDATE', { ...FIRST, endpoint: 'two.fluxer.media', token: 'token-2' });
  await connection._grantSwap;

  assert.deepEqual(log, ['connect:first', 'connect:second', 'publish', 'disconnect:first']);
  assert.equal(connection.channelId, '1000001');
  assert.deepEqual(moves, []);
});

test('grants for other connections or the grant already in use are ignored', async () => {
  const { gateway, connection, log } = await connectedConnection();

  gateway.emitter.emit('VOICE_SERVER_UPDATE', { ...FIRST, connection_id: 'conn-other', token: 'token-x' });
  gateway.emitter.emit('VOICE_SERVER_UPDATE', { ...FIRST, guild_id: 'guild-2', token: 'token-y' });
  gateway.emitter.emit('VOICE_SERVER_UPDATE', FIRST);

  assert.equal(connection._grantSwap, null);
  assert.deepEqual(log, ['connect:first']);
});

test('a failed swap rejoins the channel the bot was moved to', async () => {
  const { gateway, connection } = await connectedConnection({ failSecondRoom: true });
  const rejoins: string[] = [];
  connection._runAutoReconnect = async (channelId: string) => {
    rejoins.push(channelId);
  };

  gateway.emitter.emit('VOICE_SERVER_UPDATE', { ...FIRST, channel_id: '1000002', token: 'token-2' });
  await connection._grantSwap?.catch(() => null);
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(rejoins, ['1000002']);
  assert.equal(connection.channelId, '1000002');
});

test('disconnecting stops listening for grants', async () => {
  const { gateway, connection } = await connectedConnection();
  assert.equal(gateway.emitter.listenerCount('VOICE_SERVER_UPDATE'), 1);

  await connection.disconnect();

  assert.equal(gateway.emitter.listenerCount('VOICE_SERVER_UPDATE'), 0);
});

function createManager(library: Record<string, unknown>) {
  return new SessionManager({
    gateway: { joinVoice() {}, leaveVoice() {}, on() {}, off() {} },
    config: {
      sessionIdleMs: 10_000,
      defaultDedupeEnabled: false,
      defaultStayInVoiceEnabled: true,
      defaultVolumePercent: 100,
      minVolumePercent: 0,
      maxVolumePercent: 200,
      voteSkipRatio: 0.5,
      voteSkipMinVotes: 2,
      voiceMaxBitrate: 192000,
      maxQueueSize: 100,
      maxPlaylistTracks: 25,
      enableYtSearch: true,
      enableYtPlayback: true,
      enableSpotifyImport: true,
      enableDeezerImport: true,
      youtubePlaylistResolver: 'ytdlp',
    },
    logger: null,
    guildConfigs: null,
    voiceStateStore: null,
    library: library as never,
    botUserId: 'bot-1',
  });
}

test('the session and the 24/7 binding follow the bot into the new channel', async () => {
  const deleted: string[] = [];
  const patches: Array<Record<string, unknown>> = [];
  const manager = createManager({
    async deleteSessionSnapshot(_guildId: string, channelId: string) {
      deleted.push(channelId);
    },
    async patchGuildFeatureConfig(_guildId: string, patch: Record<string, unknown>) {
      patches.push(patch);
    },
  });
  const session = await manager.ensure('guild-1', null, { voiceChannelId: '1000001' });
  manager._clearIdleTimer(session);
  const connection = session.connection as VoiceConnection;
  connection.channelId = '1000001';
  connection.connectionId = 'conn-1';
  const listeners = manager.playerSessionListeners.get('guild-1:1000001');

  manager.handleVoiceStateChange({
    guildId: 'guild-1',
    userId: 'bot-1',
    channelId: '1000002',
    previousChannelId: '1000001',
    mute: false,
    connectionId: 'conn-1',
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(connection.channelId, '1000002');
  assert.equal(session.sessionId, 'guild-1:1000002');
  assert.equal(manager.get('guild-1', { voiceChannelId: '1000002' }), session);
  assert.equal(manager.playerSessionListeners.get('guild-1:1000002'), listeners);
  assert.equal(manager.playerSessionListeners.has('guild-1:1000001'), false);
  assert.deepEqual(deleted, ['1000001']);
  assert.deepEqual(patches.at(-1)?.persistentVoiceConnections, [{ voiceChannelId: '1000002', textChannelId: null }]);

  connection.followMove('1000002');
  assert.equal(session.sessionId, 'guild-1:1000002');
  await manager.destroy('guild-1', 'manual');
});

test('a voice state of another bot connection is not treated as a move', async () => {
  const manager = createManager({});
  const session = await manager.ensure('guild-1', null, { voiceChannelId: '1000001' });
  manager._clearIdleTimer(session);
  const connection = session.connection as VoiceConnection;
  connection.channelId = '1000001';
  connection.connectionId = 'conn-1';

  manager.handleVoiceStateChange({
    guildId: 'guild-1',
    userId: 'bot-1',
    channelId: '1000003',
    previousChannelId: null,
    mute: false,
    connectionId: 'conn-9',
  });

  assert.equal(connection.channelId, '1000001');
  assert.equal(session.sessionId, 'guild-1:1000001');
  await manager.destroy('guild-1', 'manual');
});

test('after a move the 24/7 watchdog rejoins the new channel, not the old one', async () => {
  const rejoins: string[] = [];
  const session = {
    sessionId: 'g1:1000002',
    guildId: 'g1',
    targetVoiceChannelId: '1000002',
    connection: {
      connected: false,
      channelId: '1000002',
      connectionId: 'conn-1',
      async forceRejoin(channelId: string) {
        rejoins.push(channelId);
      },
    },
    player: {},
    settings: { stayInVoiceEnabled: true },
  } as unknown as Session;
  const host = {
    sessions: new Map([['g1:1000002', session]]),
    pendingRestores: new Map(),
    logger: null,
    listByGuild: () => [session],
    has: () => true,
    destroy: async () => true,
    _hasSessionInstance: () => true,
    _restorePersistentBinding: async () => ({ restored: true }),
  } as WatchdogHost;

  const outcome = await handleBotVoiceRemoval(host, {
    guildId: 'g1',
    userId: 'bot-1',
    channelId: null,
    previousChannelId: '1000002',
    mute: false,
    connectionId: 'conn-1',
  });

  assert.equal(outcome, 'rejoining');
  assert.deepEqual(rejoins, ['1000002']);
});
