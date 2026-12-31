import test from 'node:test';
import assert from 'node:assert/strict';

import { fetchOAuthUser } from '../src/lib/fluxer-oauth';
import { getFluxerMediaBase, instanceDiscoveryUrl, resetInstanceEndpointsCache } from '../src/lib/fluxer-instance';
import type { OAuthConfig } from '../src/lib/oauth-config';

const config: OAuthConfig = {
  clientId: 'client-id',
  clientSecret: 'client-secret',
  redirectUri: 'https://dashboard.test/api/auth/callback',
  apiBase: 'https://api.test/v1',
  authorizeUrl: 'https://web.test/oauth2/authorize',
  tokenUrl: 'https://api.test/oauth2/token',
  revokeUrl: 'https://api.test/oauth2/token/revoke',
  scope: 'identify guilds',
  cookieSecret: 'a'.repeat(48),
};

type Route = (url: string) => { status: number; body: unknown } | null;

function installFetch(route: Route): string[] {
  const calls: string[] = [];
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    calls.push(url);
    const hit = route(url) ?? { status: 404, body: {} };
    return {
      ok: hit.status >= 200 && hit.status < 300,
      status: hit.status,
      json: async () => hit.body,
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return calls;
}

test('discovery url strips the api version', () => {
  assert.equal(instanceDiscoveryUrl('https://api.fluxer.app/v1'), 'https://api.fluxer.app/.well-known/fluxer');
});

test('media base comes from discovery once and is cached', async () => {
  delete process.env.FLUXER_CDN_BASE;
  delete process.env.NEXT_PUBLIC_FLUXER_CDN_BASE;
  resetInstanceEndpointsCache();
  const calls = installFetch((url) => (
    url.endsWith('/.well-known/fluxer')
      ? { status: 200, body: { endpoints: { media: 'https://media.test' } } }
      : null
  ));

  assert.equal(await getFluxerMediaBase(config.apiBase), 'https://media.test');
  assert.equal(await getFluxerMediaBase(config.apiBase), 'https://media.test');
  assert.equal(calls.filter((url) => url.endsWith('/.well-known/fluxer')).length, 1);
});

test('the env override wins over discovery', async () => {
  process.env.FLUXER_CDN_BASE = 'https://cdn.override.test/';
  resetInstanceEndpointsCache();
  const calls = installFetch(() => null);
  try {
    assert.equal(await getFluxerMediaBase(config.apiBase), 'https://cdn.override.test');
    assert.equal(calls.length, 0);
  } finally {
    delete process.env.FLUXER_CDN_BASE;
  }
});

test('userinfo fallback prefers the global name and uses the discovered media host', async () => {
  resetInstanceEndpointsCache();
  installFetch((url) => {
    if (url.endsWith('/.well-known/fluxer')) return { status: 200, body: { endpoints: { media: 'https://media.test' } } };
    if (url.endsWith('/users/@me')) return { status: 403, body: {} };
    if (url.endsWith('/oauth2/userinfo')) {
      return { status: 200, body: { sub: '42', username: 'rainer', global_name: 'Rainer S', avatar: 'hash' } };
    }
    return null;
  });

  const user = await fetchOAuthUser(config, 'token');
  assert.equal(user.username, 'Rainer S');
  assert.equal(user.avatarUrl, 'https://media.test/avatars/42/hash.png');
});

test('userinfo fallback uses the username when there is no global name', async () => {
  resetInstanceEndpointsCache();
  installFetch((url) => {
    if (url.endsWith('/users/@me')) return { status: 403, body: {} };
    if (url.endsWith('/oauth2/userinfo')) return { status: 200, body: { id: '42', username: 'rainer', global_name: null } };
    return null;
  });

  const user = await fetchOAuthUser(config, 'token');
  assert.equal(user.username, 'rainer');
});
