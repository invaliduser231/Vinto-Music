import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { VoiceConnection, VoiceJoinRefusedError } from '../src/voice/VoiceConnection.ts';
import { VoiceStateStore } from '../src/bot/voiceStateStore.ts';
import { describeVoiceJoinRefusal } from '../src/bot/commands/helpers/context.ts';

function createGateway() {
  const events = new EventEmitter();
  const joins: string[] = [];
  return {
    joins,
    joinVoice(_guildId: string, channelId: string) {
      joins.push(channelId);
      return true;
    },
    leaveVoice() {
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
  };
}

function seededStore() {
  const store = new VoiceStateStore();
  const gateway = createGateway();
  store.register(gateway as never);
  gateway.emit('GUILD_CREATE', {
    id: 'guild-1',
    channels: [
      { id: 'pinned', type: 2, rtc_p2p: true },
      { id: 'open', type: 2 },
      { id: 'stage', type: 13, rtc_p2p: true },
    ],
    voice_states: [
      { user_id: 'alice', channel_id: 'pinned', p2p: true },
      { user_id: 'bob', channel_id: 'pinned', p2p: true },
      { user_id: 'carol', channel_id: 'open', p2p: true },
      { user_id: 'dave', channel_id: 'open', p2p: false },
    ],
  });
  return { store, gateway };
}

test('a channel counts as peer-to-peer only when every known member uses it', () => {
  const { store, gateway } = seededStore();

  assert.deepEqual(store.p2pChannelState('guild-1', 'pinned', ['bot-1']), { allP2p: true, rtcP2p: true });
  assert.deepEqual(store.p2pChannelState('guild-1', 'open'), { allP2p: false, rtcP2p: false });
  assert.deepEqual(store.p2pChannelState('guild-1', 'stage'), { allP2p: false, rtcP2p: false });
  assert.deepEqual(store.p2pChannelState('guild-1', 'empty'), { allP2p: false, rtcP2p: false });

  gateway.emit('VOICE_STATE_UPDATE', { guild_id: 'guild-1', user_id: 'dave', channel_id: null });
  assert.equal(store.p2pChannelState('guild-1', 'open').allP2p, true);

  gateway.emit('VOICE_STATE_UPDATE', { guild_id: 'guild-1', user_id: 'carol', channel_id: 'open', p2p: false });
  assert.equal(store.p2pChannelState('guild-1', 'open').allP2p, false);

  gateway.emit('CHANNEL_UPDATE', { id: 'pinned', guild_id: 'guild-1', type: 2, rtc_p2p: false });
  assert.equal(store.p2pChannelState('guild-1', 'pinned').rtcP2p, false);
});

test('rtc_p2p is tracked even when channels come from the guild cache', () => {
  const store = new VoiceStateStore();
  store.useChannelSource({ channel: () => null, guildHasStageChannel: () => null });
  const gateway = createGateway();
  store.register(gateway as never);
  gateway.emit('GUILD_CREATE', {
    id: 'guild-1',
    channels: [{ id: 'pinned', type: 2, rtc_p2p: true }],
    voice_states: [{ user_id: 'alice', channel_id: 'pinned', p2p: true }],
  });

  assert.deepEqual(store.p2pChannelState('guild-1', 'pinned'), { allP2p: true, rtcP2p: true });

  gateway.emit('CHANNEL_DELETE', { id: 'pinned', guild_id: 'guild-1', type: 2 });
  assert.equal(store.p2pChannelState('guild-1', 'pinned').rtcP2p, false);
});

test('a join into an all peer-to-peer channel fails before anything is sent', async () => {
  const { store } = seededStore();
  const gateway = createGateway();
  const connection = new VoiceConnection(gateway as never, 'guild-1', {
    logger: null,
    p2pChannelState: (channelId) => store.p2pChannelState('guild-1', channelId, ['bot-1']),
  });

  await assert.rejects(connection._connect('pinned'), (err: unknown) => {
    assert.ok(err instanceof VoiceJoinRefusedError);
    assert.equal(err.code, 'VOICE_P2P_CONSENT_REQUIRED');
    assert.equal(err.rtcP2p, true);
    assert.equal(err.retryable, false);
    return true;
  });
  assert.deepEqual(gateway.joins, []);
});

test('a peer-to-peer refusal from the gateway picks up the channel setting', async () => {
  const gateway = createGateway();
  const connection = new VoiceConnection(gateway as never, 'guild-1', {
    logger: null,
    p2pChannelState: () => ({ allP2p: false, rtcP2p: true }),
  });

  const pending = connection._connect('pinned');
  const deadline = Date.now() + 1_000;
  while (!gateway.joins.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 2));
  gateway.emit('GATEWAY_ERROR', { code: 'VOICE_P2P_CONSENT_REQUIRED' });

  await assert.rejects(pending, (err: unknown) => err instanceof VoiceJoinRefusedError && err.rtcP2p === true);
});

test('peer-to-peer refusals get their own explanation', () => {
  const t = ((key: string) => key) as never;
  const pinned = new VoiceJoinRefusedError('VOICE_P2P_CONSENT_REQUIRED');
  pinned.rtcP2p = true;
  assert.equal(describeVoiceJoinRefusal(t, pinned), 'errors.voiceP2pChannel');
  assert.equal(describeVoiceJoinRefusal(t, new VoiceJoinRefusedError('VOICE_P2P_CONSENT_REQUIRED')), 'errors.voiceP2pCall');
});
