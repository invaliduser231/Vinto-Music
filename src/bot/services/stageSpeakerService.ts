import type { LoggerLike } from '../../types/core.ts';

type StageVoiceState = {
  guild_id?: string | null;
  user_id?: string | null;
  channel_id?: string | null;
  suppress?: boolean | null;
  request_to_speak_timestamp?: string | null;
};

type GatewayLike = {
  on: (event: string, listener: (payload: StageVoiceState) => void) => unknown;
  off?: (event: string, listener: (payload: StageVoiceState) => void) => unknown;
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
  private gateway: GatewayLike | null;
  private listener: ((payload: StageVoiceState) => void) | null;

  constructor(options: StageSpeakerServiceOptions) {
    this.rest = options.rest;
    this.botUserId = options.botUserId ? String(options.botUserId) : null;
    this.onNeedsSpeaker = options.onNeedsSpeaker;
    this.logger = options.logger ?? undefined;
    this.handled = new Map();
    this.gateway = null;
    this.listener = null;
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
  }

  stop(): void {
    if (this.gateway && this.listener) this.gateway.off?.('VOICE_STATE_UPDATE', this.listener);
    this.gateway = null;
    this.listener = null;
    this.handled.clear();
  }

  async handleVoiceState(state: StageVoiceState): Promise<void> {
    const guildId = String(state?.guild_id ?? '').trim();
    const userId = String(state?.user_id ?? '').trim();
    if (!guildId || !userId || !this.botUserId || userId !== this.botUserId) return;

    const channelId = String(state.channel_id ?? '').trim();
    const role = stageRoleOf(state);
    if (role === 'none') {
      this.handled.delete(guildId);
      return;
    }

    if (role === 'invited') {
      await this.rest.modifyCurrentVoiceState(guildId, { channel_id: channelId, request_to_speak_timestamp: null });
      this.logger?.info?.('Accepted stage speaker invite', { guildId, channelId });
      return;
    }

    if (role !== 'audience') return;
    if (this.handled.get(guildId) === channelId) return;
    this.handled.set(guildId, channelId);

    try {
      await this.rest.modifyCurrentVoiceState(guildId, { channel_id: channelId, suppress: false });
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
