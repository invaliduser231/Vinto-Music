import test from 'node:test';
import assert from 'node:assert/strict';

import { MusicPlayer } from '../src/player/MusicPlayer.ts';

function createPlayingPlayer() {
  const player = new MusicPlayer({ async sendAudio() {} } as never, { logger: null });
  player.queue.current = player.createTrackFromData({ title: 'Song', url: 'https://example.com/song.mp3', duration: 362 });
  player.playing = true;
  player._applyAudioEffectsLive = () => false;
  return player;
}

test('progress follows the nightcore tempo instead of wall time', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const player = createPlayingPlayer();
  player.filterPreset = 'nightcore';
  player._startPlaybackClock(0);

  t.mock.timers.tick(287_000);

  assert.equal(player.getProgressSeconds(), 361);
});

test('changing the tempo mid track keeps the position already played', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const player = createPlayingPlayer();
  player._startPlaybackClock(10);

  t.mock.timers.tick(60_000);
  player.setTempoRatio(2);
  assert.equal(player.getProgressSeconds(), 70);

  t.mock.timers.tick(10_000);
  assert.equal(player.getProgressSeconds(), 90);

  player.setFilterPreset('off');
  player.setTempoRatio(1);
  t.mock.timers.tick(5_000);
  assert.equal(player.getProgressSeconds(), 95);
});

test('a paused track does not advance when the tempo changes', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const player = createPlayingPlayer();
  player._startPlaybackClock(0);
  t.mock.timers.tick(30_000);
  player.paused = true;
  player.pauseStartedAtMs = Date.now();

  player.setTempoRatio(1.5);
  t.mock.timers.tick(20_000);

  assert.equal(player.getProgressSeconds(), 30);
});
