import { EventEmitter } from 'node:events';
import WebSocket from 'ws';

import type { LoggerLike } from '../../types/core.ts';
import { DaveGroup } from './daveGroup.ts';
import type { FluxerVoiceMedia, FluxerVoiceNative, MediaEvent } from './native.ts';
import {
  DAVE_VERSION,
  MEDIA_MODE,
  VoiceOp,
  isResumableClose,
  parseBinaryFrame,
  parseReady,
  voiceSocketUrl,
  type VoiceGrant,
} from './protocol.ts';

const RESUME_WINDOW_MS = 60_000;
const RESUME_DELAY_MS = 500;
const RESUME_MAX_DELAY_MS = 5_000;
const MISSED_ACKS_MAX = 2;
const SERVER_FRAME_MAX_BYTES = 4_200_000;
const SOCKET_OPEN_TIMEOUT_MS = 10_000;

export type FluxerVoiceSessionOptions = {
  grant: VoiceGrant;
  native: FluxerVoiceNative;
  bitrate: number;
  receiveAudio: boolean;
  connectTimeoutMs: number;
  logger?: LoggerLike | null | undefined;
};

export type RemoteAudio = { userId: string; connectionId: string; samples: Int16Array };

type RemoteSource = { userId: string; connectionId: string };

type Payload = Record<string, unknown>;

export class FluxerVoiceSession extends EventEmitter {
  options: FluxerVoiceSessionOptions;
  socket: WebSocket | null;
  media: FluxerVoiceMedia | null;
  dave: DaveGroup | null;
  ssrc: number;
  established: boolean;
  closed: boolean;
  sources: Map<number, RemoteSource>;
  roster: Map<string, string>;
  _seq: number;
  _missedAcks: number;
  _lastAckAt: number;
  _heartbeat: ReturnType<typeof setInterval> | null;
  _resumeTimer: ReturnType<typeof setTimeout> | null;
  _resumeAttempts: number;
  _speaking: boolean;
  _pinnedSender: Buffer | null;
  _settle: { resolve: () => void; reject: (err: Error) => void } | null;

  constructor(options: FluxerVoiceSessionOptions) {
    super();
    this.options = options;
    this.socket = null;
    this.media = null;
    this.dave = null;
    this.ssrc = 0;
    this.established = false;
    this.closed = false;
    this.sources = new Map();
    this.roster = new Map();
    this._seq = -1;
    this._missedAcks = 0;
    this._lastAckAt = 0;
    this._heartbeat = null;
    this._resumeTimer = null;
    this._resumeAttempts = 0;
    this._speaking = false;
    this._pinnedSender = null;
    this._settle = null;
  }

  async connect(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await new Promise<void>((resolve, reject) => {
        this._settle = { resolve, reject };
        timer = setTimeout(
          () => reject(new Error('Timeout waiting for the Fluxer Voice session.')),
          this.options.connectTimeoutMs,
        );
        this._openSocket(false);
      });
    } catch (err) {
      this.close();
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
      this._settle = null;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.established = false;
    this._stopTimers();
    if (this.media) this.options.logger?.info?.('Fluxer Voice transport stats', { ...this._meta(), ...this.media.stats() });
    this.media?.close();
    this._dropSocket(1000);
  }

  setSpeaking(speaking: boolean): void {
    if (this._speaking === speaking || !this.established) return;
    this._speaking = speaking;
    this._send(VoiceOp.SPEAKING, { speaking: speaking ? 1 : 0, ssrc: this.ssrc });
  }

  _openSocket(resume: boolean): void {
    const { grant } = this.options;
    const socket = new WebSocket(voiceSocketUrl(grant.endpoint), {
      maxPayload: SERVER_FRAME_MAX_BYTES,
      handshakeTimeout: SOCKET_OPEN_TIMEOUT_MS,
      perMessageDeflate: false,
    });
    this.socket = socket;
    let failure: Error | null = null;

    socket.on('open', () => {
      const base = {
        server_id: grant.guildId,
        channel_id: grant.channelId,
        session_id: grant.connectionId,
        token: grant.token,
      };
      if (resume) this._send(VoiceOp.RESUME, { ...base, seq_ack: this._seq });
      else {
        this._send(VoiceOp.IDENTIFY, {
          ...base,
          user_id: grant.userId,
          video: false,
          streams: [],
          max_dave_protocol_version: DAVE_VERSION,
        });
      }
    });
    socket.on('message', (data, isBinary) => {
      if (this.socket !== socket || this.closed) return;
      try {
        const bytes = Buffer.isBuffer(data) ? data : Buffer.concat(Array.isArray(data) ? data : [Buffer.from(data)]);
        if (isBinary) this._handleBinary(bytes);
        else this._handleText(bytes.toString('utf8'));
      } catch (err) {
        this._fail(err instanceof Error ? err : new Error(String(err)));
      }
    });
    socket.on('error', (err) => {
      failure = err;
    });
    socket.on('close', (code, reason) => {
      if (this.socket !== socket || this.closed) return;
      this._handleClose(code, reason.toString('utf8'), failure);
    });
  }

  _handleText(text: string): void {
    const frame = JSON.parse(text) as { op?: number; d?: Payload | null; seq?: number };
    const data = frame.d ?? {};
    switch (frame.op) {
      case VoiceOp.HELLO:
        this._startHeartbeat(Number(data.heartbeat_interval));
        break;
      case VoiceOp.HEARTBEAT:
        this._sendHeartbeat();
        break;
      case VoiceOp.HEARTBEAT_ACK:
        this._missedAcks = 0;
        this._lastAckAt = Date.now();
        break;
      case VoiceOp.READY:
        void this._openMedia(data).catch((err: unknown) => this._fail(err instanceof Error ? err : new Error(String(err))));
        break;
      case VoiceOp.SESSION_DESCRIPTION:
        this._establish(data);
        break;
      case VoiceOp.RESUMED:
        this._resumeAttempts = 0;
        this.options.logger?.info?.('Fluxer Voice session resumed', this._meta());
        break;
      case VoiceOp.CLIENTS_CONNECT:
        this._addClients(data);
        break;
      case VoiceOp.CLIENT_DISCONNECT:
        this._removeClient(String(data.session_id ?? ''));
        break;
      case VoiceOp.SPEAKING:
        this._mapSource(data);
        break;
      case VoiceOp.DAVE_PREPARE_TRANSITION:
        throw new Error('Fluxer Voice tried to turn off end-to-end encryption.');
      case VoiceOp.DAVE_PREPARE_EPOCH:
        this.dave?.prepareEpoch(Number(data.epoch));
        break;
      case VoiceOp.DAVE_EXECUTE_TRANSITION:
        this.dave?.executeTransition(Number(data.transition_id));
        break;
      default:
        break;
    }
    if (typeof frame.seq === 'number') this._seq = frame.seq;
  }

  _handleBinary(bytes: Buffer): void {
    const frame = parseBinaryFrame(bytes);
    if (!frame) return;
    switch (frame.op) {
      case VoiceOp.MLS_EXTERNAL_SENDER:
        if (this.dave) this.dave.setExternalSender(frame.payload);
        else this._pinnedSender = Buffer.from(frame.payload);
        break;
      case VoiceOp.MLS_PROPOSALS:
        this.dave?.processProposals(frame.payload);
        break;
      case VoiceOp.MLS_ANNOUNCE_COMMIT:
        this.dave?.processCommit(frame.payload);
        break;
      case VoiceOp.MLS_WELCOME:
        this.dave?.processWelcome(frame.payload);
        break;
      default:
        break;
    }
    this._seq = frame.seq;
  }

  async _openMedia(data: Payload): Promise<void> {
    const ready = parseReady(data);
    const { grant, native, bitrate, receiveAudio } = this.options;
    this.ssrc = ready.ssrc;
    const media = await native.connectMedia({
      host: ready.host,
      port: ready.port,
      serverName: ready.serverName,
      ...(ready.certificateHashes ? { certificateHashes: ready.certificateHashes } : {}),
      connectToken: ready.connectToken,
      ssrc: ready.ssrc,
      bitrate,
      receiveAudio,
    }, (event) => this._handleMediaEvent(event));
    if (this.closed) {
      media.close();
      return;
    }
    this.media = media;
    this.dave = new DaveGroup({
      native,
      media,
      userId: grant.userId,
      connectionId: grant.connectionId,
      sendJson: (op, payload) => this._send(op, payload),
      sendBinary: (frame) => this.socket?.send(frame),
    });
    for (const [connectionId, userId] of this.roster) this.dave.addMember(userId, connectionId);
    this._send(VoiceOp.SELECT_PROTOCOL, {
      protocol: 'quic',
      data: { address: ready.host, port: ready.port, mode: MEDIA_MODE },
      codecs: [{ name: 'opus', type: 'audio', priority: 1000, payload_type: 120 }],
    });
  }

  _establish(data: Payload): void {
    if (!this.dave) throw new Error('Fluxer Voice described the session before the media transport was ready.');
    if (this._pinnedSender) this.dave.setExternalSender(this._pinnedSender);
    this.established = true;
    this.dave.start(Number(data.dave_protocol_version), String(data.media_session_id ?? ''));
    this._settle?.resolve();
  }

  _handleMediaEvent(event: MediaEvent): void {
    if (this.closed) return;
    if (event.kind === 'closed') {
      this._finish(event.code ?? null, event.reason || 'media transport closed');
      return;
    }
    if (event.kind === 'silent') {
      this.setSpeaking(false);
      return;
    }
    const source = event.ssrc == null ? null : this.sources.get(event.ssrc);
    if (source && event.samples) this.emit('audio', { ...source, samples: event.samples } satisfies RemoteAudio);
  }

  _addClients(data: Payload): void {
    const users = Array.isArray(data.user_ids) ? data.user_ids : [];
    const sessions = Array.isArray(data.session_ids) ? data.session_ids : [];
    for (const [index, rawUser] of users.entries()) {
      const connectionId = String(sessions[index] ?? '');
      if (!connectionId || connectionId === this.options.grant.connectionId) continue;
      this.roster.set(connectionId, String(rawUser));
      this.dave?.addMember(String(rawUser), connectionId);
    }
  }

  _removeClient(connectionId: string): void {
    const userId = this.roster.get(connectionId);
    if (!userId) return;
    this.roster.delete(connectionId);
    this.dave?.removeMember(connectionId);
    for (const [ssrc, source] of this.sources) {
      if (source.connectionId === connectionId) this.sources.delete(ssrc);
    }
    this.emit('left', { userId, connectionId } satisfies RemoteSource);
  }

  _mapSource(data: Payload): void {
    const ssrc = Number(data.ssrc);
    const userId = String(data.user_id ?? '');
    const connectionId = String(data.session_id ?? '');
    if (!Number.isInteger(ssrc) || ssrc <= 0 || !userId || !connectionId) return;
    const known = this.sources.get(ssrc);
    if (known?.connectionId === connectionId) return;
    this.sources.set(ssrc, { userId, connectionId });
    if (this.dave) this.media?.addRemoteAudio(ssrc, this.dave.memberId(userId, connectionId));
  }

  _startHeartbeat(intervalMs: number): void {
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) throw new Error('Fluxer Voice sent an invalid heartbeat interval.');
    if (this._heartbeat) clearInterval(this._heartbeat);
    this._missedAcks = 0;
    this._lastAckAt = Date.now();
    this._heartbeat = setInterval(() => {
      if (this._missedAcks >= MISSED_ACKS_MAX) {
        this.socket?.terminate();
        return;
      }
      this._sendHeartbeat();
    }, intervalMs);
    this._sendHeartbeat();
  }

  _sendHeartbeat(): void {
    this._missedAcks += 1;
    this._send(VoiceOp.HEARTBEAT, { t: Date.now(), seq_ack: this._seq });
  }

  _send(op: number, data: unknown): void {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    this.socket.send(JSON.stringify({ op, d: data }));
  }

  _handleClose(code: number, reason: string, failure: Error | null): void {
    this.socket = null;
    if (this._heartbeat) clearInterval(this._heartbeat);
    this._heartbeat = null;
    const canResume = this.established
      && isResumableClose(code, reason)
      && Date.now() - this._lastAckAt < RESUME_WINDOW_MS;
    if (!canResume) {
      this._finish(code, reason || failure?.message || '');
      return;
    }
    const delayMs = Math.min(RESUME_DELAY_MS * 2 ** this._resumeAttempts, RESUME_MAX_DELAY_MS);
    this._resumeAttempts += 1;
    this.options.logger?.warn?.('Fluxer Voice signalling dropped, resuming', { ...this._meta(), code, reason, delayMs });
    this._resumeTimer = setTimeout(() => this._openSocket(true), delayMs);
  }

  _fail(err: Error): void {
    this._finish(null, err.message);
  }

  _finish(code: number | null, reason: string): void {
    if (this.closed) return;
    const settle = this._settle;
    this.close();
    if (settle) {
      settle.reject(new Error(`Fluxer Voice refused the session: ${[code, reason].filter(Boolean).join(' ')}`));
      return;
    }
    this.options.logger?.warn?.('Fluxer Voice session ended', { ...this._meta(), code, reason });
    this.emit('closed', { code, reason });
  }

  _dropSocket(code: number): void {
    const socket = this.socket;
    this.socket = null;
    if (!socket) return;
    if (socket.readyState === WebSocket.OPEN) socket.close(code);
    else socket.terminate();
  }

  _stopTimers(): void {
    if (this._heartbeat) clearInterval(this._heartbeat);
    if (this._resumeTimer) clearTimeout(this._resumeTimer);
    this._heartbeat = null;
    this._resumeTimer = null;
  }

  _meta(): Record<string, unknown> {
    return { guildId: this.options.grant.guildId, channelId: this.options.grant.channelId };
  }
}
