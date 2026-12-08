export const STAGE_CONTROLLED_COMMANDS = new Set([
  'join',
  'leave',
  'play',
  'playnext',
  'search',
  'pick',
  'skip',
  'skipto',
  'voteskip',
  'pause',
  'resume',
  'seek',
  'previous',
  'replay',
  'remove',
  'clear',
  'move',
  'shuffle',
  'loop',
  'volume',
  'filter',
  'eq',
  'tempo',
  'pitch',
  'radio',
  'station',
  'mood',
  'party',
  'import',
  'favplay',
  'fmplay',
  'autoplay',
  'handoff',
]);

const PLAYLIST_PLAYBACK_SUBCOMMANDS = new Set(['play']);

type StageAccessVoiceStore = {
  guildHasStageChannel?: (guildId: string) => boolean;
  isStageAudience?: (guildId: string, userId: string) => boolean;
  stageAudienceChannel?: (guildId: string, userId: string) => string | null;
  lookupVoiceChannel?: (
    guildId: string,
    userId: string,
    rest: { getVoiceState?: (guildId: string, userId: string) => Promise<unknown> } | null | undefined,
  ) => Promise<string | null>;
};

type StageAccessPermissions = {
  canMemberModerateStage?: (
    guildId: string,
    channelId: string,
    userId: string,
    roleIds?: readonly string[] | null,
  ) => Promise<boolean | null>;
};

export function isStageControlledCommand(commandName: string, args: string[] = []): boolean {
  const name = String(commandName ?? '').trim().toLowerCase();
  if (STAGE_CONTROLLED_COMMANDS.has(name)) return true;
  if (name !== 'playlist') return false;
  return PLAYLIST_PLAYBACK_SUBCOMMANDS.has(String(args[0] ?? '').trim().toLowerCase());
}

export async function blockedStageChannel(options: {
  guildId: string | null;
  userId: string | null;
  roleIds?: readonly string[] | null;
  voiceStateStore: StageAccessVoiceStore;
  permissionService: StageAccessPermissions | null;
  rest: { getVoiceState?: (guildId: string, userId: string) => Promise<unknown> } | null | undefined;
}): Promise<string | null> {
  const { guildId, userId, roleIds, voiceStateStore, permissionService, rest } = options;
  if (!guildId || !userId || !voiceStateStore.isStageAudience) return null;
  if (voiceStateStore.guildHasStageChannel?.(guildId) === false) return null;

  await voiceStateStore.lookupVoiceChannel?.(guildId, userId, rest).catch(() => null);
  if (!voiceStateStore.isStageAudience(guildId, userId)) return null;

  const channelId = voiceStateStore.stageAudienceChannel?.(guildId, userId) ?? null;
  if (!channelId) return null;

  const moderator = await permissionService?.canMemberModerateStage?.(guildId, channelId, userId, roleIds ?? null).catch(() => null);
  return moderator === true ? null : channelId;
}
