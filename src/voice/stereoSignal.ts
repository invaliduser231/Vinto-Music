import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import WebSocket, { WebSocketServer } from 'ws';

const ADD_TRACK_TAG = (4 << 3) | 2;
const AUDIO_FEATURES_TAG = (17 << 3) | 2;
const TF_STEREO = 0;
const UPSTREAM_TIMEOUT_MS = 10_000;

function encodeVarint(value: number): Buffer {
  const bytes: number[] = [];
  let rest = value;
  while (rest > 0x7f) {
    bytes.push((rest & 0x7f) | 0x80);
    rest >>>= 7;
  }
  bytes.push(rest);
  return Buffer.from(bytes);
}

function decodeVarint(data: Buffer, offset: number): { value: number; end: number } | null {
  let value = 0;
  for (let index = 0; index < 5; index += 1) {
    const byte = data[offset + index];
    if (byte === undefined) return null;
    value += (byte & 0x7f) * 2 ** (7 * index);
    if (byte < 0x80) return { value, end: offset + index + 1 };
  }
  return null;
}

export function markTrackAsStereo(message: Buffer): Buffer {
  if (message[0] !== ADD_TRACK_TAG) return message;
  const length = decodeVarint(message, 1);
  if (!length || length.end + length.value > message.length) return message;
  const end = length.end + length.value;
  const track = Buffer.concat([
    message.subarray(length.end, end),
    encodeVarint(AUDIO_FEATURES_TAG),
    Buffer.from([1, TF_STEREO]),
  ]);
  return Buffer.concat([Buffer.from([ADD_TRACK_TAG]), encodeVarint(track.length), track, message.subarray(end)]);
}

// LiveKit only negotiates stereo for tracks that carry TF_STEREO, and the Node SDK can not set it
// (livekit/rust-sdks#1018). The signalling connection runs through this loopback server, which adds it.
export class StereoSignalProxy {
  targets: Map<string, string>;
  _listening: Promise<{ server: Server; origin: string }> | null;

  constructor() {
    this.targets = new Map();
    this._listening = null;
  }

  async urlFor(target: string): Promise<string> {
    const normalized = target.replace(/\/+$/, '');
    this._listening ??= this._listen();
    const { origin } = await this._listening.catch((err: unknown) => {
      this._listening = null;
      throw err;
    });
    const key = Buffer.from(normalized).toString('base64url');
    this.targets.set(key, normalized);
    return `${origin}/${key}`;
  }

  async close(): Promise<void> {
    const listening = await this._listening?.catch(() => null);
    this._listening = null;
    this.targets.clear();
    listening?.server.closeAllConnections();
    listening?.server.close();
  }

  async _listen(): Promise<{ server: Server; origin: string }> {
    const sockets = new WebSocketServer({ noServer: true });
    const server = createServer((request, response) => {
      this._forwardRequest(request).then(
        ({ status, body }) => response.writeHead(status).end(body),
        (err: unknown) => response.writeHead(502).end(failureReason(err)),
      );
    });
    server.on('upgrade', (request, socket, head) => this._forwardUpgrade(sockets, request, socket, head));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    server.unref();
    return { server, origin: `ws://127.0.0.1:${(server.address() as AddressInfo).port}` };
  }

  _resolve(request: IncomingMessage): string | null {
    const [, key = '', rest = ''] = /^\/([^/?]+)(.*)$/.exec(request.url ?? '') ?? [];
    const target = this.targets.get(key);
    return target ? `${target}${rest}` : null;
  }

  async _forwardRequest(request: IncomingMessage): Promise<{ status: number; body: Buffer }> {
    const url = this._resolve(request);
    if (!url) return { status: 404, body: Buffer.alloc(0) };
    const response = await fetch(url.replace(/^ws/, 'http'), {
      headers: forwardedHeaders(request),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    return { status: response.status, body: Buffer.from(await response.arrayBuffer()) };
  }

  _forwardUpgrade(sockets: WebSocketServer, request: IncomingMessage, socket: Duplex, head: Buffer): void {
    const url = this._resolve(request);
    if (!url) {
      socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
      return;
    }
    const upstream = new WebSocket(url, {
      headers: forwardedHeaders(request),
      handshakeTimeout: UPSTREAM_TIMEOUT_MS,
      perMessageDeflate: false,
    });
    const refuse = (status: string, reason: string) => {
      if (socket.writable) socket.end(`HTTP/1.1 ${status}\r\nContent-Length: ${Buffer.byteLength(reason)}\r\n\r\n${reason}`);
    };
    const abandon = () => upstream.terminate();
    socket.on('error', abandon);
    socket.once('close', abandon);
    upstream.on('unexpected-response', (_request: unknown, response: unknown) => {
      const { statusCode, statusMessage } = response as IncomingMessage;
      refuse(`${statusCode ?? 502} ${statusMessage ?? ''}`.trim(), '');
      upstream.terminate();
    });
    upstream.on('error', (err: Error) => refuse('502 Bad Gateway', err.message));
    upstream.once('open', () => {
      sockets.handleUpgrade(request, socket, head, (client) => {
        client.on('message', (data, isBinary) => {
          if (upstream.readyState !== WebSocket.OPEN) return;
          const bytes = data as Buffer;
          upstream.send(isBinary ? markTrackAsStereo(bytes) : bytes.toString('utf8'));
        });
        upstream.on('message', (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
          if (client.readyState === WebSocket.OPEN) client.send(isBinary ? data as Buffer : String(data));
        });
        upstream.on('close', () => client.close());
        client.on('close', () => upstream.close());
        client.on('error', abandon);
      });
    });
  }
}

function failureReason(err: unknown): string {
  const cause = (err as { cause?: unknown } | null)?.cause ?? err;
  return cause instanceof Error ? cause.message : String(cause);
}

function forwardedHeaders(request: IncomingMessage): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const name of ['authorization', 'user-agent']) {
    const value = request.headers[name];
    if (typeof value === 'string') headers[name] = value;
  }
  return headers;
}

export const stereoSignal = new StereoSignalProxy();
