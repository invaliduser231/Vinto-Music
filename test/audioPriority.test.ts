import test from 'node:test';
import assert from 'node:assert/strict';

import { AudioPriority } from '../src/voice/audioPriority.ts';
import type { FluxerVoiceNative } from '../src/voice/fluxerVoice/native.ts';

function createPriority(raised: number) {
  const logs: string[] = [];
  let calls = 0;
  const native = {
    raiseAudioThreads: (prefixes: string[]) => {
      calls += 1;
      assert.ok(prefixes.includes('AudioEncoderQue'));
      return { matching: 4, raised };
    },
    audioClock: () => ({ lateMaxMs: 0.3, late: 0 }),
  } as unknown as FluxerVoiceNative;
  const priority = new AudioPriority(() => native);
  priority.enabled = true;
  const logger = { info: (message: string) => logs.push(`info ${message}`), warn: (message: string) => logs.push(`warn ${message}`) };
  return { priority, logger: logger as never, logs, calls: () => calls };
}

test('audio threads are raised soon after playback starts, once for many starts', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { priority, logger, logs, calls } = createPriority(4);
  priority.raiseSoon(logger);
  priority.raiseSoon(logger);
  t.mock.timers.tick(3_000);

  assert.equal(calls(), 2);
  assert.deepEqual(logs, ['info Audio threads run with real-time priority']);
  assert.deepEqual(priority.timing(), { lateMaxMs: 0.3, late: 0, realtimeThreads: 4, audioThreads: 4 });
});

test('a missing permission is reported once and does not stop playback', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { priority, logger, logs } = createPriority(0);
  priority.raiseSoon(logger);
  t.mock.timers.tick(3_000);
  priority.raiseSoon(logger);
  t.mock.timers.tick(3_000);

  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /^warn .*SYS_NICE/);
});

test('without the module or when turned off nothing happens', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const missing = new AudioPriority(() => null);
  missing.enabled = true;
  missing.raiseSoon(null);
  t.mock.timers.tick(3_000);
  assert.equal(missing.timing(), null);

  const { priority, logger, calls } = createPriority(4);
  priority.enabled = false;
  priority.raiseSoon(logger);
  t.mock.timers.tick(3_000);
  assert.equal(calls(), 0);
  assert.equal(priority.timing(), null);
});
