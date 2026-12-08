import type { OAuthConfig } from './oauth-config';
import { buildGuildIconUrl, resolveUserAvatarUrl } from './fluxer-cdn';
import { getFluxerMediaBase } from './fluxer-instance';

export type OAuthTokenResponse = {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  token_type: string;
  scope: string;
};

export type OAuthUser = {
  id: string;
  username: string;
  avatarUrl: string;
};

export type OAuthGuild = {
  id: string;
  name: string;
  icon: string | null;
  iconUrl: string | null;
  canManage?: boolean;
  inviteUrl?: string | null;
};

export const VINTO_BOT_PERMISSIONS = '36029106285308992';

const ADMINISTRATOR = 1n << 3n;
const MANAGE_GUILD = 1n << 5n;
const GUILD_PAGE_SIZE = 100;
const GUILD_PAGE_LIMIT = 20;

export function buildAuthorizeUrl(config: OAuthConfig, state: string): string {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    scope: config.scope,
    state,
  });
  return `${config.authorizeUrl}?${params.toString()}`;
}

export class OAuthTokenError extends Error {
  status: number;

  constructor(status: number) {
    super(`token exchange failed: ${status}`);
    this.name = 'OAuthTokenError';
    this.status = status;
  }

  get isPermanent(): boolean {
    return this.status >= 400 && this.status < 500;
  }
}

async function postToken(config: OAuthConfig, body: Record<string, string>): Promise<OAuthTokenResponse> {
  const params = new URLSearchParams(body);
  const response = await fetch(config.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
  });
  if (!response.ok) {
    throw new OAuthTokenError(response.status);
  }
  return await response.json() as OAuthTokenResponse;
}

export async function exchangeAuthorizationCode(config: OAuthConfig, code: string): Promise<OAuthTokenResponse> {
  return postToken(config, {
    grant_type: 'authorization_code',
    code,
    redirect_uri: config.redirectUri,
    client_id: config.clientId,
    client_secret: config.clientSecret,
  });
}

export async function refreshAccessToken(config: OAuthConfig, refreshToken: string): Promise<OAuthTokenResponse> {
  return postToken(config, {
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: config.clientId,
    client_secret: config.clientSecret,
  });
}

function displayName(payload: { global_name?: string | null; username?: string | null }, fallback: string): string {
  const candidates = [payload.global_name, payload.username];
  for (const candidate of candidates) {
    const value = typeof candidate === 'string' ? candidate.trim() : '';
    if (value) return value;
  }
  return fallback;
}

export async function fetchOAuthUser(config: OAuthConfig, accessToken: string): Promise<OAuthUser> {
  const cdnBase = await getFluxerMediaBase(config.apiBase);
  const meResponse = await fetch(`${config.apiBase}/users/@me`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (meResponse.ok) {
    const payload = await meResponse.json() as {
      id?: string;
      username?: string | null;
      global_name?: string | null;
      avatar?: string | null;
    };
    const id = String(payload.id ?? '').trim();
    if (!id) throw new Error('users/@me missing id');
    const avatarHash = payload.avatar == null || payload.avatar === ''
      ? null
      : String(payload.avatar).trim() || null;
    return {
      id,
      username: displayName(payload, id),
      avatarUrl: resolveUserAvatarUrl(id, avatarHash, { cdnBase }),
    };
  }

  const response = await fetch(`${config.apiBase}/oauth2/userinfo`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!response.ok) {
    throw new Error(`user profile failed: ${meResponse.status}/${response.status}`);
  }
  const payload = await response.json() as {
    id?: string;
    sub?: string;
    username?: string | null;
    global_name?: string | null;
    avatar?: string | null;
    picture?: string | null;
  };
  const id = String(payload.id ?? payload.sub ?? '').trim();
  if (!id) throw new Error('userinfo missing id');
  const picture = String(payload.picture ?? '').trim();
  const avatarHash = payload.avatar == null || payload.avatar === ''
    ? null
    : String(payload.avatar).trim() || null;
  const avatarUrl = picture || resolveUserAvatarUrl(id, avatarHash, { cdnBase });
  return { id, username: displayName(payload, id), avatarUrl };
}

export function canManageGuild(
  entry: { owner_id?: unknown; permissions?: unknown },
  userId?: string | null,
): boolean {
  const safeUserId = String(userId ?? '').trim();
  if (safeUserId && String(entry.owner_id ?? '').trim() === safeUserId) return true;
  const raw = String(entry.permissions ?? '').trim();
  if (!/^\d+$/.test(raw)) return false;
  const bits = BigInt(raw);
  return (bits & ADMINISTRATOR) !== 0n || (bits & MANAGE_GUILD) !== 0n;
}

export function buildBotInviteUrl(config: OAuthConfig, guildId: string): string {
  const params = new URLSearchParams({
    client_id: config.clientId,
    scope: 'bot',
    permissions: VINTO_BOT_PERMISSIONS,
    guild_id: guildId,
    disable_guild_select: 'true',
  });
  return `${config.authorizeUrl}?${params.toString()}`;
}

export async function fetchUserGuilds(
  config: OAuthConfig,
  accessToken: string,
  userId?: string | null,
): Promise<OAuthGuild[]> {
  const cdnBase = await getFluxerMediaBase(config.apiBase);
  const guilds: OAuthGuild[] = [];
  let after: string | undefined;

  for (let page = 0; page < GUILD_PAGE_LIMIT; page += 1) {
    const query = new URLSearchParams({ limit: String(GUILD_PAGE_SIZE) });
    if (after) query.set('after', after);

    const response = await fetch(`${config.apiBase}/users/@me/guilds?${query.toString()}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!response.ok) {
      throw new Error(`guilds failed: ${response.status}`);
    }

    const payload = await response.json() as Array<{
      id?: string;
      name?: string;
      icon?: string | null;
      owner_id?: string;
      permissions?: string | number;
    }>;
    if (!Array.isArray(payload) || payload.length === 0) break;

    for (const entry of payload) {
      const iconRaw = entry.icon;
      const icon = iconRaw == null || iconRaw === ''
        ? null
        : String(iconRaw).trim() || null;
      const id = String(entry.id ?? '').trim();
      if (!id) continue;
      const canManage = canManageGuild(entry, userId);
      guilds.push({
        id,
        name: String(entry.name ?? '').trim() || id,
        icon,
        iconUrl: buildGuildIconUrl(id, icon, { size: 96, cdnBase }),
        canManage,
        inviteUrl: canManage ? buildBotInviteUrl(config, id) : null,
      });
    }

    if (payload.length < GUILD_PAGE_SIZE) break;
    const lastId = String(payload[payload.length - 1]?.id ?? '').trim();
    if (!lastId) break;
    after = lastId;
  }

  return guilds;
}
