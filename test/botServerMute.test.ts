import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { connectPreparedSession } from '../src/bot/commands/helpers/context.ts';
import { ValidationError } from '../src/core/errors.ts';
import { VoiceConnection } from '../src/voice/VoiceConnection.ts';

const NOT_ALLOWED = 'room error engine: internal error: track music rejected by the server: NOT_ALLOWED: ';
const GRANT = { guild_id: 'guild-1', channel_id: 'voice-1', connection_id: 'conn-1', endpoint: 'one.fluxer.media', token: 'token-1' };

function createConnection() {
  const state = { muted: true, needsNewToken: false, joins: 0, disconnects: 0, leaves: 0 };
  const gateway = Object.assign(new EventEmitter(), {
    joinVoice: () => true,
    leaveVoice: () => { state.leaves += 1; return true; },
  });
  const connection = new VoiceConnection(gateway as never, 'guild-1', { logger: null, autoReconnectEnabled: false });
  connection._createRoom = () => Object.assign(new EventEmitter(), {
    isConnected: false,
    async connect() { this.isConnected = true; },
    async disconnect() { state.disconnects += 1; this.isConnected = false; },
  }) as never;
  connection._waitForVoiceServer = async () => {
    state.joins += 1;
    if (!state.muted) state.needsNewToken = false;
    return GRANT as never;
  };
  connection._ensureAudioTrack = async () => {
    if (state.muted || state.needsNewToken) throw new Error(NOT_ALLOWED);
    connection.publishDenied = false;
  };
  return { connection, state };
}

function createContext(member: { mute: boolean }) {
  const destroyed: string[] = [];
  const ctx = {
    guildId: 'guild-1',
    channelId: 'text-1',
    botUserId: 'bot-1',
    t: (key: string) => key,
    rest: { getGuildMember: async () => member },
    sessions: { destroy: async (_guildId: string, reason: string) => { destroyed.push(reason); } },
    reply: { warning: async () => null },
  };
  return { ctx: ctx as never, destroyed };
}

function prepare(connection: VoiceConnection, hadSession = false) {
  const session = { sessionId: 'session-1', connection, idleTimeoutIgnoreListeners: false };
  return { session, prepared: { hadSession, hasUsablePlayer: true, resolvedVoice: 'voice-1', session } as never };
}

function refusedWith(key: string) {
  return (err: unknown) => err instanceof ValidationError && err.message === key;
}

test('a server-muted bot explains the mute and stays in voice so it can be unmuted', async () => {
  const { connection, state } = createConnection();
  const { ctx, destroyed } = createContext({ mute: true });
  const { session, prepared } = prepare(connection);

  await assert.rejects(connectPreparedSession(ctx, prepared), refusedWith('errors.botMuted'));

  assert.equal(connection.connected, true);
  assert.equal(state.leaves, 0);
  assert.equal(state.disconnects, 0);
  assert.deepEqual(destroyed, []);
  assert.equal(session.idleTimeoutIgnoreListeners, true);
});

test('the next command works once the bot was unmuted, and is refused again while it is not', async () => {
  const { connection, state } = createConnection();
  const { ctx } = createContext({ mute: true });
  await assert.rejects(connectPreparedSession(ctx, prepare(connection).prepared), refusedWith('errors.botMuted'));

  const { session, prepared } = prepare(connection, true);
  await assert.rejects(connectPreparedSession(ctx, prepared), refusedWith('errors.botMuted'));

  state.muted = false;
  assert.equal(await connectPreparedSession(ctx, prepared), session);
  assert.equal(connection.publishDenied, false);
});

test('an unmuted bot rejoins when its old voice token still forbids speaking', async () => {
  const { connection, state } = createConnection();
  await assert.rejects(
    connectPreparedSession(createContext({ mute: true }).ctx, prepare(connection).prepared),
    refusedWith('errors.botMuted'),
  );

  state.muted = false;
  state.needsNewToken = true;
  const { session, prepared } = prepare(connection, true);
  assert.equal(await connectPreparedSession(createContext({ mute: false }).ctx, prepared), session);
  assert.equal(state.joins, 2);
  assert.equal(state.leaves, 1);
  assert.equal(connection.connected, true);
  assert.equal(connection.publishDenied, false);
});

test('a denied publish without a mute reports the missing permission and leaves', async () => {
  const { connection } = createConnection();
  const { ctx, destroyed } = createContext({ mute: false });

  await assert.rejects(connectPreparedSession(ctx, prepare(connection).prepared), refusedWith('errors.noVoicePermission'));
  assert.deepEqual(destroyed, ['connect_failed']);
});

test('reconnects and restores still fail when publishing is denied', async () => {
  const { connection, state } = createConnection();

  await assert.rejects(connection.connect('voice-1'), /NOT_ALLOWED/);
  assert.equal(connection.connected, false);
  assert.equal(state.leaves, 1);
});

test('other publish failures are not mistaken for a mute', async () => {
  const { connection } = createConnection();
  connection._ensureAudioTrack = async () => { throw new Error('track publication timed out'); };

  await assert.rejects(connection.connect('voice-1', { stayWhenPublishDenied: true }), /track publication timed out/);
  assert.equal(connection.publishDenied, false);
});
