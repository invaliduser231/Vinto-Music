const DEFAULT_CDN_BASE = 'https://fluxerusercontent.com';
const DEFAULT_STATIC_BASE = 'https://fluxerstatic.com';

export type DashboardMemberProfile = {
  id: string;
  username: string;
  avatarUrl: string;
};

type LooseRecord = Record<string, unknown>;

function asRecord(value: unknown): LooseRecord | null {
  if (!value || typeof value !== 'object') return null;
  return value as LooseRecord;
}

const MEMBER_PROFILE_AVATAR_UNSET = 1;

function defaultAvatarUrl(userId: string): string {
  if (!/^\d+$/.test(userId)) return `${DEFAULT_STATIC_BASE}/avatars/0.png`;
  const index = Number(BigInt(userId) % 6n);
  return `${DEFAULT_STATIC_BASE}/avatars/${index}.png`;
}

function mediaBase(cdnBase?: string | null): string {
  return (cdnBase?.trim() || DEFAULT_CDN_BASE).replace(/\/+$/, '');
}

function imageExtension(hash: string): string {
  return hash.startsWith('a_') ? 'gif' : 'png';
}

export function buildMemberAvatarUrl(
  userId: string,
  avatarHash: string | null | undefined,
  cdnBase?: string | null,
): string {
  const id = String(userId ?? '').trim();
  const hash = String(avatarHash ?? '').trim();
  if (id && hash) {
    return `${mediaBase(cdnBase)}/avatars/${id}/${hash}.${imageExtension(hash)}`;
  }
  return defaultAvatarUrl(id);
}

export function buildGuildMemberAvatarUrl(
  guildId: string,
  userId: string,
  avatarHash: string,
  cdnBase?: string | null,
): string {
  return `${mediaBase(cdnBase)}/guilds/${guildId}/users/${userId}/avatars/${avatarHash}.${imageExtension(avatarHash)}`;
}

function readText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return value.trim() || null;
}

export function parseMemberProfile(
  member: unknown,
  cdnBase?: string | null,
  guildId?: string | null,
): DashboardMemberProfile | null {
  const root = asRecord(member);
  if (!root) return null;

  const nestedUser = asRecord(root.user);
  const user = nestedUser ?? root;
  const id = String(user.id ?? root.id ?? '').trim();
  if (!id) return null;

  const nick = nestedUser ? readText(root.nick) : null;
  const username = nick
    ?? readText(user.global_name)
    ?? readText(user.username)
    ?? readText(user.name)
    ?? id;

  const profileFlags = Number(root.profile_flags ?? 0);
  const avatarUnset = nestedUser !== null && (profileFlags & MEMBER_PROFILE_AVATAR_UNSET) !== 0;
  const memberAvatar = nestedUser ? readText(root.avatar) : null;
  const userAvatar = readText(user.avatar);
  const safeGuildId = String(guildId ?? '').trim();

  let avatarUrl: string;
  if (avatarUnset) {
    avatarUrl = defaultAvatarUrl(id);
  } else if (memberAvatar && safeGuildId) {
    avatarUrl = buildGuildMemberAvatarUrl(safeGuildId, id, memberAvatar, cdnBase);
  } else {
    avatarUrl = buildMemberAvatarUrl(id, userAvatar, cdnBase);
  }

  return { id, username, avatarUrl };
}

export function collectRequesterIds(payload: {
  nowPlaying?: { requestedBy?: string | null } | null;
  queue?: Array<{ requestedBy?: string | null }>;
  listeners?: Array<{ id?: string | null }>;
}): string[] {
  const ids = new Set<string>();
  const nowPlayingId = String(payload.nowPlaying?.requestedBy ?? '').trim();
  if (nowPlayingId) ids.add(nowPlayingId);
  for (const track of payload.queue ?? []) {
    const requesterId = String(track.requestedBy ?? '').trim();
    if (requesterId) ids.add(requesterId);
  }
  for (const listener of payload.listeners ?? []) {
    const listenerId = String(listener.id ?? '').trim();
    if (listenerId) ids.add(listenerId);
  }
  return [...ids];
}

export function applyRequesterProfiles(
  payload: {
    nowPlaying: ({
      requestedBy: string | null;
      requestedByName?: string | null;
      requestedByAvatarUrl?: string | null;
    }) | null;
    queue: Array<{
      requestedBy: string | null;
      requestedByName?: string | null;
      requestedByAvatarUrl?: string | null;
    }>;
    listeners?: Array<{
      id: string;
      name?: string | null;
      avatarUrl?: string | null;
    }>;
  },
  profiles: Map<string, DashboardMemberProfile>,
): void {
  const enrich = (track: {
    requestedBy: string | null;
    requestedByName?: string | null;
    requestedByAvatarUrl?: string | null;
  }) => {
    const requesterId = String(track.requestedBy ?? '').trim();
    if (!requesterId) return;
    const profile = profiles.get(requesterId);
    if (!profile) return;
    track.requestedByName = profile.username;
    track.requestedByAvatarUrl = profile.avatarUrl;
  };

  if (payload.nowPlaying) enrich(payload.nowPlaying);
  for (const track of payload.queue) enrich(track);

  for (const listener of payload.listeners ?? []) {
    const profile = profiles.get(String(listener.id ?? '').trim());
    if (!profile) continue;
    listener.name = profile.username;
    listener.avatarUrl = profile.avatarUrl;
  }
}
