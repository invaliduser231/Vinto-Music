import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

export type MediaEvent = {
  kind: 'audio' | 'silent' | 'closed';
  ssrc?: number;
  samples?: Int16Array;
  code?: number;
  reason?: string;
};

export type MediaOptions = {
  host: string;
  port: number;
  serverName: string;
  certificateHashes?: string[];
  connectToken: Buffer;
  ssrc: number;
  bitrate: number;
  receiveAudio: boolean;
};

export type FluxerVoiceMedia = {
  readonly queuedMs: number;
  readonly encrypts: boolean;
  pushAudio(samples: Int16Array): void;
  clearAudio(): void;
  setReceiveAudio(enabled: boolean): void;
  addRemoteAudio(ssrc: number, member: string): void;
  removeRemoteAudio(member: string): void;
  daveInit(version: number, groupId: string, selfMember: string): void;
  daveSetExternalSender(packageBytes: Buffer): void;
  daveKeyPackage(): Buffer | null;
  daveProcessProposals(proposals: Buffer, members: string[]): Buffer | null;
  daveProcessCommit(transitionId: number, commit: Buffer): 'applied' | 'ignored' | 'failed';
  daveProcessWelcome(transitionId: number, welcome: Buffer, members: string[]): boolean;
  daveExecuteTransition(transitionId: number): boolean;
  stats(): {
    packetsSent: number;
    bytesSent: number;
    framesWithoutKey: number;
    packetsReceived: number;
    framesDecrypted: number;
    rttMs: number;
    packetsLost: number;
    congestionEvents: number;
    congestionWindow: number;
    sendLateMaxMs: number;
    sendsLate: number;
    receiveGapMaxMs: number;
    receiveGaps: number;
  };
  close(): void;
};

export type FluxerVoiceNative = {
  raiseAudioThreads(prefixes: string[]): { matching: number; raised: number };
  audioClock(): { lateMaxMs: number; late: number };
  daveMemberId(userId: string, connectionId: string): string;
  connectMedia(options: MediaOptions, onEvent: (event: MediaEvent) => void): Promise<FluxerVoiceMedia>;
};

const MODULE_PATHS = [
  process.env.FLUXER_VOICE_MODULE,
  fileURLToPath(new URL('../../../../native/fluxer-voice/fluxer-voice.node', import.meta.url)),
  fileURLToPath(new URL('../../../native/fluxer-voice/fluxer-voice.node', import.meta.url)),
];

let loaded: { native: FluxerVoiceNative | null; error: string | null } | null = null;

export function loadFluxerVoiceNative(): { native: FluxerVoiceNative | null; error: string | null } {
  if (loaded) return loaded;
  const require = createRequire(import.meta.url);
  let error = 'module not found';
  for (const path of MODULE_PATHS) {
    if (!path) continue;
    try {
      loaded = { native: require(path) as FluxerVoiceNative, error: null };
      return loaded;
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      if (code !== 'MODULE_NOT_FOUND') error = err instanceof Error ? err.message : String(err);
    }
  }
  loaded = { native: null, error };
  return loaded;
}
