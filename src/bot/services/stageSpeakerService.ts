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
  logger?: LoggerLike | undefined;
}

export type StageRole = 'speaker' | 'invited' | 'raised' | 'audience' | 'none';

const UNKNOWN_STATE_GRACE_MS = 3_000;
const STAGE_PROMOTION_TIMEOUT_MS = 60_000;

type SpeakerWaiter = { channelId: string; settle: (value: boolean) => void };

export function stageRoleOf(state: StageVoiceState | null | undefined): StageRole {
  if (!state?.channel_id) return 'none';
  const raised = Boolean(state.request_to_speak_timestamp);
  if (state.suppress === true) return raised ? 'raised' : 'audience';
  return raised ? 'invited' : 'speaker';
}

export class StageSpeakerService {
  rest: RestLike;
  botUserId: string | null;
  onNeedsSpeaker: StageSpeakerServiceOptions['onNeedsSpeaker'];
  logger: LoggerLike | undefined;

  private handled: Map<string, string>;
  private latest: Map<string, { channelId: string; role: StageRole }>;
  private waiters: Map<string, Set<SpeakerWaiter>>;
  private gateway: GatewayLike | null;
  private listener: ((payload: StageVoiceState) => void) | null;
  private grantListener: ((payload: StageServerUpdate) => void) | null;
  private stageGuilds: Set<string>;

  constructor(options: StageSpeakerServiceOptions) {
    this.rest = options.rest;
    this.botUserId = options.botUserId ? String(options.botUserId) : null;
    this.onNeedsSpeaker = options.onNeedsSpeaker;
    this.logger = options.logger ?? undefined;
    this.handled = new Map();
    this.latest = new Map();
    this.waiters = new Map();
    this.gateway = null;
    this.listener = null;
    this.grantListener = null;
    this.stageGuilds = new Set();
  }

  setBotUserId(botUserId: string | null): void {
    this.botUserId = botUserId ? String(botUserId) : null;
  }

  register(gateway: GatewayLike): void {
    if (this.gateway) return;
    this.gateway = gateway;
    this.listener = (payload: StageVoiceState) => {
      this.handleVoiceState(payload).catch((err: unknown) => {
        this.logger?.warn?.('Stage speaker handling failed', {
          guildId: payload?.guild_id ?? null,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    };
    gateway.on('VOICE_STATE_UPDATE', this.listener);
    this.grantListener = (payload: StageServerUpdate) => this.logStageGrant(payload);
    gateway.on('VOICE_SERVER_UPDATE', this.grantListener);
  }

  logStageGrant(payload: StageServerUpdate): void {
    const guildId = String(payload?.guild_id ?? '').trim();
    if (!guildId || !this.stageGuilds.has(guildId)) return;
    this.logger?.info?.('Stage voice grant', {
      guildId,
      channelId: payload.channel_id ?? null,
      connectionId: payload.connection_id ?? null,
      endpoint: payload.endpoint ?? null,
      room: payload.room ?? null,
      shard: payload.shard ?? null,
    });
  }

  stop(): void {
    if (this.gateway && this.listener) this.gateway.off?.('VOICE_STATE_UPDATE', this.listener);
    if (this.gateway && this.grantListener) this.gateway.off?.('VOICE_SERVER_UPDATE', this.grantListener);
    this.grantListener = null;
    this.stageGuilds.clear();
    this.gateway = null;
    this.listener = null;
    this.handled.clear();
    this.latest.clear();
    for (const waiters of this.waiters.values()) {
      for (const waiter of waiters) waiter.settle(false);
    }
    this.waiters.clear();
  }

  async waitUntilSpeaker(
    guildId: string,
    channelId: string,
    options: { graceMs?: number; timeoutMs?: number } = {},
  ): Promise<boolean> {
    const graceMs = options.graceMs ?? UNKNOWN_STATE_GRACE_MS;
    const timeoutMs = options.timeoutMs ?? STAGE_PROMOTION_TIMEOUT_MS;
    const known = this.latest.get(guildId);
    if (known?.channelId === channelId && known.role === 'speaker') return true;

    return new Promise<boolean>((resolve) => {
      const started = Date.now();
      let timer: NodeJS.Timeout | null = null;
      const waiters = this.waiters.get(guildId) ?? new Set<SpeakerWaiter>();
      this.waiters.set(guildId, waiters);

      const waiter: SpeakerWaiter = {
        channelId,
        settle: (value: boolean) => {
          if (timer) clearTimeout(timer);
          waiters.delete(waiter);
          if (!waiters.size) this.waiters.delete(guildId);
          resolve(value);
        },
      };
      waiters.add(waiter);

      const check = () => {
        const state = this.latest.get(guildId);
        const onStage = state?.channelId === channelId && state.role !== 'speaker';
        if (onStage) {
          const remaining = timeoutMs - (Date.now() - started);
          if (remaining <= 0) {
            waiter.settle(false);
            return;
          }
          timer = setTimeout(() => waiter.settle(false), remaining);
          return;
        }
        waiter.settle(true);
      };

      if (known?.channelId === channelId) {
        check();
        return;
      }
      timer = setTimeout(check, graceMs);
    });
  }

  _recordState(guildId: string, channelId: string, role: StageRole): void {
    if (role === 'none') this.latest.delete(guildId);
    else this.latest.set(guildId, { channelId, role });

    const waiters = this.waiters.get(guildId);
    if (!waiters) return;
    for (const waiter of [...waiters]) {
      if (waiter.channelId !== channelId) continue;
      if (role === 'speaker') waiter.settle(true);
    }
  }

  async handleVoiceState(state: StageVoiceState): Promise<void> {
    const guildId = String(state?.guild_id ?? '').trim();
    const userId = String(state?.user_id ?? '').trim();
    if (!guildId || !userId || !this.botUserId || userId !== this.botUserId) return;

    const channelId = String(state.channel_id ?? '').trim();
    const role = stageRoleOf(state);
    const previousRole = this.latest.get(guildId)?.role ?? 'none';
    const onStage = role !== 'none' && (role !== 'speaker' || (previousRole !== 'speaker' && previousRole !== 'none'));
    if (onStage) this.stageGuilds.add(guildId);
    if (role === 'none') this.stageGuilds.delete(guildId);
    if (this.stageGuilds.has(guildId)) {
      this.logger?.info?.('Own stage voice state', {
        guildId,
        channelId,
        role,
        connectionId: state.connection_id ?? null,
        selfMute: state.self_mute ?? null,
      });
    }
    this._recordState(guildId, channelId, role);
    if (role === 'none') {
      this.handled.delete(guildId);
      return;
    }

    if (role === 'invited') {
      await this.rest.modifyCurrentVoiceState(guildId, { channel_id: channelId, request_to_speak_timestamp: null });
      this._recordState(guildId, channelId, 'speaker');
      this.logger?.info?.('Accepted stage speaker invite', { guildId, channelId });
      return;
    }

    if (role !== 'audience') return;
    if (this.handled.get(guildId) === channelId) return;
    this.handled.set(guildId, channelId);

    try {
      await this.rest.modifyCurrentVoiceState(guildId, { channel_id: channelId, suppress: false });
      this._recordState(guildId, channelId, 'speaker');
      this.logger?.info?.('Became stage speaker', { guildId, channelId });
      return;
    } catch (err: unknown) {
      if (errorCode(err) === 'CHANNEL_MUST_BE_STAGE') return;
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
