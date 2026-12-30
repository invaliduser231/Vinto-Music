import { EventEmitter } from 'node:events';
import { RoomEvent } from '@livekit/rtc-node';

import type { LoggerLike } from '../../types/core.ts';
import type { FluxerVoiceNative } from './native.ts';
import type { VoiceGrant } from './protocol.ts';
import { FluxerVoiceSession, type RemoteAudio } from './session.ts';

const PLAYOUT_POLL_MS = 20;

type FluxerVoiceRoomOptions = {
  native: FluxerVoiceNative;
  bitrate: number;
  receiveAudio: boolean;
  connectTimeoutMs: number;
  logger?: LoggerLike | null | undefined;
};

export class FluxerVoiceAudioSource {
  session: FluxerVoiceSession | null;
  closed: boolean;

  constructor() {
    this.session = null;
    this.closed = false;
  }

  get queuedDuration(): number {
    return this.session?.media?.queuedMs ?? 0;
  }

  attach(session: FluxerVoiceSession | null): void {
    this.session = session;
  }

  async captureFrame(frame: { data: Int16Array }): Promise<void> {
    const media = this.session?.media;
    if (this.closed || !this.session?.established || !media) throw new Error('AudioSource is closed');
    this.session.setSpeaking(true);
    media.pushAudio(frame.data);
  }

  clearQueue(): void {
    this.session?.media?.clearAudio();
  }

  async waitForPlayout(): Promise<void> {
    while (!this.closed && this.queuedDuration > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, PLAYOUT_POLL_MS));
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.clearQueue();
    this.session = null;
  }
}

export class FluxerVoiceTrack {
  source: FluxerVoiceAudioSource;

  constructor(source: FluxerVoiceAudioSource) {
    this.source = source;
  }

  async close(): Promise<void> {}
}

export class FluxerVoiceRoom extends EventEmitter {
  options: FluxerVoiceRoomOptions;
  session: FluxerVoiceSession | null;
  localParticipant: { publishTrack: (track: FluxerVoiceTrack) => Promise<{ sid: string }> };

  constructor(options: FluxerVoiceRoomOptions) {
    super();
    this.options = options;
    this.session = null;
    this.localParticipant = {
      publishTrack: async (track) => {
        if (!this.session?.established) throw new Error('No Fluxer Voice session available.');
        track.source.attach(this.session);
        return { sid: `fluxer-voice-${this.session.ssrc}` };
      },
    };
  }

  get isConnected(): boolean {
    return this.session?.established === true;
  }

  async join(grant: VoiceGrant): Promise<void> {
    const session = new FluxerVoiceSession({ grant, ...this.options });
    this.session = session;
    session.on('audio', (audio: RemoteAudio) => this.emit('audio', audio));
    session.on('left', ({ userId }: { userId: string }) => this.emit('left', userId));
    session.on('closed', () => this.emit(RoomEvent.Disconnected));
    await session.connect();
  }

  setReceiveAudio(enabled: boolean): void {
    this.options.receiveAudio = enabled;
    this.session?.media?.setReceiveAudio(enabled);
  }

  async getStats(): Promise<unknown[]> {
    const stats = this.session?.media?.stats();
    if (!stats) return [];
    return [
      { type: 'outbound-rtp', kind: 'audio', bytesSent: stats.bytesSent, packetsSent: stats.packetsSent },
      { type: 'remote-inbound-rtp', kind: 'audio', packetsLost: stats.packetsLost, roundTripTime: stats.rttMs / 1000 },
    ];
  }

  async disconnect(): Promise<void> {
    this.session?.close();
  }
}
