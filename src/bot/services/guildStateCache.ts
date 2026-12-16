import {
  ADMINISTRATOR_PERMISSION,
  MANAGE_GUILD_PERMISSION,
} from '../commands/helpers/constants.ts';

type LooseGuildPayload = Record<string, unknown>;

function normalizeGuildPayload(raw: unknown): LooseGuildPayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const typed = raw as LooseGuildPayload;

  if (typed.properties && typeof typed.properties === 'object') {
    return {
      ...(typed.properties as LooseGuildPayload),
      id: typed.id ?? (typed.properties as LooseGuildPayload).id,
      roles: typed.roles,
      channels: typed.channels,
      members: typed.members,
    };
  }

  return typed;
}

function toPermissionBits(value: unknown): bigint | null {
  if (value == null) return null;
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return BigInt(Math.trunc(value));
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) return BigInt(trimmed);
  }
  return null;
}

function readMemberCount(raw: unknown): number | null {
  if (!raw || typeof raw !== 'object') return null;
  const typed = raw as LooseGuildPayload;
  if (typed.unavailable === true || typed.member_count == null) return null;
  const value = Number(typed.member_count);
  return Number.isInteger(value) && value >= 0 ? value : null;
}

function readGuildId(payload: unknown): string {
  const typed = (payload ?? {}) as { guild_id?: unknown };
  return String(typed.guild_id ?? '').trim();
}

function readTimestamp(value: unknown): number | null {
  if (value == null || value === '') return null;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

import type { LoggerLike } from '../../types/core.ts';

export interface GuildMemberTotals {
  memberCount: number;
  uncountedGuildCount: number;
}

export type CachedRole = {
  id: string;
  name: string;
  permissions: bigint;
};

export type CachedOverwrite = {
  id: string;
  type: number;
  allow: bigint;
  deny: bigint;
};

export type CachedChannel = {
  id: string;
  guildId: string;
  type: number;
  name: string;
  bitrate: number | null;
  permissionOverwrites: readonly CachedOverwrite[];
};

export type CachedSelfMember = {
  roles: string[];
  deaf: boolean;
  communicationDisabledUntil: number | null;
};

export type CachedGuildPermissions = {
  id: string;
  owner_id: string | null;
  roles: CachedRole[];
};

type GuildState = {
  id: string;
  name: string | null;
  ownerId: string | null;
  complete: boolean;
  roles: Map<string, CachedRole>;
  channels: Map<string, CachedChannel>;
  self: CachedSelfMember | null;
};

const GUILD_CATEGORY = 4;
const GUILD_STAGE_VOICE = 13;
const THREAD_TYPES = new Set([10, 11, 12]);
const NO_OVERWRITES: readonly CachedOverwrite[] = Object.freeze([]);

function parseRole(raw: unknown): CachedRole | null {
  const typed = (raw ?? {}) as { id?: unknown; name?: unknown; permissions?: unknown; permission?: unknown };
  const id = String(typed.id ?? '').trim();
  const permissions = toPermissionBits(typed.permissions ?? typed.permission);
  if (!id || permissions == null) return null;
  return { id, name: String(typed.name ?? '').trim(), permissions };
}

function parseOverwrites(raw: unknown): readonly CachedOverwrite[] {
  if (!Array.isArray(raw) || !raw.length) return NO_OVERWRITES;
  const overwrites: CachedOverwrite[] = [];
  for (const entry of raw) {
    const typed = (entry ?? {}) as { id?: unknown; type?: unknown; allow?: unknown; deny?: unknown };
    const id = String(typed.id ?? '').trim();
    const type = Number(typed.type);
    if (!id || !Number.isInteger(type)) continue;
    overwrites.push({
      id,
      type,
      allow: toPermissionBits(typed.allow) ?? 0n,
      deny: toPermissionBits(typed.deny) ?? 0n,
    });
  }
  return overwrites.length ? overwrites : NO_OVERWRITES;
}

function parseSelfMember(raw: unknown): CachedSelfMember {
  const typed = (raw ?? {}) as { roles?: unknown; deaf?: unknown; communication_disabled_until?: unknown };
  return {
    roles: Array.isArray(typed.roles) ? typed.roles.map((id) => String(id)) : [],
    deaf: typed.deaf === true,
    communicationDisabledUntil: readTimestamp(typed.communication_disabled_until),
  };
}

function memberUserId(raw: unknown): string {
  const typed = (raw ?? {}) as { user?: { id?: unknown } | null; user_id?: unknown };
  return String(typed.user?.id ?? typed.user_id ?? '').trim();
}

export class GuildStateCache {
  logger?: LoggerLike | null;
  guilds: Map<string, GuildState>;
  memberCounts: Map<string, number>;
  channelIndex: Map<string, GuildState>;
  botUserId: string | null;
  timeoutNotices: Map<string, number>;

  constructor(logger: LoggerLike | null = null) {
    this.logger = logger;
    this.guilds = new Map();
    this.memberCounts = new Map();
    this.channelIndex = new Map();
    this.botUserId = null;
    this.timeoutNotices = new Map();
  }

  setBotUserId(botUserId: unknown): void {
    const normalized = String(botUserId ?? '').trim();
    this.botUserId = normalized || null;
  }

  register(gateway: { on: (event: string, handler: (payload: unknown) => void) => void }) {
    gateway.on('READY', (payload: unknown) => {
      const typed = (payload ?? {}) as { guilds?: unknown[] | null; user?: { id?: unknown } | null };
      if (typed.user?.id) this.setBotUserId(typed.user.id);
      for (const rawGuild of typed.guilds ?? []) {
        this._upsertGuild(rawGuild);
      }
    });

    gateway.on('GUILD_CREATE', (payload: unknown) => {
      this._upsertGuild(payload);
    });

    gateway.on('GUILD_SYNC', (payload: unknown) => {
      this._upsertGuild(payload);
    });

    gateway.on('GUILD_UPDATE', (payload: unknown) => {
      this._upsertGuild(payload);
    });

    gateway.on('GUILD_DELETE', (payload: unknown) => {
      const typed = (payload ?? {}) as { id?: string; guild_id?: string };
      const guildId = String(typed.id ?? typed.guild_id ?? '').trim();
      if (!guildId) return;
      this._dropGuild(guildId);
    });

    gateway.on('GUILD_MEMBER_ADD', (payload: unknown) => {
      this._adjustMemberCount(readGuildId(payload), 1);
    });

    gateway.on('GUILD_MEMBER_REMOVE', (payload: unknown) => {
      this._adjustMemberCount(readGuildId(payload), -1);
    });

    gateway.on('GUILD_MEMBER_UPDATE', (payload: unknown) => {
      this._updateSelfMember(readGuildId(payload), payload);
    });

    gateway.on('VOICE_STATE_UPDATE', (payload: unknown) => {
      const typed = (payload ?? {}) as { member?: unknown };
      if (typed.member) this._updateSelfMember(readGuildId(payload), typed.member);
    });

    gateway.on('GUILD_ROLE_CREATE', (payload: unknown) => {
      const typed = (payload ?? {}) as { guild_id?: string; role?: unknown };
      this._upsertRole(typed.guild_id, typed.role);
    });

    gateway.on('GUILD_ROLE_UPDATE', (payload: unknown) => {
      const typed = (payload ?? {}) as { guild_id?: string; role?: unknown };
      this._upsertRole(typed.guild_id, typed.role);
    });

    gateway.on('GUILD_ROLE_UPDATE_BULK', (payload: unknown) => {
      const typed = (payload ?? {}) as { guild_id?: string; roles?: unknown };
      if (!Array.isArray(typed.roles)) return;
      for (const role of typed.roles) this._upsertRole(typed.guild_id, role);
    });

    gateway.on('GUILD_ROLE_DELETE', (payload: unknown) => {
      const typed = (payload ?? {}) as { guild_id?: string; role_id?: string };
      const guildId = String(typed.guild_id ?? '').trim();
      const roleId = String(typed.role_id ?? '').trim();
      if (!guildId || !roleId) return;
      this.guilds.get(guildId)?.roles.delete(roleId);
    });

    gateway.on('CHANNEL_CREATE', (payload: unknown) => {
      this._upsertChannel(payload, null);
    });

    gateway.on('CHANNEL_UPDATE', (payload: unknown) => {
      this._upsertChannel(payload, null);
    });

    gateway.on('CHANNEL_UPDATE_BULK', (payload: unknown) => {
      const typed = (payload ?? {}) as { guild_id?: unknown; channels?: unknown };
      if (!Array.isArray(typed.channels)) return;
      for (const channel of typed.channels) this._upsertChannel(channel, String(typed.guild_id ?? '').trim() || null);
    });

    gateway.on('CHANNEL_DELETE', (payload: unknown) => {
      const typed = (payload ?? {}) as { id?: unknown };
      this._removeChannel(String(typed.id ?? '').trim());
    });
  }

  guildCount(): number {
    return this.guilds.size;
  }

  memberTotals(): GuildMemberTotals {
    let memberCount = 0;
    let uncountedGuildCount = 0;
    for (const guildId of this.guilds.keys()) {
      const count = this.memberCounts.get(guildId);
      if (count == null) uncountedGuildCount += 1;
      else memberCount += count;
    }
    return { memberCount, uncountedGuildCount };
  }

  guildSummaries(): Array<{ id: string; name: string | null; ownerId: string | null; memberCount: number | null }> {
    return [...this.guilds.values()].map((guild) => ({
      id: guild.id,
      name: guild.name,
      ownerId: guild.ownerId,
      memberCount: this.memberCounts.get(guild.id) ?? null,
    }));
  }

  memberCount(guildId: unknown): number | null {
    return this.memberCounts.get(String(guildId ?? '').trim()) ?? null;
  }

  resolveOwnerId(guildId: unknown): string | null {
    const guild = this.guilds.get(String(guildId ?? '').trim());
    return guild?.ownerId ?? null;
  }

  guildName(guildId: unknown): string | null {
    return this.guilds.get(String(guildId ?? '').trim())?.name ?? null;
  }

  channelName(channelId: unknown): string | null {
    return this.channel(channelId)?.name || null;
  }

  channel(channelId: unknown): CachedChannel | null {
    const safeChannelId = String(channelId ?? '').trim();
    if (!safeChannelId) return null;
    return this.channelIndex.get(safeChannelId)?.channels.get(safeChannelId) ?? null;
  }

  channelGuildId(channelId: unknown): string | null {
    return this.channel(channelId)?.guildId ?? null;
  }

  guildPermissions(guildId: unknown): CachedGuildPermissions | null {
    const guild = this.guilds.get(String(guildId ?? '').trim());
    if (!guild?.complete) return null;
    return { id: guild.id, owner_id: guild.ownerId, roles: [...guild.roles.values()] };
  }

  guildRoles(guildId: unknown): CachedRole[] | null {
    const guild = this.guilds.get(String(guildId ?? '').trim());
    return guild?.complete ? [...guild.roles.values()] : null;
  }

  guildChannels(guildId: unknown): CachedChannel[] | null {
    const guild = this.guilds.get(String(guildId ?? '').trim());
    return guild?.complete ? [...guild.channels.values()] : null;
  }

  channelPermissions(guildId: unknown, channelId: unknown): CachedChannel | null {
    const guild = this.guilds.get(String(guildId ?? '').trim());
    if (!guild?.complete) return null;
    return guild.channels.get(String(channelId ?? '').trim()) ?? null;
  }

  botMember(guildId: unknown): CachedSelfMember | null {
    return this.guilds.get(String(guildId ?? '').trim())?.self ?? null;
  }

  isBotTimedOut(guildId: unknown, now: number = Date.now()): boolean {
    const safeGuildId = String(guildId ?? '').trim();
    const until = this.guilds.get(safeGuildId)?.self?.communicationDisabledUntil ?? null;
    if (until == null || until <= now) {
      this.timeoutNotices.delete(safeGuildId);
      return false;
    }
    if (this.timeoutNotices.get(safeGuildId) !== until) {
      this.timeoutNotices.set(safeGuildId, until);
      this.logger?.warn?.('Bot is timed out in this guild, skipping sends, reactions and voice joins', {
        guildId: safeGuildId,
        until: new Date(until).toISOString(),
      });
    }
    return true;
  }

  isBotTimedOutInChannel(channelId: unknown, now: number = Date.now()): boolean {
    const guildId = this.channelGuildId(channelId);
    return guildId ? this.isBotTimedOut(guildId, now) : false;
  }

  guildHasStageChannel(guildId: unknown): boolean | null {
    const guild = this.guilds.get(String(guildId ?? '').trim());
    if (!guild?.complete) return null;
    for (const channel of guild.channels.values()) {
      if (channel.type === GUILD_STAGE_VOICE) return true;
    }
    return false;
  }

  computeManageGuildPermission(guildId: unknown, roleIds: unknown[] = [], userId: unknown = null): boolean | null {
    const guild = this.guilds.get(String(guildId ?? '').trim());
    if (!guild) return null;

    const safeUserId = String(userId ?? '').trim();
    if (safeUserId && guild.ownerId && guild.ownerId === safeUserId) {
      return true;
    }

    const uniqueRoleIds = [...new Set((roleIds ?? []).map((roleId) => String(roleId ?? '').trim()).filter(Boolean))];
    if (!uniqueRoleIds.length && !guild.complete) return null;

    let bits = guild.roles.get(guild.id)?.permissions ?? 0n;
    let matched = guild.complete;
    for (const roleId of uniqueRoleIds) {
      const roleBits = guild.roles.get(roleId)?.permissions;
      if (roleBits == null) continue;
      bits |= roleBits;
      matched = true;
    }

    if (!matched) return null;
    return Boolean((bits & ADMINISTRATOR_PERMISSION) !== 0n || (bits & MANAGE_GUILD_PERMISSION) !== 0n);
  }

  _ensureGuild(guildId: string): GuildState {
    let guild = this.guilds.get(guildId);
    if (!guild) {
      guild = {
        id: guildId,
        name: null,
        ownerId: null,
        complete: false,
        roles: new Map(),
        channels: new Map(),
        self: null,
      };
      this.guilds.set(guildId, guild);
    }
    return guild;
  }

  _upsertGuild(rawGuild: unknown): void {
    const payload = normalizeGuildPayload(rawGuild);
    const guildId = String(payload?.id ?? payload?.guild_id ?? '').trim();
    if (!guildId || !payload) return;

    const guild = this._ensureGuild(guildId);
    const ownerId = String(payload.owner_id ?? payload.ownerId ?? '').trim();
    if (ownerId) guild.ownerId = ownerId;
    const name = String(payload.name ?? '').trim();
    if (name) guild.name = name;

    if (Array.isArray(payload.roles)) {
      guild.roles = new Map();
      for (const raw of payload.roles) {
        const role = parseRole(raw);
        if (role) guild.roles.set(role.id, role);
      }
      guild.complete = guild.roles.size > 0;
    }

    if (Array.isArray(payload.channels)) {
      for (const channelId of guild.channels.keys()) this.channelIndex.delete(channelId);
      guild.channels = new Map();
      for (const raw of payload.channels) this._upsertChannel(raw, guildId);
    }

    if (Array.isArray(payload.members) && this.botUserId) {
      const self = payload.members.find((member) => memberUserId(member) === this.botUserId);
      if (self) guild.self = parseSelfMember(self);
    }

    const memberCount = readMemberCount(rawGuild);
    if (memberCount != null) this.memberCounts.set(guildId, memberCount);
  }

  _dropGuild(guildId: string): void {
    const guild = this.guilds.get(guildId);
    if (guild) {
      for (const channelId of guild.channels.keys()) this.channelIndex.delete(channelId);
    }
    this.guilds.delete(guildId);
    this.memberCounts.delete(guildId);
    this.timeoutNotices.delete(guildId);
  }

  _upsertChannel(raw: unknown, fallbackGuildId: string | null): void {
    const typed = (raw ?? {}) as {
      id?: unknown;
      guild_id?: unknown;
      type?: unknown;
      name?: unknown;
      bitrate?: unknown;
      permission_overwrites?: unknown;
    };
    const channelId = String(typed.id ?? '').trim();
    if (!channelId) return;
    const type = Number(typed.type);
    const guildId = String(typed.guild_id ?? fallbackGuildId ?? '').trim();
    if (!guildId || !Number.isInteger(type) || type === GUILD_CATEGORY || THREAD_TYPES.has(type)) {
      this._removeChannel(channelId);
      return;
    }

    const guild = this.guilds.get(guildId);
    if (!guild) return;
    const bitrate = Number(typed.bitrate);
    guild.channels.set(channelId, {
      id: channelId,
      guildId: guild.id,
      type,
      name: String(typed.name ?? '').trim(),
      bitrate: Number.isFinite(bitrate) && bitrate > 0 ? bitrate : null,
      permissionOverwrites: parseOverwrites(typed.permission_overwrites),
    });
    this.channelIndex.set(channelId, guild);
  }

  _removeChannel(channelId: string): void {
    if (!channelId) return;
    const guild = this.channelIndex.get(channelId);
    if (!guild) return;
    guild.channels.delete(channelId);
    this.channelIndex.delete(channelId);
  }

  _updateSelfMember(guildId: string, rawMember: unknown): void {
    if (!guildId || !this.botUserId || memberUserId(rawMember) !== this.botUserId) return;
    const guild = this.guilds.get(guildId);
    if (!guild) return;
    guild.self = parseSelfMember(rawMember);
  }

  _adjustMemberCount(guildId: string, delta: number): void {
    const current = guildId ? this.memberCounts.get(guildId) : undefined;
    if (current == null) return;
    this.memberCounts.set(guildId, Math.max(0, current + delta));
  }

  _upsertRole(guildId: unknown, rawRole: unknown): void {
    const safeGuildId = String(guildId ?? '').trim();
    const role = parseRole(rawRole);
    if (!safeGuildId || !role) return;
    this._ensureGuild(safeGuildId).roles.set(role.id, role);
  }
}
