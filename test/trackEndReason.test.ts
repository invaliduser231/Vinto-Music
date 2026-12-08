import test from 'node:test';
import assert from 'node:assert/strict';

import { MusicPlayer } from '../src/player/MusicPlayer.ts';
import { interruptedTrackEndPayload, SessionManager } from '../src/bot/sessionManager.ts';
import {
  isEarlyTrackEnd,
  parseTrackDurationSeconds,
  resolveTrackEndReason,
  trackEndReasonForDestroy,
} from '../src/player/trackEndReason.ts';
import type { Session } from '../src/types/domain.ts';

function createVoice(connected: boolean | undefined = undefined) {
  return {
    ...(connected === undefined ? {} : { connected }),
    async sendAudio() {},
    stopAudio() {},
  };
}

function createPlayingPlayer(voice = createVoice(), progressSeconds = 180) {
  const player = new MusicPlayer(voice as never, {});
  const track = player._buildTrack({
    title: 'Track',
    url: 'https://example.com/audio',
    duration: '03:00',
    source: 'url',
    requestedBy: 'user-1',
  });
  player.queue.current = track;
  player.playing = true;
  player.trackStartedAtMs = null;
  (player as unknown as { getProgressSeconds: () => number }).getProgressSeconds = () => progressSeconds;
  const ends: Array<Record<string, unknown>> = [];
  player.on('trackEnd', (payload: Record<string, unknown>) => ends.push(payload));
  return { player, track, ends };
}

const baseContext = {
  skipRequested: false,
  requestedReason: null,
  voiceConnected: true,
  isLive: false,
  elapsedSeconds: 180,
  durationSeconds: 180,
};

test('end reasons follow skips, voice loss, early closes and natural ends', () => {
  assert.equal(resolveTrackEndReason(baseContext), 'finished');
  assert.equal(resolveTrackEndReason({ ...baseContext, skipRequested: true }), 'skipped');
  assert.equal(resolveTrackEndReason({ ...baseContext, skipRequested: true, requestedReason: 'replaced' }), 'replaced');
  assert.equal(resolveTrackEndReason({ ...baseContext, voiceConnected: false }), 'disconnected');
  assert.equal(resolveTrackEndReason({ ...baseContext, elapsedSeconds: 60 }), 'error');
  assert.equal(resolveTrackEndReason({ ...baseContext, elapsedSeconds: 175 }), 'finished');
  assert.equal(resolveTrackEndReason({ ...baseContext, isLive: true, durationSeconds: null }), 'error');
  assert.equal(resolveTrackEndReason({ ...baseContext, durationSeconds: null, elapsedSeconds: 5 }), 'finished');
});

test('destroy reasons split into stopped and disconnected', () => {
  assert.equal(trackEndReasonForDestroy('manual_command'), 'stopped');
  assert.equal(trackEndReasonForDestroy('dashboard'), 'stopped');
  assert.equal(trackEndReasonForDestroy('idle_timeout'), 'stopped');
  assert.equal(trackEndReasonForDestroy('voice_reconnect_failed'), 'disconnected');
  assert.equal(trackEndReasonForDestroy('shutdown'), 'disconnected');
  assert.equal(trackEndReasonForDestroy(undefined), 'disconnected');
});

test('only errors and disconnects before 90 percent of a known length count as early', () => {
  assert.equal(isEarlyTrackEnd('error', 60, 180), true);
  assert.equal(isEarlyTrackEnd('disconnected', 0, 180), true);
  assert.equal(isEarlyTrackEnd('disconnected', 170, 180), false);
  assert.equal(isEarlyTrackEnd('skipped', 10, 180), false);
  assert.equal(isEarlyTrackEnd('error', 10, null), false);
  assert.equal(parseTrackDurationSeconds('1:02:03'), 3723);
  assert.equal(parseTrackDurationSeconds('Live'), null);
});

test('a natural end reports finished with the known length', async () => {
  const { player, track, ends } = createPlayingPlayer();
  await player._handleTrackClose(track, 0, null);
  assert.equal(ends[0]?.endReason, 'finished');
  assert.equal(ends[0]?.durationSeconds, 180);
});

test('a replacing skip carries its reason into trackEnd', async () => {
  const { player, track, ends } = createPlayingPlayer();
  assert.equal(player.skip('replaced'), true);
  await player._handleTrackClose(track, 'skip', null);
  assert.equal(ends[0]?.endReason, 'replaced');
  assert.equal(ends[0]?.skipped, true);
});

test('a close while voice is gone reports disconnected and an early close reports error', async () => {
  const lost = createPlayingPlayer(createVoice(false), 40);
  await lost.player._handleTrackClose(lost.track, 0, null);
  assert.equal(lost.ends[0]?.endReason, 'disconnected');

  const early = createPlayingPlayer(createVoice(true), 40);
  await early.player._handleTrackClose(early.track, 0, null);
  assert.equal(early.ends[0]?.endReason, 'error');
});

test('destroying a playing session emits trackEnd before destroyed', async () => {
  const manager = new SessionManager({
    gateway: { joinVoice() {}, leaveVoice() {}, on() {}, off() {} },
    config: {
      sessionIdleMs: 10_000,
      defaultDedupeEnabled: false,
      defaultStayInVoiceEnabled: false,
      defaultVolumePercent: 100,
      minVolumePercent: 0,
      maxVolumePercent: 200,
      voteSkipRatio: 0.5,
      voteSkipMinVotes: 2,
      voiceMaxBitrate: 192000,
      maxQueueSize: 100,
      maxPlaylistTracks: 25,
    },
    logger: null,
    guildConfigs: null,
    voiceStateStore: null,
    botUserId: 'bot-1',
  } as never);
  const session = await manager.ensure('guild-1', null, { voiceChannelId: 'voice-a' });
  manager._clearIdleTimer(session);
  const player = session.player as unknown as MusicPlayer;
  player.playing = true;
  player.trackStartedAtMs = Date.now();
  player.queue.current = player._buildTrack({ title: 'Song', url: 'https://example.com/a', duration: '03:00', source: 'url' });

  const events: string[] = [];
  manager.on('trackEnd', (payload: { endReason?: string }) => events.push(`trackEnd:${payload.endReason}`));
  manager.on('destroyed', (payload: { reason?: string }) => events.push(`destroyed:${payload.reason}`));

  await manager.destroy('guild-1', 'manual_command', { voiceChannelId: 'voice-a' });
  assert.deepEqual(events, ['trackEnd:stopped', 'destroyed:manual_command']);
});

test('a destroyed session reports the interrupted track with a session end reason', () => {
  const session = {
    guildId: 'guild-1',
    player: {
      playing: true,
      trackStartedAtMs: 1,
      currentTrack: { title: 'Song', duration: '04:00' },
      getProgressSeconds: () => 90,
    },
  } as unknown as Session;

  const payload = interruptedTrackEndPayload(session, 'removed_from_voice');
  assert.equal(payload?.endReason, 'disconnected');
  assert.equal(payload?.sessionEnded, true);
  assert.equal(payload?.elapsedSeconds, 90);
  assert.equal(payload?.durationSeconds, 240);

  const idle = { ...session, player: { ...session.player, playing: false } } as unknown as Session;
  assert.equal(interruptedTrackEndPayload(idle, 'manual_command'), null);
});
