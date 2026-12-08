import { relativeTimestamp } from '../bot/fluxerMarkdown.ts';
import type { LoggerLike, MessagePayload } from '../types/core.ts';

export type StatusComponent = 'gateway' | 'nodelink' | 'database';

export type StatusSnapshot = {
  checks: Record<StatusComponent, boolean>;
  guilds: number | null;
  playing: number | null;
  listeners: number | null;
  shardsUp: number;
  shardCount: number;
  gatewayPingMs: number | null;
  loadAverage: number | null;
  cpuCount: number | null;
};

type StatusRest = {
  sendMessage: (channelId: string, payload: MessagePayload) => Promise<unknown>;
  editMessage: (channelId: string, messageId: string, payload: MessagePayload) => Promise<unknown>;
  listChannelMessages?: (channelId: string, options?: { limit?: number }) => Promise<unknown>;
  getChannel?: (channelId: string) => Promise<unknown>;
  crosspostMessage?: (channelId: string, messageId: string) => Promise<unknown>;
};

interface StatusChannelOptions {
  rest: StatusRest;
  channelId: string;
  collect: () => Promise<StatusSnapshot>;
  botUserId: () => string | null;
  intervalMs?: number;
  failuresBeforeOutage?: number;
  logger?: LoggerLike | undefined;
  now?: () => number;
}

const CARD_TITLE = 'Vinto status';
const COMPONENT_LABELS: Record<StatusComponent, string> = {
  gateway: 'Fluxer gateway',
  nodelink: 'Audio node',
  database: 'Database',
};
const GREEN = 0x3ba55d;
const RED = 0xed4245;
const NO_MENTIONS = { parse: [], users: [], roles: [], replied_user: false };
const ANNOUNCEMENT_CHANNEL_TYPE = 5;

function formatDuration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

function countOrDash(value: number | null): string {
  return value == null ? '-' : value.toLocaleString('en-US');
}

export function buildStatusCard(snapshot: StatusSnapshot, now: number): MessagePayload {
  const allUp = Object.values(snapshot.checks).every(Boolean);
  const componentLines = (Object.keys(COMPONENT_LABELS) as StatusComponent[])
    .map((component) => `${COMPONENT_LABELS[component]}: ${snapshot.checks[component] ? 'up' : 'down'}`);
  const load = snapshot.loadAverage != null && snapshot.cpuCount
    ? `${Math.round((snapshot.loadAverage / snapshot.cpuCount) * 100)}%`
    : '-';

  return {
    embeds: [{
      title: CARD_TITLE,
      description: allUp ? 'Everything is running.' : 'Something is down, see below.',
      color: allUp ? GREEN : RED,
      timestamp: new Date(now).toISOString(),
      fields: [
        { name: 'Communities', value: countOrDash(snapshot.guilds), inline: true },
        { name: 'Playing now', value: countOrDash(snapshot.playing), inline: true },
        { name: 'Listeners', value: countOrDash(snapshot.listeners), inline: true },
        { name: 'Shards', value: `${snapshot.shardsUp}/${snapshot.shardCount}`, inline: true },
        { name: 'Gateway ping', value: snapshot.gatewayPingMs == null ? '-' : `${snapshot.gatewayPingMs} ms`, inline: true },
        { name: 'Server load', value: load, inline: true },
        { name: 'Components', value: componentLines.join('\n') },
      ],
    }],
    allowed_mentions: NO_MENTIONS,
  };
}

export class StatusChannelService {
  rest: StatusRest;
  channelId: string;
  collect: StatusChannelOptions['collect'];
  botUserId: StatusChannelOptions['botUserId'];
  intervalMs: number;
  failuresBeforeOutage: number;
  logger: LoggerLike | undefined;
  now: () => number;
  messageId: string | null;
  failures: Map<StatusComponent, number>;
  downSince: Map<StatusComponent, number>;
  handle: ReturnType<typeof setInterval> | null;
  running: boolean;
  announcement: boolean | null;

  constructor(options: StatusChannelOptions) {
    this.rest = options.rest;
    this.channelId = options.channelId;
    this.collect = options.collect;
    this.botUserId = options.botUserId;
    this.intervalMs = options.intervalMs ?? 60_000;
    this.failuresBeforeOutage = Math.max(1, options.failuresBeforeOutage ?? 2);
    this.logger = options.logger ?? undefined;
    this.now = options.now ?? Date.now;
    this.messageId = null;
    this.failures = new Map();
    this.downSince = new Map();
    this.handle = null;
    this.running = false;
    this.announcement = null;
  }

  start(): void {
    if (this.handle) return;
    this.handle = setInterval(() => {
      this.tick().catch((err: unknown) => this._warn(err));
    }, this.intervalMs);
    this.handle.unref?.();
    this.tick().catch((err: unknown) => this._warn(err));
  }

  stop(): void {
    if (this.handle) clearInterval(this.handle);
    this.handle = null;
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const snapshot = await this.collect();
      await this._trackIncidents(snapshot);
      await this._publishCard(snapshot);
    } finally {
      this.running = false;
    }
  }

  async _trackIncidents(snapshot: StatusSnapshot): Promise<void> {
    const now = this.now();
    for (const component of Object.keys(COMPONENT_LABELS) as StatusComponent[]) {
      const label = COMPONENT_LABELS[component];
      if (snapshot.checks[component]) {
        this.failures.delete(component);
        const since = this.downSince.get(component);
        if (since == null) continue;
        this.downSince.delete(component);
        await this._post(`**Resolved:** ${label} is back after ${formatDuration(now - since)}.`);
        continue;
      }

      const failures = (this.failures.get(component) ?? 0) + 1;
      this.failures.set(component, failures);
      if (failures !== this.failuresBeforeOutage) continue;
      const since = now - (failures - 1) * this.intervalMs;
      this.downSince.set(component, since);
      await this._post(`**Outage:** ${label} is not responding since ${relativeTimestamp(since)}. Playback may stop or fail to start.`);
    }
  }

  async _publishCard(snapshot: StatusSnapshot): Promise<void> {
    const payload = buildStatusCard(snapshot, this.now());
    if (!this.messageId) this.messageId = await this._findExistingCard();
    if (this.messageId) {
      const edited = await this.rest.editMessage(this.channelId, this.messageId, payload).catch(() => null);
      if (edited) return;
      this.messageId = null;
    }
    const sent = await this.rest.sendMessage(this.channelId, payload);
    this.messageId = String((sent as { id?: unknown } | null)?.id ?? '').trim() || null;
  }

  async _findExistingCard(): Promise<string | null> {
    const botUserId = this.botUserId();
    if (!botUserId || !this.rest.listChannelMessages) return null;
    const messages = await this.rest.listChannelMessages(this.channelId, { limit: 50 }).catch(() => null);
    if (!Array.isArray(messages)) return null;
    const card = messages.find((message) => {
      const record = message as { author?: { id?: unknown }; embeds?: Array<{ title?: unknown }> };
      return String(record.author?.id ?? '') === botUserId && record.embeds?.[0]?.title === CARD_TITLE;
    }) as { id?: unknown } | undefined;
    return card?.id ? String(card.id) : null;
  }

  async _isAnnouncementChannel(): Promise<boolean> {
    if (this.announcement != null) return this.announcement;
    if (!this.rest.getChannel || !this.rest.crosspostMessage) return false;
    const channel = await this.rest.getChannel(this.channelId).catch(() => null) as { type?: unknown } | null;
    if (!channel) return false;
    this.announcement = Number(channel.type) === ANNOUNCEMENT_CHANNEL_TYPE;
    return this.announcement;
  }

  async _post(content: string): Promise<void> {
    const sent = await this.rest.sendMessage(this.channelId, { content, allowed_mentions: NO_MENTIONS })
      .catch((err: unknown) => {
        this._warn(err);
        return null;
      });
    const messageId = String((sent as { id?: unknown } | null)?.id ?? '').trim();
    if (!messageId || !(await this._isAnnouncementChannel())) return;
    await this.rest.crosspostMessage?.(this.channelId, messageId).catch((err: unknown) => this._warn(err));
  }

  _warn(err: unknown): void {
    this.logger?.warn?.('Status channel update failed', { error: err instanceof Error ? err.message : String(err) });
  }
}
