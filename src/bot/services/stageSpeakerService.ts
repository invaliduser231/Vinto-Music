import type { LoggerLike } from '../../types/core.ts';

type StageVoiceState = {
  guild_id?: string | null;
  user_id?: string | null;
  channel_id?: string | null;
  connection_id?: string | null;
  suppress?: boolean | null;
  self_mute?: boolean | null;
  request_to_speak_timestamp?: string | null;
};

type StageServerUpdate = {
  guild_id?: string | null;
  channel_id?: string | null;
  connection_id?: string | null;
  endpoint?: string | null;
  room?: string | null;
  shard?: number | null;
  listener_count?: number | null;
  speaker_count?: number | null;
};

type GatewayLike = {
  on: (event: string, listener: (payload: StageVoiceState & StageServerUpdate) => void) => unknown;
  off?: (event: string, listener: (payload: StageVoiceState & StageServerUpdate) => void) => unknown;
};

type RestLike = {
  modifyCurrentVoiceState: (
    guildId: string,
    body: { channel_id: string; suppress?: boolean; request_to_speak_timestamp?: string | null },
  ) => Promise<unknown>;
};

interface StageSpeakerServiceOptions {
  rest: RestLike;
  botUserId?: string | null;
  onNeedsSpeaker?: (guildId: string, channelId: string) => Promise<void> | void;
  onStageChannel?: (guildId: string, channelId: string, active: boolean) => void;
  beforePromote?: (guildId: string, channelId: string) => Promise<boolean>;
  logger?: LoggerLike | undefined;
}

export type StageRole = 'speaker' | 'invited' | 'raised' | 'audience' | 'none';

const UNKNOWN_STATE_GRACE_MS = 3_000;
const STAGE_PROMOTION_TIMEOUT_MS = 60_000;
const PROMOTION_ECHO_TIMEOUT_MS = 3_000;

type SpeakerWaiter = { settle: (value: boolean | 'promoted') => void };

export function stageRoleOf(state: StageVoiceState | null | undefined): StageRole {
  if (!state?.channel_id) return 'none';
  const raised = Boolean(state.request_to_speak_timestamp);
  if (state.suppress === true) return raised ? 'raised' : 'audience';
  return raised ? 'invited' : 'speaker';
}

function keyOf(guildId: string, channelId: string): string {
  return `${guildId}:${channelId}`;
}

export class StageSpeakerService {
  rest: RestLike;
  botUserId: string | null;
  onNeedsSpeaker: StageSpeakerServiceOptions['onNeedsSpeaker'];
  onStageChannel: StageSpeakerServiceOptions['onStageChannel'];
  beforePromote: StageSpeakerServiceOptions['beforePromote'];
  logger: LoggerLike | undefined;

  private handled: Set<string>;
  private latest: Map<string, StageRole>;
  private connections: Map<string, string>;
  private stageKeys: Set<string>;
  private waiters: Map<string, Set<SpeakerWaiter>>;
  promotionEchoTimeoutMs: number;
  private gateway: GatewayLike | null;
  private listeners: Array<[string, (payload: StageVoiceState & StageServerUpdate) => void]>;

  constructor(options: StageSpeakerServiceOptions) {
    this.rest = options.rest;
    this.botUserId = options.botUserId ? String(options.botUserId) : null;
    this.onNeedsSpeaker = options.onNeedsSpeaker;
    this.onStageChannel = options.onStageChannel;
    this.beforePromote = options.beforePromote;
    this.logger = options.logger ?? undefined;
    this.handled = new Set();
    this.latest = new Map();
    this.connections = new Map();
    this.stageKeys = new Set();
    this.waiters = new Map();
    this.promotionEchoTimeoutMs = PROMOTION_ECHO_TIMEOUT_MS;
    this.gateway = null;
    this.listeners = [];
  }

  setBotUserId(botUserId: string | null): void {
    this.botUserId = botUserId ? String(botUserId) : null;
  }

  register(gateway: GatewayLike): void {
    if (this.gateway) return;
    this.gateway = gateway;
    this.listeners = [
      ['VOICE_STATE_UPDATE', (payload) => {
        this.handleVoiceState(payload).catch((err: unknown) => {
          this.logger?.warn?.('Stage speaker handling failed', {
            guildId: payload?.guild_id ?? null,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }],
      ['VOICE_SERVER_UPDATE', (payload) => this.logStageGrant(payload)],
      ['STAGE_COUNTS_UPDATE', (payload) => this.logStageCounts(payload)],
    ];
    for (const [event, listener] of this.listeners) gateway.on(event, listener);
  }

  stop(): void {
    for (const [event, listener] of this.listeners) this.gateway?.off?.(event, listener);
    this.listeners = [];
    this.gateway = null;
    this.handled.clear();
    this.latest.clear();
    this.connections.clear();
    this.stageKeys.clear();
    for (const waiters of this.waiters.values()) {
      for (const waiter of waiters) waiter.settle(false);
    }
    this.waiters.clear();
  }

  hasStageInGuild(guildId: string): boolean {
    for (const key of this.stageKeys) {
      if (key.startsWith(`${guildId}:`)) return true;
    }
    return false;
  }

  logStageGrant(payload: StageServerUpdate): void {
    const guildId = String(payload?.guild_id ?? '').trim();
    if (!guildId || !this.hasStageInGuild(guildId)) return;
    this.logger?.info?.('Stage voice grant', {
      guildId,
      channelId: payload.channel_id ?? null,
      connectionId: payload.connection_id ?? null,
      endpoint: payload.endpoint ?? null,
      room: payload.room ?? null,
      shard: payload.shard ?? null,
    });
  }

  logStageCounts(payload: StageServerUpdate): void {
    const guildId = String(payload?.guild_id ?? '').trim();
    if (!guildId || !this.hasStageInGuild(guildId)) return;
    this.logger?.info?.('Stage counts', {
      guildId,
      channelId: payload.channel_id ?? null,
      listeners: payload.listener_count ?? null,
      speakers: payload.speaker_count ?? null,
    });
  }

  async waitUntilSpeaker(
    guildId: string,
    channelId: string,
    options: { graceMs?: number; timeoutMs?: number } = {},
  ): Promise<boolean | 'promoted'> {
    const graceMs = options.graceMs ?? UNKNOWN_STATE_GRACE_MS;
    const timeoutMs = options.timeoutMs ?? STAGE_PROMOTION_TIMEOUT_MS;
    const key = keyOf(guildId, channelId);
    const known = this.latest.get(key);
    if (known === 'speaker') return true;

    return new Promise<boolean | 'promoted'>((resolve) => {
      const started = Date.now();
      let timer: NodeJS.Timeout | null = null;
      const waiters = this.waiters.get(key) ?? new Set<SpeakerWaiter>();
      this.waiters.set(key, waiters);

      const waiter: SpeakerWaiter = {
        settle: (value: boolean | 'promoted') => {
          if (timer) clearTimeout(timer);
          waiters.delete(waiter);
          if (!waiters.size) this.waiters.delete(key);
          resolve(value);
        },
      };
      waiters.add(waiter);
      if (known === 'audience') void this._promote(guildId, channelId);

      const check = () => {
        const role = this.latest.get(key);
        if (!role || role === 'speaker') {
          waiter.settle(true);
          return;
        }
        const remaining = timeoutMs - (Date.now() - started);
        if (remaining <= 0) {
          waiter.settle(false);
          return;
        }
        timer = setTimeout(() => waiter.settle(false), remaining);
      };

      if (known) {
        check();
        return;
      }
      timer = setTimeout(check, graceMs);
    });
  }

  _recordState(key: string, role: StageRole): void {
    const previous = this.latest.get(key);
    if (role === 'none') this.latest.delete(key);
    else this.latest.set(key, role);
    if (role !== 'speaker') return;
    const promoted = previous !== undefined && previous !== 'speaker';
    for (const waiter of [...(this.waiters.get(key) ?? [])]) waiter.settle(promoted ? 'promoted' : true);
  }

  async _waitForSpeakerEcho(key: string): Promise<boolean> {
    for (let waited = 0; waited < this.promotionEchoTimeoutMs; waited += 50) {
      if (this.latest.get(key) === 'speaker') return true;
      if (!this.latest.has(key)) return false;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return this.latest.get(key) === 'speaker';
  }

  _markStage(guildId: string, channelId: string, active: boolean): void {
    const key = keyOf(guildId, channelId);
    if (active === this.stageKeys.has(key)) return;
    if (active) this.stageKeys.add(key);
    else this.stageKeys.delete(key);
    this.onStageChannel?.(guildId, channelId, active);
  }

  _resolveLeftChannel(guildId: string, connectionId: string): string | null {
    const fromConnection = connectionId ? this.connections.get(connectionId) : null;
    if (fromConnection) return fromConnection;
    const tracked = [...this.latest.keys()].filter((key) => key.startsWith(`${guildId}:`));
    return tracked.length === 1 ? tracked[0]!.slice(guildId.length + 1) : null;
  }

  async handleVoiceState(state: StageVoiceState): Promise<void> {
    const guildId = String(state?.guild_id ?? '').trim();
    const userId = String(state?.user_id ?? '').trim();
    if (!guildId || !userId || !this.botUserId || userId !== this.botUserId) return;

    const connectionId = String(state.connection_id ?? '').trim();
    const role = stageRoleOf(state);

    if (role === 'none') {
      const left = this._resolveLeftChannel(guildId, connectionId);
      if (connectionId) this.connections.delete(connectionId);
      if (!left) return;
      const key = keyOf(guildId, left);
      if (this.stageKeys.has(key)) this.logger?.info?.('Own stage voice state', { guildId, channelId: left, role });
      this._recordState(key, 'none');
      this.handled.delete(key);
      this._markStage(guildId, left, false);
      return;
    }

    const channelId = String(state.channel_id ?? '').trim();
    const key = keyOf(guildId, channelId);
    if (connectionId) {
      const previousChannel = this.connections.get(connectionId);
      if (previousChannel && previousChannel !== channelId) {
        const previousKey = keyOf(guildId, previousChannel);
        this._recordState(previousKey, 'none');
        this.handled.delete(previousKey);
        this._markStage(guildId, previousChannel, false);
      }
      this.connections.set(connectionId, channelId);
    }

    if (role !== 'speaker') this._markStage(guildId, channelId, true);
    if (this.stageKeys.has(key)) {
      this.logger?.info?.('Own stage voice state', {
        guildId,
        channelId,
        role,
        connectionId: connectionId || null,
        selfMute: state.self_mute ?? null,
      });
    }
    this._recordState(key, role);

    if (role === 'invited') {
      await this.rest.modifyCurrentVoiceState(guildId, { channel_id: channelId, request_to_speak_timestamp: null });
      this.logger?.info?.('Accepted stage speaker invite', { guildId, channelId });
      return;
    }

    if (role === 'audience' && this.waiters.has(key)) await this._promote(guildId, channelId);
  }

  async _promote(guildId: string, channelId: string): Promise<void> {
    const key = keyOf(guildId, channelId);
    if (this.handled.has(key)) return;
    this.handled.add(key);

    if (await this.beforePromote?.(guildId, channelId).catch(() => false)) {
      if (await this._waitForSpeakerEcho(key)) {
        this.logger?.info?.('Started the stage and became speaker', { guildId, channelId });
        return;
      }
    }

    try {
      await this.rest.modifyCurrentVoiceState(guildId, { channel_id: channelId, suppress: false });
      if (await this._waitForSpeakerEcho(key)) {
        this.logger?.info?.('Became stage speaker', { guildId, channelId });
        return;
      }
      this.logger?.info?.('Stage ignored the speaker request, raising hand', { guildId, channelId });
    } catch (err: unknown) {
      if (errorCode(err) === 'CHANNEL_MUST_BE_STAGE') {
        this._markStage(guildId, channelId, false);
        return;
      }
      this.logger?.info?.('Could not become stage speaker, raising hand', {
        guildId,
        channelId,
        error: errorCode(err) ?? (err instanceof Error ? err.message : String(err)),
      });
    }

    await this.rest.modifyCurrentVoiceState(guildId, {
      channel_id: channelId,
      request_to_speak_timestamp: new Date().toISOString(),
    }).catch((err: unknown) => {
      this.logger?.info?.('Could not raise hand on stage', {
        guildId,
        channelId,
        error: errorCode(err) ?? (err instanceof Error ? err.message : String(err)),
      });
    });

    await this.onNeedsSpeaker?.(guildId, channelId);
  }
}

function errorCode(err: unknown): string | null {
  const record = err && typeof err === 'object' ? err as { code?: unknown; details?: { code?: unknown } | null } : null;
  const code = String(record?.code ?? record?.details?.code ?? '').trim();
  return code || null;
}
