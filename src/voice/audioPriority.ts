import type { LoggerLike } from '../types/core.ts';
import { loadFluxerVoiceNative, type FluxerVoiceNative } from './fluxerVoice/native.ts';

const AUDIO_THREADS = ['AudioSourceCapt', 'AudioEncoderQue', 'livekit-audio', 'network_thread', 'worker_thread', 'fluxer-voice'];
const RAISE_DELAYS_MS = [250, 3_000];

export type AudioTiming = {
  lateMaxMs: number;
  late: number;
  realtimeThreads: number;
  audioThreads: number;
};

export class AudioPriority {
  enabled: boolean;
  load: () => FluxerVoiceNative | null;
  last: { matching: number; raised: number };
  _timers: Set<ReturnType<typeof setTimeout>>;
  _reported: boolean;

  constructor(load: () => FluxerVoiceNative | null = () => loadFluxerVoiceNative().native) {
    this.enabled = process.platform === 'linux' && process.env.VOICE_REALTIME_ENABLED !== 'false';
    this.load = load;
    this.last = { matching: 0, raised: 0 };
    this._timers = new Set();
    this._reported = false;
  }

  // LiveKit starts its threads while a track is published, so they are looked up shortly after.
  raiseSoon(logger: LoggerLike | null | undefined): void {
    if (!this.enabled || this._timers.size > 0) return;
    for (const delayMs of RAISE_DELAYS_MS) {
      const timer = setTimeout(() => {
        this._timers.delete(timer);
        this._raise(logger);
      }, delayMs);
      timer.unref?.();
      this._timers.add(timer);
    }
  }

  timing(): AudioTiming | null {
    const clock = this.enabled ? this.load()?.audioClock() : null;
    if (!clock) return null;
    return { ...clock, realtimeThreads: this.last.raised, audioThreads: this.last.matching };
  }

  _raise(logger: LoggerLike | null | undefined): void {
    const native = this.load();
    if (!native) return;
    this.last = native.raiseAudioThreads(AUDIO_THREADS);
    native.audioClock();
    if (this._reported || this.last.matching === 0) return;
    this._reported = true;
    if (this.last.raised === this.last.matching) {
      logger?.info?.('Audio threads run with real-time priority', this.last);
    } else {
      logger?.warn?.('Audio threads have no real-time priority, the container needs the SYS_NICE capability', this.last);
    }
  }
}

export const audioPriority = new AudioPriority();
