import { EventEmitter } from 'node:events';
import type { BivariantCallback, LoggerLike } from '../types/core.ts';

type VoiceStateWaiter = {
  resolve: (channelId: string | null) => void;
};

type VoiceStatePayload = {
  user_id?: string | null;
  channel_id?: string | null;
  deaf?: boolean | null;
  self_deaf?: boolean | null;
  mute?: boolean | null;
  connection_id?: string | null;
  p2p?: boolean | null;
};

type ChannelPayload = {
  id?: string | null;
  guild_id?: string | null;
  type?: number | null;
  bitrate?: number | null;
  rtc_p2p?: boolean | null;
};

type VoiceChannelInfo = { guildId: string; stage: boolean; bitrate: number | null };

type ChannelSource = {
  channel: (channelId: string) => { guildId: string; type: number; bitrate: number | null } | null;
  guildHasStageChannel: (guildId: string) => boolean | null;
};

const GUILD_VOICE = 2;
const GUILD_STAGE_VOICE = 13;

type GatewayPayload = {
  id?: string | null;
  guild_id?: string | null;
  channels?: ChannelPayload[] | null;
  stage_counts?: Array<{ channel_id?: string | null; listener_count?: number | null }> | null;
  guilds?: Array<{ id?: string | null; voice_states?: VoiceStatePayload[] | null }> | null;
  voice_states?: VoiceStatePayload[] | null;
};

type MessageLike = {
  guild_id?: string | null;
  user_id?: string | null;
  author?: { id?: string | null } | null;
  member?: Record<string, unknown> | null;
};

type RestLike = {
  getVoiceState?: (guildId: string, userId: string) => Promise<unknown>;
};

type StageAudienceListPayload = {
  guild_id?: string | null;
  channel_id?: string | null;
  count?: number | null;
  ops?: Array<{ op?: string; range?: number[]; items?: Array<{ user_id?: string | null }> }> | null;
};

type StageCountsPayload = {
  guild_id?: string | null;
  channel_id?: string | null;
  listener_count?: number | null;
};

export class VoiceStateStore extends EventEmitter {
  logger: LoggerLike | undefined;
  guildVoiceStates: Map<string, Map<string, string>>;
  deafenedUsers: Set<string>;
  pendingWaiters: Map<string, VoiceStateWaiter[]>;
  stageAudience: Map<string, Map<string, number>>;
  stageChannels: Map<string, Set<string>>;
  audienceMembers: Map<string, { channelId: string; expiresAt: number }>;
  audienceLists: Map<string, Array<string | undefined>>;
  voiceChannels: Map<string, VoiceChannelInfo>;
  channelSource: ChannelSource | null;
  p2pUsers: Set<string>;
  rtcP2pChannels: Map<string, string>;

  constructor(logger?: LoggerLike) {
    super();
    this.logger = logger;
    this.guildVoiceStates = new Map();
    this.deafenedUsers = new Set();
    this.pendingWaiters = new Map();
    this.stageAudience = new Map();
    this.stageChannels = new Map();
    this.audienceMembers = new Map();
    this.audienceLists = new Map();
    this.voiceChannels = new Map();
    this.channelSource = null;
    this.p2pUsers = new Set();
    this.rtcP2pChannels = new Map();
  }

  useChannelSource(source: ChannelSource | null) {
    this.channelSource = source;
    if (source) this.voiceChannels.clear();
  }

  register(gateway: { on: (event: string, listener: BivariantCallback<[GatewayPayload], void>) => void }) {
    gateway.on('READY', (payload: GatewayPayload) => {
      let guilds = 0;
      let states = 0;

      for (const guild of payload?.guilds ?? []) {
        const seeded = this._seedGuildStates(guild?.id, guild?.voice_states ?? undefined);
        if (seeded > 0) {
          guilds += 1;
          states += seeded;
        }
      }

      this.logger?.info?.('Voice state ready sync complete', {
        guilds,
        states,
      });
    });

    gateway.on('GUILD_CREATE', (payload: GatewayPayload) => {
      const guildId = payload?.id;
      const count = this._seedGuildStates(guildId, payload?.voice_states ?? undefined);
      for (const channel of payload?.channels ?? []) this._upsertChannel(channel, guildId ?? null);
      for (const counts of payload?.stage_counts ?? []) {
        this.setStageAudience(guildId ?? null, counts?.channel_id ?? null, counts?.listener_count ?? 0);
      }
      this.logger?.debug?.('Voice state guild sync', { guildId, states: count });
    });

    gateway.on('VOICE_STATE_UPDATE', (payload: GatewayPayload & VoiceStatePayload) => {
      const guildId = payload?.guild_id ?? null;
      const userId = payload?.user_id ?? null;
      const previousChannelId = guildId && userId
        ? this.guildVoiceStates.get(guildId)?.get(userId) ?? null
        : null;
      this._upsert(
        guildId,
        userId,
        payload?.channel_id ?? null,
        payload?.deaf === true || payload?.self_deaf === true,
      );
      if (!guildId || !userId) return;
      this._setP2p(guildId, userId, Boolean(payload?.channel_id) && payload?.p2p === true);
      this.emit('change', {
        guildId,
        userId,
        channelId: payload?.channel_id ?? null,
        previousChannelId,
        mute: payload?.mute === true,
        connectionId: payload?.connection_id ?? null,
      });
    });

    gateway.on('STAGE_COUNTS_UPDATE', (payload: GatewayPayload & StageCountsPayload) => {
      this.setStageAudience(payload?.guild_id ?? null, payload?.channel_id ?? null, payload?.listener_count ?? 0);
    });

    gateway.on('CHANNEL_CREATE', (payload: GatewayPayload & ChannelPayload) => this._upsertChannel(payload, null));
    gateway.on('CHANNEL_UPDATE', (payload: GatewayPayload & ChannelPayload) => this._upsertChannel(payload, null));
    gateway.on('CHANNEL_UPDATE_BULK', (payload: GatewayPayload) => {
      for (const channel of payload?.channels ?? []) this._upsertChannel(channel, payload?.guild_id ?? null);
    });
    gateway.on('CHANNEL_DELETE', (payload: GatewayPayload & ChannelPayload) => {
      const channelId = String(payload?.id ?? '').trim();
      if (!channelId) return;
      this.voiceChannels.delete(channelId);
      this.rtcP2pChannels.delete(channelId);
    });

    gateway.on('STAGE_AUDIENCE_LIST_UPDATE', (payload: GatewayPayload & StageAudienceListPayload) => {
      this.applyAudienceList(payload);
    });

    gateway.on('GUILD_DELETE', (payload: GatewayPayload) => {
      const guildId = payload?.id ?? payload?.guild_id;
      if (!guildId) return;
      this.guildVoiceStates.delete(guildId);
      this.stageAudience.delete(guildId);
      for (const key of [...this.p2pUsers]) {
        if (key.startsWith(`${guildId}:`)) this.p2pUsers.delete(key);
      }
      for (const [channelId, channelGuildId] of [...this.rtcP2pChannels]) {
        if (channelGuildId === guildId) this.rtcP2pChannels.delete(channelId);
      }
      for (const key of [...this.audienceLists.keys()]) {
        if (key.startsWith(`${guildId}:`)) this.audienceLists.delete(key);
      }
      for (const [channelId, info] of [...this.voiceChannels]) {
        if (info.guildId === guildId) this.voiceChannels.delete(channelId);
      }
    });
  }

  resolveMemberVoiceChannel(message: MessageLike) {
    const guildId = this._guildIdFromMessage(message);
    const userId = this._userIdFromMessage(message);
    if (!guildId || !userId) return null;

    const known = this.guildVoiceStates.get(guildId)?.get(userId) ?? null;
    if (known) return known;
    return this.stageAudienceChannel(guildId, userId);
  }

  setStageChannel(guildId: string, channelId: string, active: boolean) {
    const channels = this.stageChannels.get(guildId) ?? new Set<string>();
    if (active) channels.add(channelId);
    else {
      channels.delete(channelId);
      this.audienceLists.delete(`${guildId}:${channelId}`);
    }
    if (channels.size) this.stageChannels.set(guildId, channels);
    else this.stageChannels.delete(guildId);
  }

  hasStageChannel(guildId: string | null | undefined): boolean {
    return Boolean(guildId && this.stageChannels.has(guildId));
  }

  async resolveStageAudienceMember(message: MessageLike, rest: RestLike | null | undefined) {
    const guildId = this._guildIdFromMessage(message);
    const userId = this._userIdFromMessage(message);
    if (!guildId || !userId || !this.hasStageChannel(guildId)) return null;
    if (this.resolveMemberVoiceChannel(message)) return null;
    return this._voiceChannelFromVoiceStateRoute(guildId, userId, rest);
  }

  stageAudienceChannel(guildId: string, userId: string): string | null {
    const audience = this.audienceMembers.get(`${guildId}:${userId}`);
    if (audience && audience.expiresAt >= Date.now()) return audience.channelId;
    const prefix = `${guildId}:`;
    for (const [key, members] of this.audienceLists) {
      if (key.startsWith(prefix) && members.includes(userId)) return key.slice(prefix.length);
    }
    return null;
  }

  isStageChannel(channelId: string | null | undefined): boolean {
    if (this.channelSource) return Boolean(channelId && this.channelSource.channel(channelId)?.type === GUILD_STAGE_VOICE);
    return Boolean(channelId && this.voiceChannels.get(channelId)?.stage);
  }

  guildHasStageChannel(guildId: string): boolean {
    if (this.channelSource) return this.channelSource.guildHasStageChannel(guildId) === true;
    for (const info of this.voiceChannels.values()) {
      if (info.guildId === guildId && info.stage) return true;
    }
    return false;
  }

  channelBitrate(channelId: string | null | undefined): number | null {
    if (!channelId) return null;
    if (!this.channelSource) return this.voiceChannels.get(channelId)?.bitrate ?? null;
    const channel = this.channelSource.channel(channelId);
    return channel && (channel.type === GUILD_VOICE || channel.type === GUILD_STAGE_VOICE) ? channel.bitrate : null;
  }

  p2pChannelState(guildId: string, channelId: string, excludedUserIds: Array<string | null | undefined> = []): { allP2p: boolean; rtcP2p: boolean } {
    const excluded = new Set(excludedUserIds.filter(Boolean).map(String));
    const users = this.getUsersInChannel(guildId, channelId).filter((userId) => !excluded.has(String(userId)));
    return {
      allP2p: users.length > 0 && users.every((userId) => this.p2pUsers.has(`${guildId}:${userId}`)),
      rtcP2p: this.rtcP2pChannels.has(channelId),
    };
  }

  _setP2p(guildId: string, userId: string, p2p: boolean) {
    const key = `${guildId}:${userId}`;
    if (p2p) this.p2pUsers.add(key);
    else this.p2pUsers.delete(key);
  }

  _noteRtcP2p(channel: ChannelPayload | null | undefined, fallbackGuildId: string | null) {
    const channelId = String(channel?.id ?? '').trim();
    if (!channelId) return;
    const guildId = String(channel?.guild_id ?? fallbackGuildId ?? '').trim();
    if (guildId && Number(channel?.type) === GUILD_VOICE && channel?.rtc_p2p === true) this.rtcP2pChannels.set(channelId, guildId);
    else this.rtcP2pChannels.delete(channelId);
  }

  _upsertChannel(channel: ChannelPayload | null | undefined, fallbackGuildId: string | null) {
    this._noteRtcP2p(channel, fallbackGuildId);
    if (this.channelSource) return;
    const channelId = String(channel?.id ?? '').trim();
    if (!channelId) return;
    const type = Number(channel?.type);
    if (type !== GUILD_VOICE && type !== GUILD_STAGE_VOICE) {
      this.voiceChannels.delete(channelId);
      return;
    }
    const guildId = String(channel?.guild_id ?? fallbackGuildId ?? '').trim();
    if (!guildId) return;
    const bitrate = Number(channel?.bitrate);
    this.voiceChannels.set(channelId, {
      guildId,
      stage: type === GUILD_STAGE_VOICE,
      bitrate: Number.isFinite(bitrate) && bitrate > 0 ? bitrate : null,
    });
  }

  isStageAudience(guildId: string, userId: string): boolean {
    if (this.guildVoiceStates.get(guildId)?.get(userId)) return false;
    return this.stageAudienceChannel(guildId, userId) != null;
  }

  async lookupVoiceChannel(guildId: string, userId: string, rest: RestLike | null | undefined) {
    const known = this.guildVoiceStates.get(guildId)?.get(userId) ?? this.stageAudienceChannel(guildId, userId);
    if (known) return known;
    return this._voiceChannelFromVoiceStateRoute(guildId, userId, rest);
  }

  applyAudienceList(payload: StageAudienceListPayload) {
    const guildId = String(payload?.guild_id ?? '').trim();
    const channelId = String(payload?.channel_id ?? '').trim();
    if (!guildId || !channelId) return;
    const key = `${guildId}:${channelId}`;
    const members = this.audienceLists.get(key) ?? [];
    for (const op of payload?.ops ?? []) {
      const [start, end] = Array.isArray(op?.range) ? op.range : [];
      if (op?.op !== 'SYNC' || !Number.isInteger(start) || !Number.isInteger(end)) continue;
      for (let index = start as number; index <= (end as number); index += 1) {
        const userId = op.items?.[index - (start as number)]?.user_id;
        members[index] = userId ? String(userId) : undefined;
      }
    }
    const count = Math.max(0, Number(payload?.count ?? members.length) || 0);
    members.length = Math.min(members.length, count);
    this.audienceLists.set(key, members);
  }

  async lookupStageAudience(guildId: string, userId: string, rest: RestLike | null | undefined) {
    if (!this.hasStageChannel(guildId)) return null;
    if (this.guildVoiceStates.get(guildId)?.get(userId)) return null;
    const cached = this.audienceMembers.get(`${guildId}:${userId}`);
    if (cached && cached.expiresAt - Date.now() > 30_000) return cached.channelId;
    const listed = this.stageAudienceChannel(guildId, userId);
    if (listed) return listed;
    return this._voiceChannelFromVoiceStateRoute(guildId, userId, rest);
  }

  async resolveMemberVoiceChannelWithFallback(message: MessageLike, rest: RestLike | null | undefined, timeoutMs: number = 2_000) {
    const direct = this.resolveMemberVoiceChannel(message);
    if (direct) return direct;

    const guildId = this._guildIdFromMessage(message);
    const userId = this._userIdFromMessage(message);
    if (!guildId || !userId) return null;

    if (this._mayHideStageAudience(guildId)) {
      const fromVoiceState = await this._voiceChannelFromVoiceStateRoute(guildId, userId, rest);
      if (fromVoiceState) return fromVoiceState;
    }

    return this.waitForMemberVoiceChannel(guildId, userId, timeoutMs);
  }

  _mayHideStageAudience(guildId: string): boolean {
    if (this.channelSource) return this.channelSource.guildHasStageChannel(guildId) !== false;
    for (const info of this.voiceChannels.values()) {
      if (info.guildId === guildId) return this.guildHasStageChannel(guildId);
    }
    return true;
  }

  getUsersInChannel(guildId: string, channelId: string) {
    if (!guildId || !channelId) return [];

    const states = this.guildVoiceStates.get(guildId);
    if (!states) return [];

    const users = [];
    for (const [userId, userChannelId] of states.entries()) {
      if (userChannelId === channelId) {
        users.push(userId);
      }
    }
    return users;
  }

  countUsersInChannel(guildId: string, channelId: string, excludedUserIds: string[] = []) {
    const excluded = new Set((excludedUserIds ?? []).map((id) => String(id)));
    const users = this.getUsersInChannel(guildId, channelId);
    const visible = users.filter((id) => !excluded.has(String(id))).length;
    const audience = this.getStageAudience(guildId, channelId);
    if (this.stageChannels.get(guildId)?.has(channelId)) return visible + Math.max(1, audience);
    return visible + audience;
  }

  setStageAudience(guildId: string | null, channelId: string | null, listenerCount: unknown) {
    if (!guildId || !channelId) return;
    const count = Math.max(0, Number.parseInt(String(listenerCount ?? 0), 10) || 0);
    const channels = this.stageAudience.get(guildId) ?? new Map<string, number>();
    if (count > 0) channels.set(channelId, count);
    else channels.delete(channelId);
    if (channels.size) this.stageAudience.set(guildId, channels);
    else this.stageAudience.delete(guildId);
  }

  getStageAudience(guildId: string, channelId: string): number {
    return this.stageAudience.get(guildId)?.get(channelId) ?? 0;
  }

  async _voiceChannelFromVoiceStateRoute(guildId: string, userId: string, rest: RestLike | null | undefined) {
    if (!rest?.getVoiceState) return null;
    try {
      const state = await rest.getVoiceState(guildId, userId) as (VoiceStatePayload & { suppress?: boolean | null }) | null;
      const channelId = String(state?.channel_id ?? '').trim();
      if (!channelId) return null;
      if (state?.suppress !== true) this._upsert(guildId, userId, channelId);
      else this.audienceMembers.set(`${guildId}:${userId}`, { channelId, expiresAt: Date.now() + 60_000 });
      return channelId;
    } catch {
      return null;
    }
  }

  _seedGuildStates(guildId: string | null | undefined, states: VoiceStatePayload[] | null | undefined) {
    if (!guildId) return 0;
    if (!Array.isArray(states)) return this.guildVoiceStates.get(guildId)?.size ?? 0;

    const next = new Map<string, string>();
    const deafened: string[] = [];
    const p2p: string[] = [];
    for (const state of states) {
      if (!state?.user_id) continue;
      if (!state?.channel_id) continue;
      next.set(state.user_id, state.channel_id);
      if (state.p2p === true) p2p.push(state.user_id);
      if (state.deaf === true || state.self_deaf === true) deafened.push(state.user_id);
    }

    for (const userId of this.guildVoiceStates.get(guildId)?.keys() ?? []) {
      if (!next.has(userId)) this.deafenedUsers.delete(userId);
    }
    for (const userId of next.keys()) {
      if (deafened.includes(userId)) this.deafenedUsers.add(userId);
      else this.deafenedUsers.delete(userId);
    }
    for (const key of [...this.p2pUsers]) {
      if (key.startsWith(`${guildId}:`)) this.p2pUsers.delete(key);
    }
    for (const userId of p2p) this.p2pUsers.add(`${guildId}:${userId}`);

    this.guildVoiceStates.set(guildId, next);
    return next.size;
  }

  _upsert(
    guildId: string | null | undefined,
    userId: string | null | undefined,
    channelId: string | null | undefined,
    deafened: boolean | null = null,
  ) {
    if (!guildId || !userId) return;

    let map = this.guildVoiceStates.get(guildId);
    if (!map) {
      map = new Map();
      this.guildVoiceStates.set(guildId, map);
    }

    if (!channelId) {
      map.delete(userId);
      this.deafenedUsers.delete(userId);
      return;
    }

    if (deafened === true) this.deafenedUsers.add(userId);
    else if (deafened === false) this.deafenedUsers.delete(userId);

    map.set(userId, channelId);
    this._resolveWaiters(guildId, userId, channelId);
  }

  isDeafened(userId: unknown) {
    const id = String(userId ?? '').trim();
    return id ? this.deafenedUsers.has(id) : false;
  }

  waitForMemberVoiceChannel(guildId: string, userId: string, timeoutMs: number = 2_000) {
    const gid = String(guildId ?? '').trim();
    const uid = String(userId ?? '').trim();
    if (!gid || !uid) return Promise.resolve(null);

    const cached = this.guildVoiceStates.get(gid)?.get(uid) ?? null;
    if (cached) return Promise.resolve(cached);

    const key = `${gid}:${uid}`;
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        this._removeWaiter(key, waiter);
        resolve(null);
      }, timeoutMs);

      const waiter = {
        resolve: (channelId: string | null) => {
          clearTimeout(timeout);
          resolve(channelId);
        },
      };

      const list = this.pendingWaiters.get(key) ?? [];
      list.push(waiter);
      this.pendingWaiters.set(key, list);
    });
  }

  _resolveWaiters(guildId: string, userId: string, channelId: string) {
    const key = `${String(guildId)}:${String(userId)}`;
    const list = this.pendingWaiters.get(key);
    if (!list?.length) return;

    this.pendingWaiters.delete(key);
    for (const waiter of list) {
      try {
        waiter.resolve(channelId);
      } catch {
        // ignore waiter resolution errors
      }
    }
  }

  _removeWaiter(key: string, waiter: VoiceStateWaiter) {
    const list = this.pendingWaiters.get(key);
    if (!list?.length) return;

    const next = list.filter((entry) => entry !== waiter);
    if (next.length) {
      this.pendingWaiters.set(key, next);
    } else {
      this.pendingWaiters.delete(key);
    }
  }

  _guildIdFromMessage(message: MessageLike) {
    return message?.guild_id ?? null;
  }

  _userIdFromMessage(message: MessageLike) {
    const memberUserId = (message?.member as { user?: { id?: string | null } | null } | null | undefined)?.user?.id ?? null;
    return message?.author?.id ?? message?.user_id ?? memberUserId ?? null;
  }
}


