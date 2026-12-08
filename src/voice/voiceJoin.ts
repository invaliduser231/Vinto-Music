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
  'STAGE_FULL',
  'STAGE_CLIENT_UNSUPPORTED',
  'STAGE_CHANNELS_UNAVAILABLE',
] as const;

export type VoiceJoinRefusalCode = typeof VOICE_JOIN_REFUSAL_CODES[number];

const RETRYABLE_REFUSAL_CODES: ReadonlySet<string> = new Set(['VOICE_TOKEN_FAILED']);
const NON_JOIN_GATEWAY_ERROR_CODES: ReadonlySet<string> = new Set(['VOICE_MISSING_CONNECTION_ID']);

export type GatewayErrorPayload = {
  code?: unknown;
  message?: unknown;
};

export class VoiceJoinRefusedError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, detail: string | null = null) {
    super(`Voice join refused with ${code}${detail ? `: ${detail}` : ''}`);
    this.name = 'VoiceJoinRefusedError';
    this.code = code;
    this.retryable = RETRYABLE_REFUSAL_CODES.has(code);
  }
}

export function isVoiceJoinRefusal(error: unknown): error is VoiceJoinRefusedError {
  return error instanceof VoiceJoinRefusedError;
}

export function isFinalVoiceJoinRefusal(error: unknown): error is VoiceJoinRefusedError {
  return isVoiceJoinRefusal(error) && !error.retryable;
}

export function parseVoiceJoinRefusal(data: unknown): VoiceJoinRefusedError | null {
  const payload = data as GatewayErrorPayload | null | undefined;
  const code = String(payload?.code ?? '').trim();
  if (!code || NON_JOIN_GATEWAY_ERROR_CODES.has(code)) return null;
  const detail = String(payload?.message ?? '').trim() || null;
  return new VoiceJoinRefusedError(code, detail);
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
