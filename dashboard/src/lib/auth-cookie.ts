import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const AUTH_SESSION_COOKIE = 'vinto_dashboard_session';
export const OAUTH_STATE_COOKIE = 'vinto_oauth_state';

export type AuthSession = {
  userId: string;
  username: string;
  avatarUrl?: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
};

function digestEqual(expected: string, actual: string): boolean {
  const expectedBuffer = createHash('sha256').update(expected).digest();
  const actualBuffer = createHash('sha256').update(actual).digest();
  if (expectedBuffer.length !== actualBuffer.length) return false;
  return timingSafeEqual(expectedBuffer, actualBuffer);
}

export function sealValue(payload: string, secret: string): string {
  const body = Buffer.from(payload, 'utf8').toString('base64url');
  const sig = createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${sig}`;
}

export function openValue<T>(value: string, secret: string): T | null {
  const [body, sig] = value.split('.');
  if (!body || !sig) return null;
  const expected = createHmac('sha256', secret).update(body).digest('base64url');
  if (!digestEqual(expected, sig)) return null;
  try {
    return JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as T;
  } catch {
    return null;
  }
}

export function sealAuthSession(session: AuthSession, secret: string): string {
  return sealValue(JSON.stringify(session), secret);
}

export function openAuthSession(value: string, secret: string): AuthSession | null {
  return openValue<AuthSession>(value, secret);
}

export function createOAuthState(): string {
  return randomBytes(24).toString('base64url');
}

export type PkcePair = {
  verifier: string;
  challenge: string;
};

export function createPkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

export function createPkcePair(): PkcePair {
  const verifier = randomBytes(48).toString('base64url');
  return { verifier, challenge: createPkceChallenge(verifier) };
}

export type PendingOAuthLogin = {
  state: string;
  verifier: string | null;
};

export function readPendingOAuthLogin(value: string, secret: string): PendingOAuthLogin | null {
  const opened = openValue<unknown>(value, secret);
  if (typeof opened === 'string') return opened ? { state: opened, verifier: null } : null;
  if (!opened || typeof opened !== 'object') return null;
  const record = opened as { state?: unknown; verifier?: unknown };
  const state = typeof record.state === 'string' ? record.state : '';
  if (!state) return null;
  const verifier = typeof record.verifier === 'string' && record.verifier ? record.verifier : null;
  return { state, verifier };
}
