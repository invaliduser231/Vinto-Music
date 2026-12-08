import { cookies } from 'next/headers';
import { AUTH_SESSION_COOKIE, openAuthSession } from '@/lib/auth-cookie';
import { markRefreshTokenRejected } from '@/lib/auth-server';
import { revokeRefreshToken } from '@/lib/fluxer-oauth';
import { readOAuthConfig } from '@/lib/oauth-config';

export async function POST() {
  const store = await cookies();
  const raw = store.get(AUTH_SESSION_COOKIE)?.value;
  store.delete(AUTH_SESSION_COOKIE);

  const config = readOAuthConfig();
  const session = raw && config ? openAuthSession(raw, config.cookieSecret) : null;
  if (config && session?.refreshToken) {
    markRefreshTokenRejected(session.refreshToken);
    await revokeRefreshToken(config, session.refreshToken);
  }

  return Response.json({ ok: true });
}
