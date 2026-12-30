import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';

import type { FluxerVoiceNative, MediaEvent, MediaOptions } from '../src/voice/fluxerVoice/native.ts';
import { FluxerVoiceSession } from '../src/voice/fluxerVoice/session.ts';

type Frame = { op: number; d: Record<string, unknown> };

const SENDER = Buffer.from([9, 9]);

function createNative() {
  const calls: unknown[][] = [];
  let emit: (event: MediaEvent) => void = () => {};
  let commit: 'applied' | 'ignored' | 'failed' = 'applied';
  const record = (name: string, result: unknown = undefined) => (...args: unknown[]) => {
    calls.push([name, ...args]);
    return result;
  };
  const media = {
    queuedMs: 0,
    encrypts: false,
    pushAudio: record('pushAudio'),
    clearAudio: record('clearAudio'),
    setReceiveAudio: record('setReceiveAudio'),
    addRemoteAudio: record('addRemoteAudio'),
    removeRemoteAudio: record('removeRemoteAudio'),
    daveInit: record('daveInit'),
    daveSetExternalSender: record('daveSetExternalSender'),
    daveKeyPackage: record('daveKeyPackage', Buffer.from([1])),
    daveProcessProposals: record('daveProcessProposals', Buffer.from([2])),
    daveProcessCommit: (...args: unknown[]) => { calls.push(['daveProcessCommit', ...args]); return commit; },
    daveProcessWelcome: record('daveProcessWelcome', true),
    daveExecuteTransition: record('daveExecuteTransition', true),
    stats: () => ({}),
    close: record('close'),
  };
  const native = {
    daveMemberId: (userId: string, connectionId: string) => `${userId}:${connectionId}`,
    connectMedia: async (options: MediaOptions, onEvent: (event: MediaEvent) => void) => {
      calls.push(['connectMedia', options.host, options.port]);
      emit = onEvent;
      return media;
    },
  } as unknown as FluxerVoiceNative;
  return {
    native,
    calls,
    names: () => calls.map(([name]) => name),
    emit: (event: MediaEvent) => emit(event),
    setCommit: (next: typeof commit) => { commit = next; },
  };
}

async function startServer(t: TestContext, daveVersion = 2) {
  const http = createServer();
  const server = new WebSocketServer({ server: http });
  const frames: Frame[] = [];
  const binary: Buffer[] = [];
  const sockets: WebSocket[] = [];
  const waiting: Array<() => void> = [];
  server.on('connection', (socket) => {
    sockets.push(socket);
    socket.send(JSON.stringify({ op: 8, d: { heartbeat_interval: 13_750, v: 9 } }));
    socket.on('message', (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
      if (isBinary) binary.push(data as Buffer);
      else {
        const frame = JSON.parse(String(data)) as Frame;
        frames.push(frame);
        if (frame.op === 0) {
          socket.send(JSON.stringify({
            op: 2,
            d: {
              ssrc: 42, ip: '127.0.0.1', port: 7900, connect_token: Buffer.alloc(32).toString('base64'),
              quic_tls_authentication: { mode: 'certificate_hash', leaf_certificate_sha256s: ['aa'] },
            },
          }));
        }
        if (frame.op === 1) {
          socket.send(Buffer.concat([Buffer.from([0, 0, 25]), SENDER]));
          socket.send(JSON.stringify({ op: 4, d: { media_session_id: '777', dave_protocol_version: daveVersion } }));
        }
        if (frame.op === 7) socket.send(JSON.stringify({ op: 9, d: null }));
      }
      for (const wake of waiting.splice(0)) wake();
    });
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  t.after(() => {
    for (const socket of sockets) socket.terminate();
    server.close();
    http.close();
  });
  return {
    endpoint: `ws://127.0.0.1:${(http.address() as AddressInfo).port}`,
    frames,
    binary,
    sockets,
    sent: (op: number) => frames.filter((frame) => frame.op === op),
    json: (op: number, d: unknown, seq: number) => sockets.at(-1)!.send(JSON.stringify({ op, d, seq })),
    dave: (op: number, seq: number, payload: number[]) => sockets.at(-1)!.send(Buffer.from([0, seq, op, ...payload])),
    async until(condition: () => boolean) {
      const deadline = Date.now() + 3_000;
      while (!condition()) {
        if (Date.now() > deadline) assert.fail('the expected frame never arrived');
        await Promise.race([
          new Promise<void>((resolve) => { waiting.push(resolve); }),
          new Promise<void>((resolve) => { setTimeout(resolve, 10); }),
        ]);
      }
    },
  };
}

async function connect(t: TestContext, daveVersion = 2) {
  const server = await startServer(t, daveVersion);
  const fake = createNative();
  const session = new FluxerVoiceSession({
    grant: { guildId: '1', channelId: '2', userId: '3', connectionId: 'bot-1', token: 'secret', endpoint: server.endpoint },
    native: fake.native,
    bitrate: 192_000,
    receiveAudio: true,
    connectTimeoutMs: 3_000,
  });
  t.after(() => session.close());
  await session.connect();
  return { server, session, fake };
}

test('a session identifies, opens the media transport and offers a key package', async (t) => {
  const { server, session, fake } = await connect(t);
  await server.until(() => server.binary.length === 1);

  assert.deepEqual(server.sent(0)[0]!.d, {
    server_id: '1', channel_id: '2', session_id: 'bot-1', token: 'secret',
    user_id: '3', video: false, streams: [], max_dave_protocol_version: 2,
  });
  assert.equal(server.sent(1)[0]!.d.protocol, 'quic');
  assert.deepEqual(fake.names(), ['connectMedia', 'daveSetExternalSender', 'daveInit', 'daveKeyPackage']);
  assert.deepEqual(fake.calls[2], ['daveInit', 2, '777', '3:bot-1']);
  assert.deepEqual(server.binary[0], Buffer.from([26, 1]));
  assert.equal(session.established, true);
});

test('group changes are confirmed and the new key is used when the server says so', async (t) => {
  const { server, fake } = await connect(t);
  server.json(11, { user_ids: ['8'], session_ids: ['fan-1'] }, 1);
  server.dave(27, 2, [0, 5]);
  await server.until(() => server.binary.length === 2);
  assert.deepEqual(server.binary[1], Buffer.from([28, 2]));
  assert.deepEqual(fake.calls.at(-1), ['daveProcessProposals', Buffer.from([0, 5]), ['3:bot-1', '8:fan-1']]);

  server.dave(29, 3, [0, 7, 1]);
  await server.until(() => server.sent(23).length === 1);
  assert.deepEqual(server.sent(23)[0]!.d, { transition_id: 7 });
  assert.equal(fake.names().includes('daveExecuteTransition'), false);

  server.json(22, { transition_id: 7 }, 4);
  await server.until(() => fake.names().includes('daveExecuteTransition'));
});

test('a commit that does not apply is reported with a fresh key package', async (t) => {
  const { server, fake } = await connect(t);
  fake.setCommit('failed');
  server.dave(29, 1, [0, 9, 1]);
  await server.until(() => server.binary.length === 2);
  assert.deepEqual(server.sent(31)[0]!.d, { transition_id: 9 });
  assert.deepEqual(server.binary[1], Buffer.from([26, 1]));
});

test('a new group after an empty call starts over, a first group does not', async (t) => {
  const { server, fake } = await connect(t);
  server.json(24, { transition_id: 0, epoch: 1, protocol_version: 1 }, 1);
  server.dave(29, 2, [0, 0, 1]);
  await server.until(() => fake.names().includes('daveExecuteTransition'));
  assert.equal(fake.names().filter((name) => name === 'daveInit').length, 1);

  server.json(24, { transition_id: 0, epoch: 1, protocol_version: 1 }, 3);
  await server.until(() => server.binary.length === 2);
  assert.equal(fake.names().filter((name) => name === 'daveInit').length, 2);
});

test('a dropped socket resumes with the last sequence and keeps the media', async (t) => {
  const { server, session, fake } = await connect(t);
  server.json(11, { user_ids: ['8'], session_ids: ['fan-1'] }, 41);
  await server.until(() => session.roster.size === 1);
  server.sockets[0]!.terminate();
  await server.until(() => server.sent(7).length === 1);

  assert.deepEqual(server.sent(7)[0]!.d, { server_id: '1', channel_id: '2', session_id: 'bot-1', token: 'secret', seq_ack: 41 });
  assert.equal(session.established, true);
  assert.equal(fake.names().includes('close'), false);
});

test('a lost media transport ends the session', async (t) => {
  const { session, fake } = await connect(t);
  const closed = once(session, 'closed');
  fake.emit({ kind: 'closed', code: 0, reason: 'shutdown' });
  assert.deepEqual((await closed)[0], { code: 0, reason: 'shutdown' });
  assert.equal(session.established, false);
});

test('a refused join reports the close code', async (t) => {
  const server = await startServer(t);
  const fake = createNative();
  fake.native.connectMedia = async () => { throw new Error('could not reach the media server'); };
  const session = new FluxerVoiceSession({
    grant: { guildId: '1', channelId: '2', userId: '3', connectionId: 'bot-1', token: 'secret', endpoint: server.endpoint },
    native: fake.native, bitrate: 192_000, receiveAudio: false, connectTimeoutMs: 3_000,
  });
  await assert.rejects(session.connect(), /could not reach the media server/);
  assert.equal(session.closed, true);
});

test('encryption can not be switched off and the pinned sender can not change', async (t) => {
  const first = await connect(t);
  const downgraded = once(first.session, 'closed');
  first.server.json(21, { transition_id: 1, protocol_version: 0 }, 1);
  assert.match(String((await downgraded)[0].reason), /turn off end-to-end encryption/);

  const second = await connect(t);
  const swapped = once(second.session, 'closed');
  second.server.dave(25, 1, [1, 2, 3]);
  assert.match(String((await swapped)[0].reason), /changed the pinned DAVE sender/);
});

test('remote audio is matched to its speaker until they leave', async (t) => {
  const { server, session, fake } = await connect(t);
  const heard: unknown[] = [];
  session.on('audio', (audio) => heard.push(audio));
  server.json(11, { user_ids: ['8'], session_ids: ['fan-1'] }, 1);
  server.json(5, { user_id: '8', session_id: 'fan-1', speaking: 1, ssrc: 99 }, 2);
  await server.until(() => session.sources.size === 1);
  assert.deepEqual(fake.calls.at(-1), ['addRemoteAudio', 99, '8:fan-1']);

  const samples = new Int16Array([1]);
  fake.emit({ kind: 'audio', ssrc: 99, samples });
  fake.emit({ kind: 'audio', ssrc: 100, samples });
  assert.deepEqual(heard, [{ userId: '8', connectionId: 'fan-1', samples }]);

  server.json(13, { user_id: '8', session_id: 'fan-1' }, 3);
  await server.until(() => session.sources.size === 0);
  assert.deepEqual(fake.calls.at(-1), ['removeRemoteAudio', '8:fan-1']);
});
