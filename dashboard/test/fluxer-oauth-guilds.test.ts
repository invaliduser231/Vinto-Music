import test from 'node:test';
import assert from 'node:assert/strict';

import { buildBotInviteUrl, canManageGuild, fetchUserGuilds, VINTO_BOT_PERMISSIONS } from '../src/lib/fluxer-oauth';
import type { OAuthConfig } from '../src/lib/oauth-config';

process.env.FLUXER_CDN_BASE = 'https://cdn.test';

const config: OAuthConfig = {
  clientId: '1474774210677452817',
  clientSecret: 'client-secret',
  redirectUri: 'https://dashboard.test/api/auth/callback',
  apiBase: 'https://api.test/v1',
  authorizeUrl: 'https://web.test/oauth2/authorize',
  tokenUrl: 'https://api.test/oauth2/token',
  revokeUrl: 'https://api.test/oauth2/token/revoke',
  scope: 'identify guilds',
  cookieSecret: 'a'.repeat(48),
};

function guild(id: number, extra: Record<string, unknown> = {}) {
  return { id: String(id), name: `Guild ${id}`, icon: null, owner_id: '1', permissions: '0', ...extra };
}

test('guilds are paged 100 at a time so permissions stay in the response', async () => {
  const urls: string[] = [];
  const first = Array.from({ length: 100 }, (_, index) => guild(1000 + index));
  const second = [guild(2000, { permissions: String(1n << 5n) })];
  globalThis.fetch = (async (input: unknown) => {
    const url = new URL(String(input));
    urls.push(url.toString());
    const body = url.searchParams.get('after') ? second : first;
    return { ok: true, status: 200, json: async () => body } as unknown as Response;
  }) as unknown as typeof fetch;

  const guilds = await fetchUserGuilds(config, 'token', '42');

  assert.equal(urls.length, 2);
  for (const url of urls) assert.equal(new URL(url).searchParams.get('limit'), '100');
  assert.equal(new URL(urls[1] as string).searchParams.get('after'), '1099');
  assert.equal(guilds.length, 101);
  assert.equal(guilds[0]?.canManage, false);
  assert.equal(guilds[0]?.inviteUrl, null);
  assert.equal(guilds[100]?.canManage, true);
  assert.ok(guilds[100]?.inviteUrl?.includes('guild_id=2000'));
});

test('owners, administrators and managers can add Vinto', () => {
  assert.equal(canManageGuild({ owner_id: '42', permissions: '0' }, '42'), true);
  assert.equal(canManageGuild({ owner_id: '1', permissions: String(1n << 3n) }, '42'), true);
  assert.equal(canManageGuild({ owner_id: '1', permissions: String(1n << 5n) }, '42'), true);
  assert.equal(canManageGuild({ owner_id: '1', permissions: String(1n << 11n) }, '42'), false);
  assert.equal(canManageGuild({ owner_id: '1' }, '42'), false);
});

test('the add link preselects the guild and asks for the bot permissions', async () => {
  const url = new URL(await buildBotInviteUrl(config, '900'));
  assert.equal(url.origin + url.pathname, 'https://web.test/oauth2/authorize');
  assert.equal(url.searchParams.get('client_id'), config.clientId);
  assert.equal(url.searchParams.get('scope'), 'bot');
  assert.equal(url.searchParams.get('guild_id'), '900');
  assert.equal(url.searchParams.get('disable_guild_select'), 'true');
  assert.equal(url.searchParams.get('permissions'), VINTO_BOT_PERMISSIONS);
  assert.equal(VINTO_BOT_PERMISSIONS, '36029106285308992');
});

test('the add link without a guild leaves the choice to the user', async () => {
  const url = new URL(await buildBotInviteUrl(config));
  assert.equal(url.origin + url.pathname, 'https://web.test/oauth2/authorize');
  assert.equal(url.searchParams.get('client_id'), config.clientId);
  assert.equal(url.searchParams.get('permissions'), VINTO_BOT_PERMISSIONS);
  assert.equal(url.searchParams.has('guild_id'), false);
  assert.equal(url.searchParams.has('disable_guild_select'), false);
});
