import test from 'node:test';
import assert from 'node:assert/strict';
import { EncryptionType } from '@livekit/rtc-node';

import { Gateway } from '../src/gateway.ts';
import { VoiceConnection } from '../src/voice/VoiceConnection.ts';
import { loadConfig } from '../src/config.ts';

function identifyProperties(options: { e2eeCapable?: boolean }) {
  const gateway = new Gateway({ url: 'wss://gateway.example/', token: 'token', logger: null, ...options });
  const sent: Array<{ op: number; d: { properties?: Record<string, unknown> } }> = [];
  (gateway as unknown as { _send: (op: number, d: unknown) => boolean })._send = (op, d) => {
    sent.push({ op, d: d as { properties?: Record<string, unknown> } });
    return true;
  };
  gateway._identify();
  return sent[0]?.d.properties ?? {};
}

const gatewayStub = { joinVoice() {}, leaveVoice() {}, on() {}, off() {} };

test('identify only claims e2ee support when the flag is on', () => {
  assert.equal(identifyProperties({}).e2ee_capable, undefined);
  assert.equal(identifyProperties({ e2eeCapable: true }).e2ee_capable, true);
});

test('the room key from the grant becomes the shared encryption key', () => {
  const connection = new VoiceConnection(gatewayStub as never, 'guild-1', { logger: null, e2eeEnabled: true });
  const options = connection._roomOptions({ e2ee_key: 'room-key' });

  assert.equal(options.encryption?.encryptionType, EncryptionType.GCM);
  assert.deepEqual(Buffer.from(options.encryption?.keyProviderOptions.sharedKey ?? []).toString(), 'room-key');
  assert.equal(connection._roomOptions({}).encryption, undefined);
});

test('without the flag a room key is ignored', () => {
  const connection = new VoiceConnection(gatewayStub as never, 'guild-1', { logger: null });
  assert.equal(connection._roomOptions({ e2ee_key: 'room-key' }).encryption, undefined);
});

test('the e2ee flag defaults to off', () => {
  const env = { BOT_TOKEN: 'test-token', MONGODB_URI: 'mongodb://127.0.0.1:27017/test' };
  assert.equal(loadConfig(env).voiceE2eeEnabled, false);
  assert.equal(loadConfig({ ...env, VOICE_E2EE_ENABLED: 'true' }).voiceE2eeEnabled, true);
});
