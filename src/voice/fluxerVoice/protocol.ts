export const VoiceOp = {
  IDENTIFY: 0,
  SELECT_PROTOCOL: 1,
  READY: 2,
  HEARTBEAT: 3,
  SESSION_DESCRIPTION: 4,
  SPEAKING: 5,
  HEARTBEAT_ACK: 6,
  RESUME: 7,
  HELLO: 8,
  RESUMED: 9,
  CLIENTS_CONNECT: 11,
  CLIENT_DISCONNECT: 13,
  DAVE_PREPARE_TRANSITION: 21,
  DAVE_EXECUTE_TRANSITION: 22,
  DAVE_TRANSITION_READY: 23,
  DAVE_PREPARE_EPOCH: 24,
  MLS_EXTERNAL_SENDER: 25,
  MLS_KEY_PACKAGE: 26,
  MLS_PROPOSALS: 27,
  MLS_COMMIT_WELCOME: 28,
  MLS_ANNOUNCE_COMMIT: 29,
  MLS_WELCOME: 30,
  MLS_INVALID_COMMIT_WELCOME: 31,
  MLS_COMMIT_WELCOME_CHUNK: 48,
} as const;

export const MEDIA_MODE = 'aead_quic_tls13';
export const DAVE_VERSION = 2;

const CLIENT_FRAME_MAX_BYTES = 262_144;
const CHUNK_HEADER_BYTES = 6;

export type VoiceGrant = {
  guildId: string;
  channelId: string;
  userId: string;
  connectionId: string;
  token: string;
  endpoint: string;
};

export type VoiceReady = {
  ssrc: number;
  host: string;
  port: number;
  serverName: string;
  connectToken: Buffer;
  certificateHashes: string[] | null;
};

export type ServerBinaryFrame = { seq: number; op: number; payload: Buffer };

type ReadyPayload = {
  ssrc?: unknown;
  ip?: unknown;
  port?: unknown;
  hostname?: unknown;
  connect_token?: unknown;
  quic_tls_authentication?: { mode?: unknown; leaf_certificate_sha256s?: unknown } | null;
};

export function voiceSocketUrl(endpoint: string): string {
  const url = new URL(endpoint);
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    throw new Error(`Unsupported Fluxer Voice endpoint protocol ${url.protocol}`);
  }
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/voice`;
  url.search = '?v=9&encoding=json';
  url.hash = '';
  return url.toString();
}

export function parseReady(raw: unknown): VoiceReady {
  const data = (raw ?? {}) as ReadyPayload;
  const host = String(data.ip ?? '').trim();
  const port = Number(data.port);
  const ssrc = Number(data.ssrc);
  const connectToken = Buffer.from(String(data.connect_token ?? ''), 'base64');
  if (!host || !Number.isInteger(port) || port < 1 || port > 65_535 || !Number.isInteger(ssrc) || ssrc <= 0 || connectToken.length !== 32) {
    throw new Error('Fluxer Voice sent an invalid Ready payload.');
  }

  const mode = data.quic_tls_authentication?.mode;
  if (mode !== 'web_pki' && mode !== 'certificate_hash') {
    throw new Error(`Fluxer Voice asked for an unknown certificate check: ${String(mode)}`);
  }
  const hashes = data.quic_tls_authentication?.leaf_certificate_sha256s;
  const hostname = String(data.hostname ?? '').trim() || host;
  return {
    ssrc,
    host: hostname,
    port,
    serverName: hostname,
    connectToken,
    certificateHashes: mode === 'certificate_hash' ? (Array.isArray(hashes) ? hashes.map(String) : []) : null,
  };
}

export function parseBinaryFrame(data: Buffer): ServerBinaryFrame | null {
  if (data.length < 3) return null;
  return { seq: data.readUInt16BE(0), op: data.readUInt8(2), payload: data.subarray(3) };
}

export function binaryFrame(op: number, payload: Buffer): Buffer {
  return Buffer.concat([Buffer.from([op]), payload]);
}

export function commitWelcomeFrames(payload: Buffer): Buffer[] {
  if (payload.length + 1 <= CLIENT_FRAME_MAX_BYTES) return [binaryFrame(VoiceOp.MLS_COMMIT_WELCOME, payload)];
  const size = CLIENT_FRAME_MAX_BYTES - CHUNK_HEADER_BYTES;
  const frames: Buffer[] = [];
  for (let offset = 0; offset < payload.length; offset += size) {
    const header = Buffer.alloc(CHUNK_HEADER_BYTES);
    header.writeUInt8(VoiceOp.MLS_COMMIT_WELCOME_CHUNK, 0);
    header.writeUInt8(frames.length, 1);
    header.writeUInt32BE(payload.length, 2);
    frames.push(Buffer.concat([header, payload.subarray(offset, offset + size)]));
  }
  return frames;
}

const NON_RESUMABLE_REASONS = new Set([
  'node_full',
  'outbound_encoding_failed',
  'voice_server_draining',
  'voice_server_unavailable',
  'voice_ssrc_clash',
]);

export function isResumableClose(code: number, reason: string): boolean {
  if (code === 4009) return reason === 'session_timeout';
  if (code === 4013) return true;
  if (code === 4015) return !NON_RESUMABLE_REASONS.has(reason);
  return code < 4000;
}
