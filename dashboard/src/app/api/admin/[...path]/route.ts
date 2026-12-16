import { NextResponse, type NextRequest } from 'next/server';
import { resolveAdmin } from '@/lib/admin-access';
import { adminPreviewResponse } from '@/lib/admin-preview';
import { readBotApiConfig } from '@/lib/bot-api';
import { getShardDirectory } from '@/lib/shard-directory';

type RouteContext = { params: Promise<{ path: string[] }> };

const READ_ROUTES = new Set(['overview', 'growth', 'guilds', 'guild', 'commands', 'playback', 'users', 'stability', 'system', 'live', 'audit', 'state']);
const BROADCAST_ACTIONS = new Set(['announce', 'maintenance']);
const GUILD_ACTIONS = new Set(['session_stop', 'session_skip', 'session_pause', 'session_resume', 'guild_leave', 'guild_block']);
const NO_STORE = { 'cache-control': 'no-store' };

async function callShard(baseUrl: string, route: string, init: { method: string; search?: string; body?: string; userId: string; secret: string }) {
  const target = new URL(`/api/v1/admin/${route}`, baseUrl);
  if (init.search) target.search = init.search;
  const response = await fetch(target, {
    method: init.method,
    headers: {
      authorization: `Bearer ${init.secret}`,
      'x-user-id': init.userId,
      ...(init.body ? { 'content-type': 'application/json' } : {}),
    },
    ...(init.body ? { body: init.body } : {}),
    cache: 'no-store',
    signal: AbortSignal.timeout(20_000),
  });
  const payload = await response.json().catch(() => null) as unknown;
  return { status: response.status, payload };
}

async function routeFor(context: RouteContext): Promise<string> {
  const { path } = await context.params;
  return (path ?? []).map((segment) => String(segment).trim()).filter(Boolean).join('/');
}

export async function GET(req: NextRequest, context: RouteContext) {
  const admin = await resolveAdmin();
  if (!admin) return NextResponse.json({ error: 'not found' }, { status: 404 });
  const route = await routeFor(context);
  if (!READ_ROUTES.has(route)) return NextResponse.json({ error: 'not found' }, { status: 404 });

  if (admin.preview) {
    return NextResponse.json(adminPreviewResponse(route, req.nextUrl.searchParams), { headers: NO_STORE });
  }

  const config = readBotApiConfig();
  const directory = getShardDirectory();
  if (!config || !directory) return NextResponse.json({ error: 'dashboard api not configured' }, { status: 503 });
  const init = { method: 'GET', search: req.nextUrl.search, userId: admin.userId, secret: config.secret };

  if (route === 'live') {
    const urls = await directory.allUrls();
    const results = await Promise.allSettled(urls.map((url) => callShard(url, 'live', init)));
    const shards: unknown[] = [];
    const sessions: unknown[] = [];
    let unreachable = 0;
    for (const result of results) {
      const payload = result.status === 'fulfilled' && result.value.status === 200
        ? result.value.payload as { shard?: { shardId?: number }; sessions?: unknown[] } | null
        : null;
      if (!payload?.shard) {
        unreachable += 1;
        continue;
      }
      shards.push(payload.shard);
      for (const session of payload.sessions ?? []) sessions.push({ shardId: payload.shard.shardId ?? 0, ...(session as object) });
    }
    return NextResponse.json({ shards, sessions, unreachable }, { headers: NO_STORE });
  }

  try {
    const { status, payload } = await callShard(directory.bootstrap, route, init);
    return NextResponse.json(payload ?? { error: 'bot api error' }, { status, headers: NO_STORE });
  } catch {
    return NextResponse.json({ error: 'bot api unreachable' }, { status: 502 });
  }
}

export async function POST(req: NextRequest, context: RouteContext) {
  const admin = await resolveAdmin();
  if (!admin) return NextResponse.json({ error: 'not found' }, { status: 404 });
  const route = await routeFor(context);
  if (route !== 'action') return NextResponse.json({ error: 'not found' }, { status: 404 });

  const raw = await req.text();
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: 'invalid body' }, { status: 400 });
  }
  const action = String(body.action ?? '');

  if (admin.preview) {
    return NextResponse.json({ ok: true, preview: true, action }, { headers: NO_STORE });
  }

  const config = readBotApiConfig();
  const directory = getShardDirectory();
  if (!config || !directory) return NextResponse.json({ error: 'dashboard api not configured' }, { status: 503 });
  const init = { method: 'POST', body: JSON.stringify(body), userId: admin.userId, secret: config.secret };

  try {
    if (BROADCAST_ACTIONS.has(action)) {
      const urls = await directory.allUrls();
      const results = await Promise.allSettled(urls.map((url) => callShard(url, 'action', init)));
      const payloads = results.map((result) => (result.status === 'fulfilled' ? result.value.payload : { error: 'unreachable' }));
      const ok = results.every((result) => result.status === 'fulfilled' && result.value.status === 200);
      return NextResponse.json({ ok, shards: payloads }, { status: ok ? 200 : 207, headers: NO_STORE });
    }
    const target = GUILD_ACTIONS.has(action)
      ? await directory.urlForGuild(String(body.guildId ?? ''))
      : directory.bootstrap;
    if (!target) return NextResponse.json({ error: 'shard unavailable' }, { status: 503 });
    const { status, payload } = await callShard(target, 'action', init);
    return NextResponse.json(payload ?? { error: 'bot api error' }, { status, headers: NO_STORE });
  } catch {
    return NextResponse.json({ error: 'bot api unreachable' }, { status: 502 });
  }
}
