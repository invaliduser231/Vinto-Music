import { getPublicStatsSource } from '@/lib/public-stats';

const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, OPTIONS',
};

export async function GET() {
  const stats = await getPublicStatsSource()?.get() ?? null;
  if (!stats) {
    return Response.json({ error: 'stats unavailable' }, {
      status: 503,
      headers: { ...CORS_HEADERS, 'cache-control': 'no-store' },
    });
  }
  return Response.json(stats, {
    headers: { ...CORS_HEADERS, 'cache-control': 'public, max-age=60' },
  });
}

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}
