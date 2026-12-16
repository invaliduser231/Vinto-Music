import type http from 'node:http';
import type { LoggerLike } from '../../types/core.ts';
import { AdminControls } from './adminControls.ts';
import { clampDays, isSnowflake, num, type CollectionSource } from './adminShared.ts';
import { growth, overview } from './growthQueries.ts';
import { guildDetail, listGuilds } from './guildQueries.ts';
import { commandStats, playbackStats, stabilityStats, systemSamples, userStats } from './activityQueries.ts';

type PlayerLike = {
  currentTrack?: unknown;
  pendingTracks?: unknown[];
  playing?: boolean;
  paused?: boolean;
  volumePercent?: number;
  loopMode?: string;
  skip?: (reason?: never) => boolean;
  pause?: () => boolean;
  resume?: () => boolean;
};

type SessionLike = {
  guildId: string;
  createdAt?: number;
  textChannelId?: string | null;
  targetVoiceChannelId?: string | null;
  settings?: { stayInVoiceEnabled?: boolean } | null;
  connection?: { channelId?: string | null; connected?: boolean; lastEndpoint?: string | null } | null;
  player?: PlayerLike | null;
};

export interface AdminApiOptions {
  collection: CollectionSource;
  controls: AdminControls;
  adminUserIds: readonly string[];
  shardId: number;
  shardCount: number;
  version: string | null;
  startedAt: number;
  sessions: {
    sessions: Map<string, SessionLike>;
    destroy: (guildId: string, reason?: string) => Promise<boolean>;
  };
  guilds: {
    guildName: (guildId: unknown) => string | null;
    channelName: (channelId: unknown) => string | null;
    guildCount: () => number;
  };
  usersInChannel: (guildId: string, channelId: string) => string[];
  botUserId: () => string | null;
  rest: {
    request: (method: string, path: string, options?: Record<string, unknown>) => Promise<unknown>;
    sendMessage: (channelId: string, payload: string) => Promise<unknown>;
  };
  logger?: LoggerLike | null | undefined;
}

const MAX_BODY_BYTES = 64 * 1024;

function send(res: http.ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload));
}

async function readBody(req: http.IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buffer.length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(buffer);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function trackSummary(track: unknown) {
  if (!track || typeof track !== 'object') return null;
  const typed = track as Record<string, unknown>;
  return {
    title: typed.title ?? null,
    artist: typed.artist ?? typed.author ?? null,
    source: typed.source ?? null,
    url: typed.url ?? null,
    duration: typed.duration ?? null,
  };
}

export class AdminApi {
  options: AdminApiOptions;
  admins: Set<string>;

  constructor(options: AdminApiOptions) {
    this.options = options;
    this.admins = new Set(options.adminUserIds);
  }

  get controls(): AdminControls {
    return this.options.controls;
  }

  isAdmin(userId: unknown): boolean {
    return this.admins.has(String(userId ?? '').trim());
  }

  async handle(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
    const adminId = String(req.headers['x-user-id'] ?? '').trim();
    if (!this.isAdmin(adminId)) {
      send(res, 403, { error: 'forbidden' });
      return;
    }
    const route = url.pathname.replace(/^\/api\/v1\/admin\/?/, '');
    try {
      if (req.method === 'POST' && route === 'action') {
        await this._action(req, res, adminId);
        return;
      }
      if (req.method !== 'GET') {
        send(res, 405, { error: 'method not allowed' });
        return;
      }
      const payload = await this._read(route, url.searchParams);
      if (payload === undefined) {
        send(res, 404, { error: 'not found' });
        return;
      }
      send(res, 200, payload);
    } catch (err) {
      this.options.logger?.warn?.('Admin request failed', { route, error: err instanceof Error ? err.message : String(err) });
      send(res, 500, { error: 'admin request failed' });
    }
  }

  async _read(route: string, params: URLSearchParams): Promise<unknown> {
    const { collection } = this.options;
    const days = clampDays(params.get('days'));
    const blocked = (guildId: string) => this.controls.isGuildBlocked(guildId);
    switch (route) {
      case 'overview': return overview(collection, days);
      case 'growth': return growth(collection, days);
      case 'guilds':
        return listGuilds(collection, {
          q: params.get('q'),
          status: params.get('status'),
          sort: params.get('sort'),
          days,
          limit: num(params.get('limit')) || 50,
          offset: num(params.get('offset')),
        }, blocked);
      case 'guild': {
        const guildId = String(params.get('guildId') ?? '').trim();
        if (!isSnowflake(guildId)) return { error: 'invalid guild id' };
        return guildDetail(collection, guildId, days, blocked);
      }
      case 'commands': return commandStats(collection, days);
      case 'playback': return playbackStats(collection, days);
      case 'users': return userStats(collection, days);
      case 'stability': return stabilityStats(collection, days);
      case 'system': return systemSamples(collection, clampDays(params.get('hours'), 24, 24 * 14));
      case 'live': return this._live();
      case 'audit': return { entries: await this.controls.listAudit(num(params.get('limit')) || 200) };
      case 'state':
        await this.controls.refresh();
        return { maintenance: this.controls.maintenance, blocks: await this.controls.listBlocks() };
      default: return undefined;
    }
  }

  _live() {
    const { sessions, guilds, shardId, shardCount, version, startedAt } = this.options;
    const botUserId = this.options.botUserId();
    const memory = process.memoryUsage();
    const list = [...sessions.sessions.values()].map((session) => {
      const channelId = String(session.connection?.channelId ?? session.targetVoiceChannelId ?? '') || null;
      const listeners = channelId
        ? this.options.usersInChannel(session.guildId, channelId).filter((userId) => String(userId) !== botUserId).length
        : 0;
      const player = session.player ?? null;
      return {
        guildId: session.guildId,
        guildName: guilds.guildName(session.guildId),
        channelId,
        channelName: channelId ? guilds.channelName(channelId) : null,
        connected: Boolean(session.connection?.connected),
        endpoint: session.connection?.lastEndpoint ?? null,
        listeners,
        playing: Boolean(player?.playing),
        paused: Boolean(player?.paused),
        track: trackSummary(player?.currentTrack),
        queue: Array.isArray(player?.pendingTracks) ? player.pendingTracks.length : 0,
        volume: player?.volumePercent ?? null,
        loop: player?.loopMode ?? null,
        stayInVoice: Boolean(session.settings?.stayInVoiceEnabled),
        startedAt: session.createdAt ? new Date(session.createdAt) : null,
      };
    });
    return {
      shard: {
        shardId,
        shardCount,
        version,
        startedAt: new Date(startedAt),
        guilds: guilds.guildCount(),
        rssMb: Math.round(memory.rss / 1_048_576),
        heapMb: Math.round(memory.heapUsed / 1_048_576),
      },
      sessions: list,
    };
  }

  async _action(req: http.IncomingMessage, res: http.ServerResponse, adminId: string): Promise<void> {
    const body = await readBody(req);
    if (!body) {
      send(res, 400, { error: 'invalid body' });
      return;
    }
    const action = String(body.action ?? '').trim();
    const guildId = String(body.guildId ?? '').trim();
    const userId = String(body.userId ?? '').trim();
    const reason = String(body.reason ?? '').trim().slice(0, 300) || null;
    const target = guildId || userId || null;
    try {
      const result = await this._runAction(action, { guildId, userId, reason, body, adminId });
      if (!result) {
        send(res, 400, { error: 'unknown action' });
        return;
      }
      await this.controls.audit(adminId, action, target, { reason, ...result }, true);
      send(res, 200, { ok: true, ...result });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await this.controls.audit(adminId, action, target, { reason, error: message }, false);
      send(res, 400, { error: message });
    }
  }

  _session(guildId: string): SessionLike {
    if (!isSnowflake(guildId)) throw new Error('invalid guild id');
    const session = [...this.options.sessions.sessions.values()].find((entry) => entry.guildId === guildId);
    if (!session) throw new Error('no active session on this shard');
    return session;
  }

  async _leaveGuild(guildId: string): Promise<void> {
    await this.options.sessions.destroy(guildId, 'admin').catch(() => false);
    await this.options.rest.request('DELETE', `/users/@me/guilds/${guildId}`);
  }

  async _runAction(
    action: string,
    input: { guildId: string; userId: string; reason: string | null; body: Record<string, unknown>; adminId: string },
  ): Promise<Record<string, unknown> | null> {
    const { guildId, userId, reason, body, adminId } = input;
    switch (action) {
      case 'session_stop': {
        this._session(guildId);
        return { stopped: await this.options.sessions.destroy(guildId, 'admin') };
      }
      case 'session_skip':
        return { skipped: Boolean(this._session(guildId).player?.skip?.()) };
      case 'session_pause':
        return { paused: Boolean(this._session(guildId).player?.pause?.()) };
      case 'session_resume':
        return { resumed: Boolean(this._session(guildId).player?.resume?.()) };
      case 'guild_leave': {
        if (!isSnowflake(guildId)) throw new Error('invalid guild id');
        await this._leaveGuild(guildId);
        return { left: true };
      }
      case 'guild_block': {
        if (!isSnowflake(guildId)) throw new Error('invalid guild id');
        await this.controls.setBlocked('guild', guildId, true, adminId, reason, this.options.guilds.guildName(guildId));
        const leave = body.leave !== false;
        if (leave) await this._leaveGuild(guildId).catch(() => null);
        return { blocked: true, left: leave };
      }
      case 'guild_unblock':
        await this.controls.setBlocked('guild', guildId, false, adminId);
        return { blocked: false };
      case 'user_block':
        await this.controls.setBlocked('user', userId, true, adminId, reason);
        return { blocked: true };
      case 'user_unblock':
        await this.controls.setBlocked('user', userId, false, adminId);
        return { blocked: false };
      case 'maintenance': {
        const state = await this.controls.setMaintenance(body.enabled === true, typeof body.message === 'string' ? body.message : null, adminId);
        return { maintenance: state };
      }
      case 'announce': {
        const message = String(body.message ?? '').trim().slice(0, 1_800);
        if (!message) throw new Error('message is empty');
        const channels = new Set<string>();
        for (const session of this.options.sessions.sessions.values()) {
          if (session.textChannelId) channels.add(session.textChannelId);
        }
        const results = await Promise.allSettled([...channels].map((channelId) => this.options.rest.sendMessage(channelId, message)));
        return { sent: results.filter((result) => result.status === 'fulfilled').length, failed: results.filter((result) => result.status === 'rejected').length };
      }
      default:
        return null;
    }
  }
}
