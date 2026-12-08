export const MENTION_PREFERENCE = {
  NO_PREFERENCE: 0,
  PREFER_MENTION: 1,
  PREFER_NO_MENTION: 2,
} as const;

type MentionFlagSource = {
  mention_flags?: unknown;
} | null | undefined;

type MessageWithAuthor = {
  author?: MentionFlagSource;
  member?: MentionFlagSource;
  [key: string]: unknown;
} | null | undefined;

function readPreference(source: MentionFlagSource): number {
  const value = Number(source?.mention_flags ?? MENTION_PREFERENCE.NO_PREFERENCE);
  return value === MENTION_PREFERENCE.PREFER_MENTION || value === MENTION_PREFERENCE.PREFER_NO_MENTION
    ? value
    : MENTION_PREFERENCE.NO_PREFERENCE;
}

export function prefersReplyMention(message: MessageWithAuthor): boolean {
  const memberPreference = readPreference(message?.member as MentionFlagSource);
  const preference = memberPreference !== MENTION_PREFERENCE.NO_PREFERENCE
    ? memberPreference
    : readPreference(message?.author as MentionFlagSource);
  return preference === MENTION_PREFERENCE.PREFER_MENTION;
}
