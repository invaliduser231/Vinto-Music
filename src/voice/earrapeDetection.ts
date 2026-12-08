import { FRAME_DURATION_MS } from './pcmAudio.ts';

export const EARRAPE_WARMUP_MS = 1_100;
export const EARRAPE_CONFIDENCE_TRIGGER = 1.05;
const EARRAPE_CONFIDENCE_MAX = 2.5;
const EARRAPE_CONFIDENCE_DECAY_ACTIVE = 0.06;
const EARRAPE_CONFIDENCE_DECAY_CALM = 0.18;
const EARRAPE_SUSTAIN_MIN_MS = 140;
const EARRAPE_SUSTAIN_RMS_MIN = 0.34;
const EARRAPE_RMS_HARD = 0.46;
const EARRAPE_BURST_PEAK_THRESHOLD = 0.93;
const EARRAPE_BURST_RMS_MIN = 0.23;
const EARRAPE_BURST_WINDOW_MS = 1_600;
const EARRAPE_BURST_TRIGGER_COUNT = 3;
const EARRAPE_CLIP_HIGH_RATIO = 0.08;
const EARRAPE_CLIP_SEVERE_RATIO = 0.2;
const EARRAPE_CREST_POP_THRESHOLD = 5.3;
const EARRAPE_DISTORTION_CREST_MAX = 1.8;
const EARRAPE_DISTORTION_RMS_DELTA = 0.1;
const EARRAPE_DISTORTION_CONFIDENCE = 0.45;
const EARRAPE_BASELINE_ALPHA = 0.04;
const EARRAPE_BASELINE_CAPTURE_RMS_MAX = 0.3;
const EARRAPE_BASELINE_DELTA_TRIGGER = 0.15;
const EARRAPE_CALM_RMS_THRESHOLD = 0.18;
const EARRAPE_CALM_PEAK_THRESHOLD = 0.32;
const EARRAPE_MUTE_HOLD_MS = 300;
const EARRAPE_RECOVERY_DELAY_MS = 300;
const EARRAPE_DISCONNECT_COOLDOWN_MS = 3_000;
export const EARRAPE_PROFILE_SYNC_INTERVAL_MS = 75_000;

export type EarrapeParticipantState = {
  joinedAtMs: number;
  lastSeenAtMs: number;
  sustainSinceMs: number | null;
  lastBurstAtMs: number;
  burstCount: number;
  confidence: number;
  mutedSinceMs: number | null;
  calmSinceMs: number | null;
  lastDisconnectAtMs: number;
  baselineRms: number | null;
  baselineFrames: number;
  offenseScore: number;
  profileLoaded: boolean;
  lastProfileSyncAtMs: number;
};

export type AudioFrameLike = {
  data?: unknown;
};

export type EarrapeFrameMetrics = {
  peak: number;
  rms: number;
  clippedSampleRatio: number;
  crestFactor: number;
};

export type EarrapeTriggerDecision = {
  peak: number;
  rms: number;
  clippedSampleRatio: number;
  crestFactor: number;
  sustainMs: number;
  confidence: number;
  baselineRms: number | null;
  offenseScore: number;
};

export type EarrapeDetectionEvent = {
  guildId: string;
  channelId: string | null;
  participantId: string;
  peak: number;
  rms?: number;
  clippedSampleRatio?: number;
  crestFactor?: number;
  sustainMs?: number;
  confidence?: number;
  baselineRms?: number | null;
  offenseScore?: number;
  threshold: number;
};

export type EarrapeDetectionHandler = (event: EarrapeDetectionEvent) => Promise<unknown> | unknown;

export function createParticipantAudioState(nowMs: number): EarrapeParticipantState {
  return {
    joinedAtMs: nowMs,
    lastSeenAtMs: nowMs,
    sustainSinceMs: null,
    lastBurstAtMs: -EARRAPE_BURST_WINDOW_MS,
    burstCount: 0,
    confidence: 0,
    mutedSinceMs: null,
    calmSinceMs: null,
    lastDisconnectAtMs: -EARRAPE_DISCONNECT_COOLDOWN_MS,
    baselineRms: null,
    baselineFrames: 0,
    offenseScore: 0,
    profileLoaded: false,
    lastProfileSyncAtMs: 0,
  };
}

export function toInt16Samples(value: unknown): Int16Array | null {
  if (!value) return null;
  if (value instanceof Int16Array) return value;

  if (Buffer.isBuffer(value)) {
    const sampleBytes = Math.floor(value.byteLength / 2) * 2;
    return sampleBytes > 0
      ? new Int16Array(value.buffer, value.byteOffset, sampleBytes / 2)
      : null;
  }

  if (value instanceof Uint8Array || ArrayBuffer.isView(value)) {
    const bytes = value as ArrayBufferView;
    const sampleBytes = Math.floor(bytes.byteLength / 2) * 2;
    return sampleBytes > 0
      ? new Int16Array(bytes.buffer, bytes.byteOffset, sampleBytes / 2)
      : null;
  }

  if (value instanceof ArrayBuffer) {
    const sampleBytes = Math.floor(value.byteLength / 2) * 2;
    return sampleBytes > 0 ? new Int16Array(value, 0, sampleBytes / 2) : null;
  }

  if (Array.isArray(value)) {
    const sampleArray = Int16Array.from(value.map((item) => Number.parseInt(String(item ?? 0), 10) || 0));
    return sampleArray.length ? sampleArray : null;
  }

  return null;
}

export function computeFrameMetrics(samples: Int16Array | null): EarrapeFrameMetrics {
  if (!samples || samples.length === 0) {
    return {
      peak: 0,
      rms: 0,
      clippedSampleRatio: 0,
      crestFactor: 0,
    };
  }

  let max = 0;
  let sumSquares = 0;
  let clippedSamples = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const normalized = Math.abs(samples[i] ?? 0) / 32_767;
    if (normalized > max) max = normalized;
    sumSquares += normalized * normalized;
    if (normalized >= 0.985) clippedSamples += 1;
  }

  const rms = Math.sqrt(sumSquares / samples.length);
  const clippedSampleRatio = clippedSamples / samples.length;
  const crestFactor = rms > 0 ? max / rms : 0;
  return {
    peak: max,
    rms,
    clippedSampleRatio,
    crestFactor,
  };
}

export function updateAdaptiveBaseline(state: EarrapeParticipantState, rms: number) {
  if (!Number.isFinite(rms)) return;
  if (rms > EARRAPE_BASELINE_CAPTURE_RMS_MAX) return;

  if (state.baselineRms == null) {
    state.baselineRms = rms;
    state.baselineFrames = 1;
    return;
  }

  const alpha = state.baselineFrames < 60 ? 0.14 : EARRAPE_BASELINE_ALPHA;
  state.baselineRms = (state.baselineRms * (1 - alpha)) + (rms * alpha);
  state.baselineFrames += 1;
}

export function evaluateParticipantFrame(
  state: EarrapeParticipantState,
  metrics: EarrapeFrameMetrics,
  nowMs: number,
  syncCalmProfile: () => void,
): EarrapeTriggerDecision | null {
  state.lastSeenAtMs = nowMs;
  updateAdaptiveBaseline(state, metrics.rms);

  if ((nowMs - state.joinedAtMs) < EARRAPE_WARMUP_MS) {
    return null;
  }

  if (state.mutedSinceMs != null) {
    const holdElapsed = nowMs - state.mutedSinceMs;
    if (holdElapsed < EARRAPE_MUTE_HOLD_MS) return null;

    if (metrics.rms < EARRAPE_CALM_RMS_THRESHOLD && metrics.peak < EARRAPE_CALM_PEAK_THRESHOLD) {
      if (state.calmSinceMs == null) {
        state.calmSinceMs = nowMs;
        return null;
      }
      if ((nowMs - state.calmSinceMs) >= EARRAPE_RECOVERY_DELAY_MS) {
        state.mutedSinceMs = null;
        state.calmSinceMs = null;
        state.confidence = Math.max(0, state.confidence * 0.4);
        state.sustainSinceMs = null;
        state.burstCount = 0;
      }
      return null;
    }

    state.calmSinceMs = null;
    return null;
  }

  const baselineRms = state.baselineRms ?? 0.09;
  const baselineTriggerRms = Math.max(EARRAPE_SUSTAIN_RMS_MIN, baselineRms + EARRAPE_BASELINE_DELTA_TRIGGER);
  const isDistorted = metrics.crestFactor > 0
    && metrics.crestFactor <= EARRAPE_DISTORTION_CREST_MAX
    && metrics.rms >= (baselineRms + EARRAPE_DISTORTION_RMS_DELTA);
  const isLoudFrame = metrics.rms >= baselineTriggerRms
    || metrics.clippedSampleRatio >= EARRAPE_CLIP_HIGH_RATIO
    || isDistorted;

  if (isLoudFrame) {
    if (state.sustainSinceMs == null) state.sustainSinceMs = nowMs;
  } else {
    state.sustainSinceMs = null;
  }
  const sustainMs = state.sustainSinceMs == null ? 0 : Math.max(FRAME_DURATION_MS, (nowMs - state.sustainSinceMs) + FRAME_DURATION_MS);

  if (metrics.peak >= EARRAPE_BURST_PEAK_THRESHOLD && metrics.rms >= EARRAPE_BURST_RMS_MIN) {
    if ((nowMs - state.lastBurstAtMs) > EARRAPE_BURST_WINDOW_MS) {
      state.burstCount = 1;
    } else {
      state.burstCount += 1;
    }
    state.lastBurstAtMs = nowMs;
  } else if ((nowMs - state.lastBurstAtMs) > EARRAPE_BURST_WINDOW_MS) {
    state.burstCount = 0;
  }

  const calmFrame = metrics.rms < Math.max(EARRAPE_CALM_RMS_THRESHOLD, baselineRms + 0.05);
  const activeDecay = calmFrame ? EARRAPE_CONFIDENCE_DECAY_CALM : EARRAPE_CONFIDENCE_DECAY_ACTIVE;

  let confidenceDelta = 0;
  if (sustainMs >= EARRAPE_SUSTAIN_MIN_MS) confidenceDelta += 0.55;
  if (metrics.rms >= EARRAPE_RMS_HARD) confidenceDelta += 0.32;
  if (metrics.clippedSampleRatio >= EARRAPE_CLIP_HIGH_RATIO) confidenceDelta += 0.28;
  if (metrics.clippedSampleRatio >= EARRAPE_CLIP_SEVERE_RATIO) confidenceDelta += 0.3;
  if (isDistorted) confidenceDelta += EARRAPE_DISTORTION_CONFIDENCE;
  if (state.burstCount >= EARRAPE_BURST_TRIGGER_COUNT) confidenceDelta += 0.24;
  if (metrics.crestFactor >= EARRAPE_CREST_POP_THRESHOLD && sustainMs < EARRAPE_SUSTAIN_MIN_MS) {
    confidenceDelta -= 0.4;
  }
  if (metrics.rms < baselineRms + 0.03) confidenceDelta -= 0.15;

  const offenseBias = Math.min(0.3, state.offenseScore * 0.09);
  state.confidence = Math.max(
    0,
    Math.min(EARRAPE_CONFIDENCE_MAX, state.confidence + confidenceDelta + offenseBias - activeDecay)
  );

  if (
    state.profileLoaded
    && state.baselineRms != null
    && calmFrame
    && (nowMs - state.lastProfileSyncAtMs) >= EARRAPE_PROFILE_SYNC_INTERVAL_MS
  ) {
    syncCalmProfile();
  }

  const hasSustainedSignal = sustainMs >= EARRAPE_SUSTAIN_MIN_MS;
  const hasSevereBurstSignal = (
    metrics.clippedSampleRatio >= EARRAPE_CLIP_SEVERE_RATIO
    && state.burstCount >= Math.max(2, EARRAPE_BURST_TRIGGER_COUNT - 1)
  );
  if (state.confidence < EARRAPE_CONFIDENCE_TRIGGER || (!hasSustainedSignal && !hasSevereBurstSignal)) {
    return null;
  }

  if ((nowMs - state.lastDisconnectAtMs) < EARRAPE_DISCONNECT_COOLDOWN_MS) {
    return null;
  }

  const confidence = state.confidence;
  state.lastDisconnectAtMs = nowMs;
  state.mutedSinceMs = nowMs;
  state.calmSinceMs = null;
  state.sustainSinceMs = null;
  state.burstCount = 0;
  state.confidence = 0;
  return {
    peak: metrics.peak,
    rms: metrics.rms,
    clippedSampleRatio: metrics.clippedSampleRatio,
    crestFactor: metrics.crestFactor,
    sustainMs,
    confidence,
    baselineRms: state.baselineRms,
    offenseScore: state.offenseScore,
  };
}
