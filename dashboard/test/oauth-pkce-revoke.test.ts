import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import {
  AUTH_SESSION_COOKIE,
  createPkcePair,
  readPendingOAuthLogin,
  sealAuthSession,
  sealValue,
  type AuthSession,
} from '../src/lib/auth-cookie';

const COOKIE_SECRET = 'b'.repeat(48);

process.env.FLUXER_OAUTH_CLIENT_ID = 'client-id';
process.env.FLUXER_OAUTH_CLIENT_SECRET = 'client-secret';
process.env.FLUXER_OAUTH_REDIRECT_URI = 'https://dashboard.test/api/auth/callback';
process.env.AUTH_COOKIE_SECRET = COOKIE_SECRET;
process.env.FLUXER_API_BASE = 'https://api.test/v1';
process.env.FLUXER_CDN_BASE = 'https://cdn.test';

const jar = new Map<string, string>();

mock.module('next/headers', {
  namedExports: {
    cookies: async () => ({
      get: (name: string) => (jar.has(name) ? { value: jar.get(name) } : undefined),
      set: (name: string, value: string) => { jar.set(name, value); },
      delete: (name: string) => { jar.delete(name); },
    }),
  },
});

type Call = { url: string; body: URLSearchParams };
const calls: Call[] = [];
let revokeStatus = 200;
let revokeThrows = false;

globalThis.fetch = (async (input: unknown, init?: { body?: unknown }) => {
  const url = String(input);
  const body = new URLSearchParams(typeof init?.body === 'string' ? init.body : '');
  calls.push({ url, body });
  if (url.endsWith('/oauth2/token/revoke')) {
    if (revokeThrows) throw new Error('offline');
    return { ok: revokeStatus < 300, status: revokeStatus, json: async () => ({}) } as unknown as Response;
  }
  if (url.endsWith('/oauth2/token')) {
    return { ok: false, status: 400, json: async () => ({ error: 'invalid_grant' }) } as unknown as Response;
  }
  return { ok: true, status: 200, json: async () => ({ id: 'user-1', username: 'user', avatar: null }) } as unknown as Response;
}) as unknown as typeof fetch;

const { buildAuthorizeUrl, exchangeAuthorizationCode, revokeRefreshToken } = await import('../src/lib/fluxer-oauth');
const { readOAuthConfig } = await import('../src/lib/oauth-config');
const { getAuthSession } = await import('../src/lib/auth-server');
const { POST: logout } = await import('../src/app/api/auth/logout/route');

function config() {
  const value = readOAuthConfig();
  assert.ok(value);
  return value;
}

function revokeCalls(token?: string): Call[] {
  return calls.filter((call) => call.url.endsWith('/oauth2/token/revoke') && (!token || call.body.get('token') === token));
}

test('the pkce challenge is the S256 hash of the verifier', () => {
  const pair = createPkcePair();
  assert.match(pair.verifier, /^[A-Za-z0-9_-]{43,128}$/);
  assert.equal(pair.challenge, createHash('sha256').update(pair.verifier).digest('base64url'));
});

test('the authorize url carries the challenge with the S256 method', async () => {
  const url = new URL(await buildAuthorizeUrl(config(), 'state-1', 'challenge-1'));
  assert.equal(url.searchParams.get('code_challenge'), 'challenge-1');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('state'), 'state-1');
});

test('the code exchange sends the verifier', async () => {
  calls.length = 0;
  await exchangeAuthorizationCode(config(), 'code-1', 'verifier-1').catch(() => null);
  const exchange = calls.find((call) => call.url.endsWith('/oauth2/token'));
  assert.equal(exchange?.body.get('code_verifier'), 'verifier-1');
  assert.equal(exchange?.body.get('grant_type'), 'authorization_code');
  assert.equal(calls.filter((call) => call.url.endsWith('/oauth2/token')).length, 1);
});

test('the login cookie keeps state and verifier and still reads the old format', () => {
  const sealed = sealValue(JSON.stringify({ state: 's', verifier: 'v' }), COOKIE_SECRET);
  assert.deepEqual(readPendingOAuthLogin(sealed, COOKIE_SECRET), { state: 's', verifier: 'v' });
  const legacy = sealValue(JSON.stringify('old-state'), COOKIE_SECRET);
  assert.deepEqual(readPendingOAuthLogin(legacy, COOKIE_SECRET), { state: 'old-state', verifier: null });
  assert.equal(readPendingOAuthLogin(`${sealed}x`, COOKIE_SECRET), null);
});

test('a refresh token is revoked once with the refresh token hint', async () => {
  calls.length = 0;
  revokeStatus = 200;
  assert.equal(await revokeRefreshToken(config(), 'refresh-a'), true);
  assert.equal(await revokeRefreshToken(config(), 'refresh-a'), false);

  const sent = revokeCalls('refresh-a');
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.body.get('token_type_hint'), 'refresh_token');
  assert.equal(sent[0]?.url, 'https://api.test/oauth2/token/revoke');
});

test('a rejected or failed revoke is not retried', async () => {
  calls.length = 0;
  revokeStatus = 400;
  assert.equal(await revokeRefreshToken(config(), 'refresh-b'), false);
  assert.equal(await revokeRefreshToken(config(), 'refresh-b'), false);
  assert.equal(revokeCalls('refresh-b').length, 1);

  revokeThrows = true;
  assert.equal(await revokeRefreshToken(config(), 'refresh-c'), false);
  assert.equal(await revokeRefreshToken(config(), 'refresh-c'), false);
  assert.equal(revokeCalls('refresh-c').length, 1);
  revokeThrows = false;
  revokeStatus = 200;
});

test('logout clears the cookie, revokes once and never refreshes the old session', async () => {
  calls.length = 0;
  const session: AuthSession = {
    userId: 'user-1',
    username: 'user',
    accessToken: 'access',
    refreshToken: 'refresh-logout',
    expiresAt: Date.now() + 5_000,
  };
  const sealed = sealAuthSession(session, COOKIE_SECRET);
  jar.set(AUTH_SESSION_COOKIE, sealed);

  await logout();
  assert.equal(jar.has(AUTH_SESSION_COOKIE), false);
  assert.equal(revokeCalls('refresh-logout').length, 1);

  jar.set(AUTH_SESSION_COOKIE, sealed);
  await logout();
  for (let i = 0; i < 5; i += 1) {
    jar.set(AUTH_SESSION_COOKIE, sealed);
    assert.equal(await getAuthSession(), null);
  }
  assert.equal(revokeCalls('refresh-logout').length, 1);
  assert.equal(calls.filter((call) => call.url.endsWith('/oauth2/token')).length, 0);
});
