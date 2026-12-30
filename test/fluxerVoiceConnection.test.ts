import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Room } from '@livekit/rtc-node';

import { connectPreparedSession, describeVoiceJoinRefusal } from '../src/bot/commands/helpers/context.ts';
import { loadConfig } from '../src/config.ts';
import { ValidationError } from '../src/core/errors.ts';
import { Gateway } from '../src/gateway.ts';
import { VoiceConnection } from '../src/voice/VoiceConnection.ts';
import { FluxerVoiceAudioSource, FluxerVoiceRoom } from '../src/voice/fluxerVoice/room.ts';
import type { FluxerVoiceNative } from '../src/voice/fluxerVoice/native.ts';
import type { VoiceGrant } from '../src/voice/fluxerVoice/protocol.ts';
import { isFinalVoiceJoinRefusal, parseVoiceJoinRefusal } from '../src/voice/voiceJoin.ts';

const GRANT = { guild_id: '1', channel_id: '2', connection_id: 'bot-1', endpoint: 'voice.example.com', token: 'token-1', fluxer_voice: true };

function createConnection() {
  const pushed: number[] = [];
  const speaking: boolean[] = [];
  const grants: VoiceGrant[] = [];
  const gateway = Object.assign(new EventEmitter(), { joinVoice: () => true, leaveVoice: () => true });
  const connection = new VoiceConnection(gateway as never, '1', { logger: null, botUserId: '3', autoReconnectEnabled: false });
  connection._createRoom = () => {
    const room = new FluxerVoiceRoom({ native: {} as FluxerVoiceNative, bitrate: 1, receiveAudio: false, connectTimeoutMs: 1 });
    room.join = async (grant) => {
      grants.push(grant);
      const session = {
        established: true,
        ssrc: 42,
        media: {
          queuedMs: 0,
          pushAudio: (samples: Int16Array) => pushed.push(samples.length),
          clearAudio() {},
          stats: () => ({ bytesSent: 10, packetsSent: 2, packetsLost: 0, rttMs: 5 }),
        },
        setSpeaking: (value: boolean) => speaking.push(value),
        close() { session.established = false; },
      };
      room.session = session as never;
    };
    return room;
  };
  connection._waitForVoiceServer = async () => GRANT as never;
  return { connection, gateway, grants, pushed, speaking };
}

test('a fluxer voice grant is joined with the ids of the connection', async () => {
  const { connection, grants } = createConnection();
  await connection.connect('2');

  assert.equal(connection.engine, 'fluxer_voice');
  assert.equal(connection.connected, true);
  assert.deepEqual(grants, [{
    guildId: '1', channelId: '2', userId: '3', connectionId: 'bot-1', token: 'token-1', endpoint: 'wss://voice.example.com',
  }]);
  assert.ok(connection.audioSource instanceof FluxerVoiceAudioSource);
  assert.equal((await connection.getDiagnostics()).transport?.roundTripTimeMs, 5);

  await connection.disconnect();
  assert.equal(connection.connected, false);
});

test('playback goes to the fluxer voice session', async () => {
  const { connection, pushed, speaking } = createConnection();
  await connection.connect('2');
  await connection.sendAudio((async function* pcm() { yield Buffer.alloc(7_680 * 2); })());
  await connection.waitForPlaybackDrain(500);

  assert.deepEqual(pushed, [3_840, 3_840]);
  assert.equal(speaking[0], true);
  await connection.disconnect();
});

test('a grant for the other voice system rejoins instead of swapping rooms', async () => {
  const { connection, gateway, grants } = createConnection();
  await connection.connect('2');
  gateway.emit('VOICE_SERVER_UPDATE', { ...GRANT, token: 'token-2', fluxer_voice: undefined });
  await connection._grantSwap;

  assert.equal(grants.length, 1);
  assert.equal(connection.room instanceof Room, false);
  await connection.disconnect();
});

test('joins only announce fluxer voice when it is enabled', () => {
  for (const enabled of [false, true]) {
    const gateway = new Gateway({ url: 'wss://gateway.example/', token: 'token', logger: null, fluxerVoice: enabled });
    const sent: Array<Record<string, unknown>> = [];
    gateway._send = ((_op: number, data: Record<string, unknown>) => { sent.push(data); return true; }) as never;
    gateway.joinVoice('1', '2');
    assert.equal(sent[0]?.fluxer_voice, enabled ? true : undefined);
  }
  const limited = new Gateway({ url: 'wss://gateway.example/', token: 'token', logger: null, fluxerVoice: true, fluxerVoiceGuildIds: ['1'] });
  const sent: Array<Record<string, unknown>> = [];
  limited._send = ((_op: number, data: Record<string, unknown>) => { sent.push(data); return true; }) as never;
  limited.joinVoice('1', '2');
  limited.joinVoice('9', '2');
  assert.deepEqual(sent.map((data) => data.fluxer_voice), [true, undefined]);

  limited._queueVoiceStateUpdate = (_key, data) => { sent.push(data); return true; };
  limited.joinVoice('1', '2', { connectionId: 'bot-1', selfMute: true });
  assert.equal(sent.at(-1)?.connection_id, 'bot-1');
  assert.equal(sent.at(-1)?.fluxer_voice, undefined);

  const env = { BOT_TOKEN: 'test-token', MONGODB_URI: 'mongodb://127.0.0.1:27017/test' };
  assert.deepEqual(loadConfig({ ...env, FLUXER_VOICE_GUILD_IDS: ' 12, x,34 ' }).fluxerVoiceGuildIds, ['12', '34']);
  assert.equal(loadConfig(env).fluxerVoiceEnabled, false);
  assert.equal(loadConfig({ ...env, FLUXER_VOICE_ENABLED: 'true' }).fluxerVoiceEnabled, true);
});

test('refusals of the new voice system have their own messages', () => {
  const t = ((key: string) => key) as never;
  const unsupported = parseVoiceJoinRefusal({ code: 'VOICE_E2EE_REQUIRED', fluxer_voice: true });
  const unavailable = parseVoiceJoinRefusal({ code: 'VOICE_ENGINE_UNAVAILABLE' });

  assert.equal(describeVoiceJoinRefusal(t, unsupported), 'errors.voiceEngineUnsupported');
  assert.equal(describeVoiceJoinRefusal(t, parseVoiceJoinRefusal({ code: 'VOICE_E2EE_REQUIRED' })), 'errors.voiceJoinRefused');
  assert.equal(describeVoiceJoinRefusal(t, unavailable), 'errors.voiceEngineUnavailable');
  assert.equal(isFinalVoiceJoinRefusal(unavailable), false);
});

test('a server-muted bot says so on fluxer voice, where publishing is never refused', async () => {
  const { connection } = createConnection();
  let mute = true;
  const ctx = {
    guildId: '1', channelId: '5', botUserId: '3', t: (key: string) => key,
    rest: { getGuildMember: async () => ({ mute }) },
    sessions: { destroy: async () => assert.fail('the session must stay so the bot can be unmuted') },
    reply: { warning: async () => null },
  } as never;
  const session = { sessionId: 's', connection, player: { playing: false } };
  const prepared = (hadSession: boolean) => ({ hadSession, hasUsablePlayer: true, resolvedVoice: '2', session }) as never;
  const muted = (err: unknown) => err instanceof ValidationError && err.message === 'errors.botMuted';

  await assert.rejects(connectPreparedSession(ctx, prepared(false)), muted);
  assert.equal(connection.connected, true);
  await assert.rejects(connectPreparedSession(ctx, prepared(true)), muted);
  mute = false;
  assert.equal(await connectPreparedSession(ctx, prepared(true)), session);
  await connection.disconnect();
});
