import { buildBotInviteUrl } from '@/lib/fluxer-oauth';
import { readOAuthConfig } from '@/lib/oauth-config';

export async function GET() {
  const config = readOAuthConfig();
  if (!config) {
    return Response.json({ error: 'oauth not configured' }, { status: 503 });
  }
  return Response.redirect(await buildBotInviteUrl(config));
}
