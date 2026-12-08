import {
  ALL_PERMISSIONS,
  PERMISSION_FLAGS,
  missingPermissions,
  type PermissionFlag,
} from '../permissions/flags.ts';
import {
  checkResolution,
  memberRoleIds,
  resolveMemberPermissions,
  unknownResolution,
  withoutStageInapplicable,
  type ChannelPayload,
  type GuildPayload,
  type MemberPayload,
  type PermissionCheck,
  type PermissionResolution,
} from '../permissions/resolver.ts';

type CachedEntry<T> = {
  value: T;
  expiresAt: number;
};

type PermissionStateSource = {
  guildPermissions?: (guildId: string) => GuildPayload | null;
  channelPermissions?: (guildId: string, channelId: string) => ChannelPayload | null;
  botMember?: (guildId: string) => { roles: string[] } | null;
};

type PermissionServiceOptions = {
  state?: PermissionStateSource | null;
  rest?: {
    getChannel: (channelId: string) => Promise<unknown>;
    getGuildMember: (guildId: string, userId: string) => Promise<unknown>;
    getGuild: (guildId: string) => Promise<unknown>;
    listGuildRoles?: (guildId: string) => Promise<unknown>;
  };
  botUserId?: string | null;
  logger?: {
    debug?: (message: string, meta?: Record<string, unknown>) => void;
  } | null;
  cacheTtlMs?: number;
  maxGuildMemberCacheSize?: number;
  maxGuildCacheSize?: number;
  maxChannelPermCacheSize?: number;
};

export class PermissionService {
  state: PermissionStateSource | null;
  rest: PermissionServiceOptions['rest'] | undefined;
  botUserId: string | null;
  logger: PermissionServiceOptions['logger'];
  cacheTtlMs: number;
  maxGuildMemberCacheSize: number;
  maxGuildCacheSize: number;
  maxChannelPermCacheSize: number;
  guildMemberCache: Map<string, CachedEntry<unknown>>;
  guildCache: Map<string, CachedEntry<unknown>>;
  channelPermCache: Map<string, CachedEntry<PermissionResolution>>;
  cacheSweepHandle: NodeJS.Timeout | null;

  constructor(options: PermissionServiceOptions = {}) {
    this.state = options.state ?? null;
    this.rest = options.rest;
    this.botUserId = options.botUserId ? String(options.botUserId) : null;
    this.logger = options.logger;
    this.cacheTtlMs = options.cacheTtlMs ?? 30_000;
    this.maxGuildMemberCacheSize = options.maxGuildMemberCacheSize ?? 2_000;
    this.maxGuildCacheSize = options.maxGuildCacheSize ?? 500;
    this.maxChannelPermCacheSize = options.maxChannelPermCacheSize ?? 5_000;

    this.guildMemberCache = new Map();
    this.guildCache = new Map();
    this.channelPermCache = new Map();
    this.cacheSweepHandle = setInterval(() => {
      this._pruneExpiredEntries(this.guildMemberCache);
      this._pruneExpiredEntries(this.guildCache);
      this._pruneExpiredEntries(this.channelPermCache);
    }, Math.max(5_000, this.cacheTtlMs));
    this.cacheSweepHandle.unref?.();
  }

  setBotUserId(botUserId: unknown): void {
    this.botUserId = botUserId ? String(botUserId) : null;
  }

  async checkBotPermissions(
    guildId: unknown,
    channelId: unknown,
    required: readonly PermissionFlag[]
  ): Promise<PermissionCheck> {
    const resolution = await this.resolveBotPermissions(guildId, channelId);
    return checkResolution(resolution, required);
  }

  async resolveBotPermissions(guildId: unknown, channelId: unknown): Promise<PermissionResolution> {
    if (!this.botUserId) return unknownResolution('no_user');
    return this.resolveMemberPermissions(guildId, channelId, this.botUserId);
  }

  async getMemberRoleIds(guildId: unknown, userId: unknown): Promise<string[]> {
    const safeGuildId = String(guildId ?? '').trim();
    const safeUserId = String(userId ?? '').trim();
    if (!safeGuildId || !safeUserId || !this.rest) return [];
    const member = await this._getGuildMember(safeGuildId, safeUserId);
    return memberRoleIds(member as MemberPayload);
  }

  async resolveMemberPermissions(
    guildId: unknown,
    channelId: unknown,
    userId: unknown,
    roleIds: readonly string[] | null = null
  ): Promise<PermissionResolution> {
    const safeGuildId = String(guildId ?? '').trim();
    const safeChannelId = String(channelId ?? '').trim();
    const safeUserId = String(userId ?? '').trim();

    if (!safeGuildId || !safeChannelId || !safeUserId) return unknownResolution('missing_ids');

    const fromState = this._resolveFromState(safeGuildId, safeChannelId, safeUserId, roleIds);
    if (fromState) return fromState;
    if (!this.rest) return unknownResolution('no_rest');

    const cacheKey = `${safeGuildId}:${safeChannelId}:${safeUserId}`;
    const cached = this._getCached(this.channelPermCache, cacheKey);
    if (cached) return cached;

    const resolution = await this._resolveUncached(safeGuildId, safeChannelId, safeUserId, roleIds);
    this._setCached(this.channelPermCache, cacheKey, resolution, this.maxChannelPermCacheSize);
    return resolution;
  }

  _stateMember(guildId: string, userId: string, roleIds: readonly string[] | null): MemberPayload | null {
    if (roleIds) return { roles: [...roleIds] };
    if (userId !== this.botUserId) return null;
    return this.state?.botMember?.(guildId) ?? null;
  }

  _resolveFromState(
    guildId: string,
    channelId: string,
    userId: string,
    roleIds: readonly string[] | null
  ): PermissionResolution | null {
    const guild = this.state?.guildPermissions?.(guildId) ?? null;
    if (!guild) return null;
    const channel = this.state?.channelPermissions?.(guildId, channelId) ?? null;
    const member = this._stateMember(guildId, userId, roleIds);
    const resolution = resolveMemberPermissions({ member, guild, channel, userId });
    if (resolution.known && (channel || resolution.source !== 'computed')) return resolution;
    return null;
  }

  async _resolveUncached(
    guildId: string,
    channelId: string,
    userId: string,
    roleIds: readonly string[] | null = null
  ): Promise<PermissionResolution> {
    const stateGuild = this.state?.guildPermissions?.(guildId) ?? null;
    const stateChannel = stateGuild ? this.state?.channelPermissions?.(guildId, channelId) ?? null : null;
    const stateMember = this._stateMember(guildId, userId, roleIds);
    const stateOwnerId = String(stateGuild?.owner_id ?? '').trim();
    const needsMember = !stateMember && !(stateOwnerId && stateOwnerId === userId);

    const [memberResult, guildResult, channelResult] = await Promise.all([
      needsMember
        ? this._safeCall(() => this._getGuildMember(guildId, userId), 'getGuildMember', { guildId, userId })
        : Promise.resolve({ ok: true, value: stateMember as unknown }),
      stateGuild
        ? Promise.resolve({ ok: true, value: stateGuild as unknown })
        : this._safeCall(() => this._getGuild(guildId), 'getGuild', { guildId }),
      stateChannel
        ? Promise.resolve({ ok: true, value: stateChannel as unknown })
        : this._safeCall(() => this.rest!.getChannel(channelId), 'getChannel', { channelId }),
    ]);

    if (!guildResult.ok || !guildResult.value) return unknownResolution('guild_unavailable');

    const guild = stateGuild ?? await this._withGuildRoles(guildId, guildResult.value as GuildPayload);
    const ownerId = String(guild.owner_id ?? guild.ownerId ?? '').trim();
    const isOwner = Boolean(ownerId) && ownerId === userId;

    if (!isOwner) {
      if (!memberResult.ok || !memberResult.value) return unknownResolution('member_unavailable');
      if (!Array.isArray(guild.roles) || !guild.roles.length) return unknownResolution('roles_unavailable');
      if (!channelResult.ok || !channelResult.value) return unknownResolution('channel_unavailable');
    }

    return resolveMemberPermissions({
      member: (memberResult.value ?? null) as MemberPayload | null,
      guild,
      channel: (channelResult.value ?? null) as ChannelPayload | null,
      userId,
    });
  }

  async _safeCall<T>(
    fn: () => Promise<T>,
    label: string,
    meta: Record<string, unknown>
  ): Promise<{ ok: boolean; value: T | null }> {
    try {
      return { ok: true, value: await fn() };
    } catch (err) {
      this.logger?.debug?.('Permission lookup failed', {
        ...meta,
        call: label,
        error: err instanceof Error ? err.message : String(err),
      });
      return { ok: false, value: null };
    }
  }

  async _withGuildRoles(guildId: string, guild: GuildPayload): Promise<GuildPayload> {
    const resolved: GuildPayload = { ...guild, id: guild?.id ?? guildId };
    if (Array.isArray(resolved.roles) && resolved.roles.length) return resolved;
    if (!this.rest?.listGuildRoles) return resolved;

    const listed = await this._safeCall(
      () => this.rest!.listGuildRoles!(guildId),
      'listGuildRoles',
      { guildId }
    );
    if (Array.isArray(listed.value) && listed.value.length) {
      resolved.roles = listed.value as NonNullable<GuildPayload['roles']>;
    }

    return resolved;
  }

  async canBotSendMessages(guildId: unknown, channelId: unknown): Promise<boolean | null> {
    return this._legacyCheck(guildId, channelId, ['VIEW_CHANNEL', 'SEND_MESSAGES']);
  }

  async canBotJoinAndSpeak(guildId: unknown, channelId: unknown): Promise<boolean | null> {
    const check = withoutStageInapplicable(await this.checkBotPermissions(guildId, channelId, ['VIEW_CHANNEL', 'CONNECT', 'SPEAK']));
    if (!check.known) return null;
    return check.ok;
  }

  async canBotMoveMembers(guildId: unknown, channelId: unknown): Promise<boolean | null> {
    return this._legacyCheck(guildId, channelId, ['VIEW_CHANNEL', 'MOVE_MEMBERS']);
  }

  async canBotModerateStage(guildId: unknown, channelId: unknown): Promise<boolean | null> {
    if (!this.botUserId) return null;
    return this.canMemberModerateStage(guildId, channelId, this.botUserId);
  }

  async canMemberModerateStage(
    guildId: unknown,
    channelId: unknown,
    userId: unknown,
    roleIds: readonly string[] | null = null
  ): Promise<boolean | null> {
    const resolution = await this.resolveMemberPermissions(guildId, channelId, userId, roleIds);
    if (!resolution.known || resolution.bits == null) return null;
    if (resolution.isAdministrator || resolution.isOwner) return true;
    return missingPermissions(resolution.bits, ['MODERATE_STAGE']).length === 0
      || missingPermissions(resolution.bits, ['MANAGE_CHANNELS', 'MUTE_MEMBERS', 'MOVE_MEMBERS']).length === 0;
  }

  async canBotStartThreads(guildId: unknown, channelId: unknown): Promise<boolean | null> {
    return this._legacyCheck(guildId, channelId, ['VIEW_CHANNEL', 'CREATE_PUBLIC_THREADS', 'SEND_MESSAGES_IN_THREADS']);
  }

  async _legacyCheck(
    guildId: unknown,
    channelId: unknown,
    required: readonly PermissionFlag[]
  ): Promise<boolean | null> {
    const check = await this.checkBotPermissions(guildId, channelId, required);
    if (!check.known) return null;
    return check.ok;
  }

  _getCached<T>(map: Map<string, CachedEntry<T>>, key: string): T | null {
    const entry = map.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      map.delete(key);
      return null;
    }
    return entry.value;
  }

  _setCached<T>(map: Map<string, CachedEntry<T>>, key: string, value: T, maxSize: number): void {
    this._pruneExpiredEntries(map);
    map.delete(key);
    map.set(key, {
      value,
      expiresAt: Date.now() + this.cacheTtlMs,
    });
    this._enforceCacheSizeLimit(map, maxSize);
  }

  _pruneExpiredEntries<T>(map: Map<string, CachedEntry<T>>): void {
    const now = Date.now();
    for (const [key, entry] of map.entries()) {
      if (entry.expiresAt <= now) {
        map.delete(key);
      }
    }
  }

  _enforceCacheSizeLimit<T>(map: Map<string, CachedEntry<T>>, maxSize: number): void {
    const safeMaxSize = Math.max(1, Number.parseInt(String(maxSize), 10) || 1);
    while (map.size > safeMaxSize) {
      const oldestKey = map.keys().next().value as string | undefined;
      if (!oldestKey) break;
      map.delete(oldestKey);
    }
  }

  async _getGuildMember(guildId: string, userId: string): Promise<unknown> {
    if (!this.rest) return null;
    const key = `${guildId}:${userId}`;
    const cached = this._getCached(this.guildMemberCache, key);
    if (cached) return cached;
    const value = await this.rest.getGuildMember(guildId, userId);
    this._setCached(this.guildMemberCache, key, value, this.maxGuildMemberCacheSize);
    return value;
  }

  async _getGuild(guildId: string): Promise<unknown> {
    if (!this.rest) return null;
    const key = String(guildId);
    const cached = this._getCached(this.guildCache, key);
    if (cached) return cached;
    const value = await this.rest.getGuild(guildId);
    this._setCached(this.guildCache, key, value, this.maxGuildCacheSize);
    return value;
  }
}

export { ALL_PERMISSIONS, PERMISSION_FLAGS };
export type { PermissionCheck, PermissionFlag, PermissionResolution };
