import test from 'node:test';
import assert from 'node:assert/strict';

import {
  commitWelcomeFrames,
  isResumableClose,
  parseBinaryFrame,
  parseReady,
  voiceSocketUrl,
} from '../src/voice/fluxerVoice/protocol.ts';

const READY = {
  ssrc: 42,
  ip: 'voice.example.com',
  port: 4433,
  connect_token: Buffer.alloc(32, 7).toString('base64'),
  quic_tls_authentication: { mode: 'web_pki' },
};

test('the signalling url keeps the path of the endpoint', () => {
  assert.equal(voiceSocketUrl('wss://voice.example.com'), 'wss://voice.example.com/voice?v=9&encoding=json');
  assert.equal(voiceSocketUrl('wss://chat.example.com/node-1/?x=1#y'), 'wss://chat.example.com/node-1/voice?v=9&encoding=json');
  assert.throws(() => voiceSocketUrl('https://voice.example.com'), /protocol/);
});

test('ready names the media host and how to check its certificate', () => {
  assert.deepEqual(parseReady(READY), {
    ssrc: 42,
    host: 'voice.example.com',
    port: 4433,
    serverName: 'voice.example.com',
    connectToken: Buffer.alloc(32, 7),
    certificateHashes: null,
  });
  const pinned = parseReady({
    ...READY,
    hostname: 'media.example.com',
    quic_tls_authentication: { mode: 'certificate_hash', leaf_certificate_sha256s: ['ab'] },
  });
  assert.equal(pinned.host, 'media.example.com');
  assert.deepEqual(pinned.certificateHashes, ['ab']);
});

test('ready is refused without a token or with an unknown certificate check', () => {
  assert.throws(() => parseReady({ ...READY, connect_token: 'AAAA' }), /invalid Ready/);
  assert.throws(() => parseReady({ ...READY, port: 0 }), /invalid Ready/);
  assert.throws(() => parseReady({ ...READY, quic_tls_authentication: { mode: 'none' } }), /certificate check/);
});

test('server binary frames carry a sequence before the opcode', () => {
  assert.deepEqual(parseBinaryFrame(Buffer.from([0, 7, 29, 0, 42, 1])), { seq: 7, op: 29, payload: Buffer.from([0, 42, 1]) });
  assert.equal(parseBinaryFrame(Buffer.from([0, 7])), null);
});

test('large commits are split into chunks', () => {
  assert.deepEqual(commitWelcomeFrames(Buffer.from([1, 2])), [Buffer.from([28, 1, 2])]);

  const payload = Buffer.alloc(262_144, 5);
  const frames = commitWelcomeFrames(payload);
  assert.equal(frames.length, 2);
  assert.deepEqual(frames[0]!.subarray(0, 6), Buffer.from([0x30, 0, 0, 4, 0, 0]));
  assert.equal(frames[0]!.length, 262_144);
  assert.equal(frames[1]![1], 1);
  assert.equal(frames.reduce((sum, frame) => sum + frame.length - 6, 0), payload.length);
});

test('only dropped or crashed sessions are resumed', () => {
  assert.equal(isResumableClose(1006, ''), true);
  assert.equal(isResumableClose(4015, ''), true);
  assert.equal(isResumableClose(4009, 'session_timeout'), true);
  assert.equal(isResumableClose(4015, 'voice_server_draining'), false);
  assert.equal(isResumableClose(4009, 'first_frame_timeout'), false);
  assert.equal(isResumableClose(4014, ''), false);
  assert.equal(isResumableClose(4006, ''), false);
});
