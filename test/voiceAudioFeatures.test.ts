import test from 'node:test';
import assert from 'node:assert/strict';

import { VoiceConnection } from '../src/voice/VoiceConnection.ts';
import { describeAudioFeatures } from '../src/voice/livekitRoom.ts';

function createGateway() {
  return {
    joinVoice() {},
    leaveVoice() {},
    on() {},
    off() {},
  };
}

test('audio features are named after the livekit enum', () => {
  assert.deepEqual(describeAudioFeatures([0, 1]), ['TF_STEREO', 'TF_NO_DTX']);
  assert.deepEqual(describeAudioFeatures([42]), ['42']);
  assert.deepEqual(describeAudioFeatures(undefined), []);
});

test('the published audio features are logged once per connection', () => {
  const infos: Array<{ message: string; meta?: Record<string, unknown> }> = [];
  const connection = new VoiceConnection(createGateway() as never, 'guild-1', {
    logger: { info: (message, meta) => infos.push({ message, ...(meta ? { meta } : {}) }) },
  });
  connection.channelId = 'voice-1';

  connection._logAudioFeatures({ info: { audioFeatures: [0], mimeType: 'audio/opus' } });
  connection._logAudioFeatures({ info: { audioFeatures: [] } });

  const published = infos.filter((entry) => entry.message === 'Published audio track');
  assert.equal(published.length, 1);
  assert.deepEqual(published[0]?.meta?.audioFeatures, ['TF_STEREO']);
  assert.equal(published[0]?.meta?.mimeType, 'audio/opus');
});
