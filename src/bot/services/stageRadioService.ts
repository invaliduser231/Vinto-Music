import type { LoggerLike } from '../../types/core.ts';

type RestLike = {
  getStageInstance: (channelId: string) => Promise<unknown>;
  createStageInstance: (body: { channel_id: string; topic: string }) => Promise<unknown>;
  modifyStageInstance: (channelId: string, body: { topic: string }) => Promise<unknown>;
};

type StageInstancePayload = {
  guild_id?: string | null;
  channel_id?: string | null;
  topic?: string | null;
};

type GatewayLike = {
  on: (event: string, listener: (payload: StageInstancePayload) => void) => unknown;
};

interface StageRadioServiceOptions {
  rest: RestLike;
  logger?: LoggerLike | undefined;
  isEnabled: (guildId: string) => Promise<boolean>;
  canModerate: (guildId: string, channelId: string) => Promise<boolean | null>;
  initialTopic: (guildId: string, channelId: string) => Promise<string>;
  topicIntervalMs?: number;
}

type RadioStage = {
  topic: string;
  lastSetAt: number;
  pending: string | null;
  timer: ReturnType<typeof setTimeout> | null;
};

export const STAGE_TOPIC_MAX_LENGTH = 120;
const TOPIC_INTERVAL_MS = 6_500;

export function stageTopicFor(title: unknown): string | null {
  const topic = String(title ?? '').replace(/\s+/g, ' ').trim();
  if (!topic) return null;
  return topic.length > STAGE_TOPIC_MAX_LENGTH ? `${topic.slice(0, STAGE_TOPIC_MAX_LENGTH - 3).trimEnd()}...` : topic;
}

function keyOf(guildId: string, channelId: string): string {
  return `${guildId}:${channelId}`;
}

function errorDetails(err: unknown): { status: number | null; code: string | null } {
  const record = err && typeof err === 'object'
    ? err as { status?: unknown; code?: unknown; details?: { code?: unknown } | null }
    : null;
  const status = Number(record?.status);
  const code = String(record?.code ?? record?.details?.code ?? '').trim();
  return { status: Number.isFinite(status) ? status : null, code: code || null };
}

export class StageRadioService {
  rest: RestLike;
  logger: LoggerLike | undefined;
  isEnabled: StageRadioServiceOptions['isEnabled'];
  canModerate: StageRadioServiceOptions['canModerate'];
  initialTopic: StageRadioServiceOptions['initialTopic'];
  topicIntervalMs: number;
  stages: Map<string, RadioStage>;
  owned: Map<string, string>;

  constructor(options: StageRadioServiceOptions) {
    this.rest = options.rest;
    this.logger = options.logger ?? undefined;
    this.isEnabled = options.isEnabled;
    this.canModerate = options.canModerate;
    this.initialTopic = options.initialTopic;
    this.topicIntervalMs = options.topicIntervalMs ?? TOPIC_INTERVAL_MS;
    this.stages = new Map();
    this.owned = new Map();
  }

  register(gateway: GatewayLike): void {
    gateway.on('STAGE_INSTANCE_UPDATE', (payload) => this.handleInstanceUpdate(payload));
    gateway.on('STAGE_INSTANCE_DELETE', (payload) => this.release(String(payload?.guild_id ?? ''), String(payload?.channel_id ?? '')));
  }

  startedByVinto(guildId: string, channelId: string): boolean {
    return this.owned.has(keyOf(guildId, channelId));
  }

  async ensureLive(guildId: string, channelId: string): Promise<boolean> {
    if (!guildId || !channelId) return false;
    if (!(await this.isEnabled(guildId).catch(() => false))) return false;
    if ((await this.canModerate(guildId, channelId).catch(() => null)) !== true) return false;

    let existing: unknown = null;
    try {
      existing = await this.rest.getStageInstance(channelId);
    } catch (err: unknown) {
      if (errorDetails(err).status !== 404) return false;
    }
    if (existing) {
      await this._adopt(guildId, channelId, existing);
      return false;
    }

    const topic = stageTopicFor(await this.initialTopic(guildId, channelId).catch(() => null)) ?? 'Vinto';
    try {
      await this.rest.createStageInstance({ channel_id: channelId, topic });
    } catch (err: unknown) {
      this.logger?.info?.('Could not start stage', { guildId, channelId, error: errorDetails(err).code ?? String(err) });
      return false;
    }

    this.stages.set(keyOf(guildId, channelId), { topic, lastSetAt: Date.now(), pending: null, timer: null });
    this.owned.set(keyOf(guildId, channelId), topic);
    this.logger?.info?.('Started stage', { guildId, channelId });
    return true;
  }

  async _adopt(guildId: string, channelId: string, instance: unknown): Promise<void> {
    const key = keyOf(guildId, channelId);
    const owned = this.owned.get(key);
    if (owned == null || this.stages.has(key)) return;
    const current = (instance as { topic?: unknown } | null)?.topic;
    if (current != null && String(current) !== owned) {
      this.owned.delete(key);
      return;
    }
    this.stages.set(key, { topic: owned, lastSetAt: 0, pending: null, timer: null });
    this.updateTopic(guildId, channelId, await this.initialTopic(guildId, channelId).catch(() => null));
  }

  updateTopic(guildId: string, channelId: string, title: unknown): void {
    const stage = this.stages.get(keyOf(guildId, channelId));
    const topic = stageTopicFor(title);
    if (!stage || !topic) return;
    if (topic === stage.topic && !stage.pending) return;

    stage.pending = topic;
    if (stage.timer) return;
    const wait = Math.max(0, stage.lastSetAt + this.topicIntervalMs - Date.now());
    stage.timer = setTimeout(() => {
      stage.timer = null;
      this._flushTopic(guildId, channelId).catch(() => null);
    }, wait);
    stage.timer.unref?.();
  }

  async _flushTopic(guildId: string, channelId: string): Promise<void> {
    const key = keyOf(guildId, channelId);
    const stage = this.stages.get(key);
    if (!stage?.pending) return;
    const topic = stage.pending;
    stage.pending = null;
    if (topic === stage.topic) return;

    stage.topic = topic;
    stage.lastSetAt = Date.now();
    this.owned.set(key, topic);
    try {
      await this.rest.modifyStageInstance(channelId, { topic });
    } catch (err: unknown) {
      const { status, code } = errorDetails(err);
      this.logger?.info?.('Could not update stage topic', { guildId, channelId, error: code ?? String(err) });
      if (status === 403 || status === 404) this.release(guildId, channelId);
    }
  }

  handleInstanceUpdate(payload: StageInstancePayload): void {
    const guildId = String(payload?.guild_id ?? '').trim();
    const channelId = String(payload?.channel_id ?? '').trim();
    const owned = this.owned.get(keyOf(guildId, channelId));
    if (owned == null || payload?.topic == null) return;
    if (String(payload.topic) === owned) return;
    this.logger?.info?.('Stage topic changed by someone else, leaving it alone', { guildId, channelId });
    this.release(guildId, channelId);
  }

  release(guildId: string, channelId: string): void {
    this.forget(guildId, channelId);
    this.owned.delete(keyOf(guildId, channelId));
  }

  forget(guildId: string, channelId: string): void {
    const key = keyOf(guildId, channelId);
    const stage = this.stages.get(key);
    if (stage?.timer) clearTimeout(stage.timer);
    this.stages.delete(key);
  }
}
