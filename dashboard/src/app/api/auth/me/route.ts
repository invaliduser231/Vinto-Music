import { getAuthSession } from '@/lib/auth-server';
import { readOAuthConfig } from '@/lib/oauth-config';
import { fetchOAuthUser } from '@/lib/fluxer-oauth';
import { rebaseFluxerCdnUrl, resolveUserAvatarUrl } from '@/lib/fluxer-cdn';
import { getFluxerMediaBase } from '@/lib/fluxer-instance';

export async function GET() {
  const session = await getAuthSession();
  if (!session) {
    return Response.json({ user: null });
  }

  const config = readOAuthConfig();
  const cdnBase = config ? await getFluxerMediaBase(config.apiBase) : undefined;
  let avatarUrl = session.avatarUrl
    ? rebaseFluxerCdnUrl(session.avatarUrl, cdnBase)
    : resolveUserAvatarUrl(session.userId, null);
  if (config && !session.avatarUrl) {
    const user = await fetchOAuthUser(config, session.accessToken).catch(() => null);
    if (user) avatarUrl = user.avatarUrl;
  }

  return Response.json({
    user: {
      id: session.userId,
      username: session.username,
      avatarUrl,
    },
  });
}
