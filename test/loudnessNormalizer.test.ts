import test from 'node:test';
import assert from 'node:assert/strict';

import { LoudnessNormalizer, LiveAudioProcessor } from '../src/player/LiveAudioProcessor.ts';

const SAMPLE_RATE = 48_000;

function feed(normalizer: LoudnessNormalizer, amplitude: number, seconds: number) {
  let last: [number, number] = [0, 0];
  const samples = Math.round(seconds * SAMPLE_RATE);
  for (let i = 0; i < samples; i += 1) {
    const value = amplitude * Math.sin((2 * Math.PI * 440 * i) / SAMPLE_RATE);
    last = normalizer.process(value, value);
  }
  return last;
}

function db(gain: number) {
  return 20 * Math.log10(gain);
}

test('a quiet track is lifted towards the target level', () => {
  const normalizer = new LoudnessNormalizer();
  normalizer.setEnabled(true);

  feed(normalizer, 1_500, 15);

  assert.ok(db(normalizer.gain) > 5, `gain ${db(normalizer.gain).toFixed(1)} dB`);
  assert.ok(db(normalizer.gain) <= 9.01);
});

test('a loud track is lowered quickly', () => {
  const normalizer = new LoudnessNormalizer();
  normalizer.setEnabled(true);

  feed(normalizer, 30_000, 3);

  assert.ok(db(normalizer.gain) < -6, `gain ${db(normalizer.gain).toFixed(1)} dB`);
});

test('the gain never leaves the allowed range', () => {
  const quiet = new LoudnessNormalizer();
  quiet.setEnabled(true);
  feed(quiet, 200, 30);
  assert.ok(db(quiet.targetGain) <= 9.001);

  const loud = new LoudnessNormalizer();
  loud.setEnabled(true);
  feed(loud, 32_000, 30);
  assert.ok(db(loud.targetGain) >= -12.001);
});

test('silence does not pull the gain up', () => {
  const normalizer = new LoudnessNormalizer();
  normalizer.setEnabled(true);

  feed(normalizer, 20, 10);

  assert.equal(normalizer.loudness, null);
  assert.equal(normalizer.gain, 1);
});

test('turned off the normalizer passes audio through and eases back to unity', () => {
  const off = new LoudnessNormalizer();
  assert.deepEqual(off.process(1234, -1234), [1234, -1234]);

  const normalizer = new LoudnessNormalizer();
  normalizer.setEnabled(true);
  feed(normalizer, 30_000, 3);
  normalizer.setEnabled(false);
  feed(normalizer, 30_000, 20);
  assert.equal(normalizer.gain, 1);
});

test('the processor runs the normalizer only when asked to', () => {
  const plain = new LiveAudioProcessor({ volumePercent: 100 });
  assert.equal(plain.normalizer.enabled, false);

  const normalized = new LiveAudioProcessor({ volumePercent: 100, normalize: true });
  assert.equal(normalized.normalizer.enabled, true);

  normalized.updateSettings({ volumePercent: 100, normalize: false });
  assert.equal(normalized.normalizer.enabled, false);
});
