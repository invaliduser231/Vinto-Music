import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';

import { loadConfig } from '../src/config.ts';
import { StereoSignalProxy, markTrackAsStereo } from '../src/voice/stereoSignal.ts';

const ADD_TRACK = Buffer.from([0x22, 0x03, 0x12, 0x01, 0x61]);
const ADD_TRACK_STEREO = Buffer.from([0x22, 0x07, 0x12, 0x01, 0x61, 0x8a, 0x01, 0x01, 0x00]);

async function startUpstream(t: TestContext) {
  const received: Array<Buffer | string> = [];
  const requests: Array<{ url: string; authorization: string | undefined }> = [];
  const http = createServer((request, response) => {
    requests.push({ url: String(request.url), authorization: request.headers.authorization });
    response.writeHead(401).end('bad token');
  });
  const sockets = new WebSocketServer({ noServer: true });
  http.on('upgrade', (request, socket, head) => {
    requests.push({ url: String(request.url), authorization: request.headers.authorization });
    if (request.url?.includes('refuse')) {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    sockets.handleUpgrade(request, socket, head, (client) => {
      client.on('message', (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
        received.push(isBinary ? data as Buffer : String(data));
        client.send(Buffer.from([7]));
      });
    });
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const proxy = new StereoSignalProxy();
  t.after(async () => {
    await proxy.close();
    http.closeAllConnections();
    http.close();
  });
  return { received, requests, proxy, url: `ws://127.0.0.1:${(http.address() as AddressInfo).port}/base` };
}

test('only the add track message gains the stereo feature', () => {
  assert.deepEqual(markTrackAsStereo(ADD_TRACK), ADD_TRACK_STEREO);
  const offer = Buffer.from([0x0a, 0x01, 0x00]);
  assert.equal(markTrackAsStereo(offer), offer);
  const truncated = Buffer.from([0x22, 0x7f, 0x00]);
  assert.equal(markTrackAsStereo(truncated), truncated);

  const long = Buffer.concat([Buffer.from([0x22, 0x80, 0x01]), Buffer.alloc(128, 1)]);
  assert.deepEqual([...markTrackAsStereo(long).subarray(0, 3)], [0x22, 0x84, 0x01]);
});

test('signalling passes through with path, token and answers intact', async (t) => {
  const { received, requests, proxy, url } = await startUpstream(t);
  const client = new WebSocket(`${await proxy.urlFor(url)}/rtc/v1?a=1`, { headers: { authorization: 'Bearer x' } });
  const answered = once(client, 'message');
  client.on('open', () => client.send(ADD_TRACK));

  assert.deepEqual((await answered)[0], Buffer.from([7]));
  assert.deepEqual(received, [ADD_TRACK_STEREO]);
  assert.deepEqual(requests, [{ url: '/base/rtc/v1?a=1', authorization: 'Bearer x' }]);
  client.terminate();
});

test('refusals keep their status and reason', async (t) => {
  const { proxy, url } = await startUpstream(t);
  const base = await proxy.urlFor(url);
  const response = await fetch(`${base.replace('ws', 'http')}/rtc/validate`);
  assert.equal(response.status, 401);
  assert.equal(await response.text(), 'bad token');

  const refused = new WebSocket(`${base}/refuse`);
  assert.match(String((await once(refused, 'error'))[0]), /403/);
  const unknown = await fetch(`${base.replace('ws', 'http').replace(/\/[^/]+$/, '/bm9wZQ')}/rtc`);
  assert.equal(unknown.status, 404);
});

test('stereo is on by default and can be turned off', () => {
  const env = { BOT_TOKEN: 'test-token', MONGODB_URI: 'mongodb://127.0.0.1:27017/test' };
  assert.equal(loadConfig(env).voiceStereoEnabled, true);
  assert.equal(loadConfig({ ...env, VOICE_STEREO_ENABLED: 'false' }).voiceStereoEnabled, false);
});
