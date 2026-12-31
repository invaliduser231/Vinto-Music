import test from 'node:test';
import assert from 'node:assert/strict';

process.env.FLUXER_OAUTH_CLIENT_ID = '4711';
process.env.FLUXER_OAUTH_CLIENT_SECRET = 'client-secret';
process.env.FLUXER_OAUTH_REDIRECT_URI = 'https://dashboard.test/api/auth/callback';
process.env.AUTH_COOKIE_SECRET = 'a'.repeat(48);

const { GET: invite } = await import('../src/app/api/invite/route');
const { getAuthorizeUrl, resetInstanceEndpointsCache } = await import('../src/lib/fluxer-instance');
const { readOAuthConfig } = await import('../src/lib/oauth-config');

function useInstance(apiBase: string, endpoints: Record<string, string> | null): string[] {
  delete process.env.FLUXER_OAUTH_AUTHORIZE_URL;
  process.env.FLUXER_API_BASE = apiBase;
  resetInstanceEndpointsCache();
  const calls: string[] = [];
  globalThis.fetch = (async (input: unknown) => {
    calls.push(String(input));
    if (!endpoints) throw new Error('unreachable');
    return Response.json({ endpoints });
  }) as unknown as typeof fetch;
  return calls;
}

async function authorizeUrl(): Promise<string> {
  const config = readOAuthConfig();
  assert.ok(config);
  return getAuthorizeUrl(config);
}

test('the authorize url follows the web app of the instance', async () => {
  const calls = useInstance('https://api.self.test/v1', {
    media: 'https://media.self.test',
    webapp: 'https://chat.self.test/',
  });
  assert.equal(await authorizeUrl(), 'https://chat.self.test/oauth2/authorize');
  assert.equal(await authorizeUrl(), 'https://chat.self.test/oauth2/authorize');
  assert.deepEqual(calls, ['https://api.self.test/.well-known/fluxer']);
});

test('FLUXER_OAUTH_AUTHORIZE_URL wins over the instance', async () => {
  const calls = useInstance('https://self.test/api/v1', { webapp: 'https://self.test' });
  process.env.FLUXER_OAUTH_AUTHORIZE_URL = 'https://login.self.test/authorize';
  assert.equal(await authorizeUrl(), 'https://login.self.test/authorize');
  assert.deepEqual(calls, []);
});

test('without an answer from the instance the api host is used', async () => {
  useInstance('https://self.test/api/v1', null);
  assert.equal(await authorizeUrl(), 'https://self.test/oauth2/authorize');
});

test('the official api hosts fall back to fluxer.com', async () => {
  for (const apiBase of ['https://fluxer.com/api/v1', 'https://api.fluxer.app/v1', 'https://web.fluxer.app/api/v1']) {
    useInstance(apiBase, null);
    assert.equal(await authorizeUrl(), 'https://fluxer.com/oauth2/authorize');
  }
});

test('the invite route redirects to the bot of the instance', async () => {
  useInstance('https://self.test/api/v1', { webapp: 'https://self.test' });
  const response = await invite();
  assert.equal(response.status, 302);
  const url = new URL(String(response.headers.get('location')));
  assert.equal(url.origin + url.pathname, 'https://self.test/oauth2/authorize');
  assert.equal(url.searchParams.get('client_id'), '4711');
  assert.equal(url.searchParams.get('scope'), 'bot');
  assert.equal(url.searchParams.has('guild_id'), false);
});
