import { reportStabilitySignal, type VoiceConnectFailureKind } from '../monitoring/stabilitySignals.ts';

export const VOICE_JOIN_REFUSAL_CODES = [
  'VOICE_PERMISSION_DENIED',
  'VOICE_MEMBER_TIMED_OUT',
  'VOICE_CHANNEL_FULL',
  'VOICE_CONNECTION_LIMIT_REACHED',
  'VOICE_CAMERA_USER_LIMIT',
  'VOICE_UNCLAIMED_ACCOUNT',
  'VOICE_ACCOUNT_VERIFICATION_REQUIRED',
  'VOICE_E2EE_REQUIRED',
  'VOICE_P2P_CONSENT_REQUIRED',
  'VOICE_P2P_UNAVAILABLE',
  'VOICE_TOKEN_FAILED',
  'VOICE_ENGINE_UNAVAILABLE',
  'STAGE_FULL',
  'STAGE_CLIENT_UNSUPPORTED',
  'STAGE_CHANNELS_UNAVAILABLE',
] as const;

export type VoiceJoinRefusalCode = typeof VOICE_JOIN_REFUSAL_CODES[number];

export const VOICE_JOIN_QUEUE_JITTER_MS = 250;

export const GATEWAY_OFFLINE_MESSAGE = 'Gateway socket is not open, voice join was not sent.';
export const STAGE_SPEAKER_TIMEOUT_MESSAGE = 'Not allowed to speak on this stage yet.';
export const VOICE_SERVER_TIMEOUT_MESSAGE = 'Timeout waiting for VOICE_SERVER_UPDATE.';

const RETRYABLE_REFUSAL_CODES: ReadonlySet<string> = new Set(['VOICE_TOKEN_FAILED', 'VOICE_ENGINE_UNAVAILABLE']);
const NON_JOIN_GATEWAY_ERROR_CODES: ReadonlySet<string> = new Set(['VOICE_MISSING_CONNECTION_ID']);

export type VoiceJoinQueuedPayload = {
  guild_id?: string;
  channel_id?: string;
  retry_after_ms?: number;
};

export type GatewayErrorPayload = {
  code?: unknown;
  message?: unknown;
  fluxer_voice?: unknown;
};

export const VOICE_P2P_CONSENT_REQUIRED = 'VOICE_P2P_CONSENT_REQUIRED';

export type VoiceP2pChannelState = {
  allP2p: boolean;
  rtcP2p: boolean;
};

export class VoiceJoinRefusedError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  rtcP2p: boolean;
  fluxerVoice: boolean;

  constructor(code: string, detail: string | null = null) {
    super(`Voice join refused with ${code}${detail ? `: ${detail}` : ''}`);
    this.name = 'VoiceJoinRefusedError';
    this.code = code;
    this.retryable = RETRYABLE_REFUSAL_CODES.has(code);
    this.rtcP2p = false;
    this.fluxerVoice = false;
  }
}

export function p2pJoinRefusal(state: VoiceP2pChannelState | null | undefined): VoiceJoinRefusedError | null {
  if (!state?.allP2p) return null;
  const refusal = new VoiceJoinRefusedError(VOICE_P2P_CONSENT_REQUIRED, 'every connection in the channel is peer-to-peer');
  refusal.rtcP2p = state.rtcP2p;
  return refusal;
}

export function isVoiceJoinRefusal(error: unknown): error is VoiceJoinRefusedError {
  return error instanceof VoiceJoinRefusedError;
}

export function isFinalVoiceJoinRefusal(error: unknown): error is VoiceJoinRefusedError {
  return isVoiceJoinRefusal(error) && !error.retryable;
}

export function isTrackPublishDenied(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /rejected by the server: NOT_ALLOWED/.test(message);
}

export function classifyVoiceConnectFailure(error: unknown): VoiceConnectFailureKind {
  if (isVoiceJoinRefusal(error)) return 'refused';
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (message === GATEWAY_OFFLINE_MESSAGE) return 'gateway';
  if (message === VOICE_SERVER_TIMEOUT_MESSAGE) return 'timeout';
  if (message === STAGE_SPEAKER_TIMEOUT_MESSAGE) return 'stage';
  return 'livekit';
}

export function reportVoiceConnectFailure(error: unknown): void {
  const kind = classifyVoiceConnectFailure(error);
  reportStabilitySignal({
    type: 'voice_connect_failed',
    kind,
    code: isVoiceJoinRefusal(error) ? error.code : null,
  });
}

export function parseVoiceJoinRefusal(data: unknown): VoiceJoinRefusedError | null {
  const payload = data as GatewayErrorPayload | null | undefined;
  const code = String(payload?.code ?? '').trim();
  if (!code || NON_JOIN_GATEWAY_ERROR_CODES.has(code)) return null;
  const detail = String(payload?.message ?? '').trim() || null;
  const refusal = new VoiceJoinRefusedError(code, detail);
  refusal.fluxerVoice = payload?.fluxer_voice === true;
  return refusal;
}

export function voiceJoinQueueDelayMs(retryAfterMs: unknown, random: () => number = Math.random): number {
  const parsed = Number(retryAfterMs);
  const base = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  return Math.round(base + random() * VOICE_JOIN_QUEUE_JITTER_MS);
}

const joinSlots = new WeakMap<object, Promise<void>>();

export async function withVoiceJoinSlot<T>(gateway: object, run: () => Promise<T>): Promise<T> {
  const previous = joinSlots.get(gateway) ?? Promise.resolve();
  let release: () => void = () => {};
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  joinSlots.set(gateway, tail);

  await previous;
  try {
    return await run();
  } finally {
    release();
    if (joinSlots.get(gateway) === tail) joinSlots.delete(gateway);
  }
}
