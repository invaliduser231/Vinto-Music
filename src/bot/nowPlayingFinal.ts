import type { MessagePayload } from '../types/core.ts';

export type NowPlayingMessageRecord = {
  channelId: string;
  messageId: string;
  isCard?: boolean;
  payload?: MessagePayload;
};

const NO_MENTIONS = { parse: [], users: [], roles: [], replied_user: false };

export function buildFinalNowPlayingPayload(
  entry: NowPlayingMessageRecord,
  statusText: string,
  finalTitle: string,
): MessagePayload | null {
  const status = String(statusText ?? '').trim();
  if (!entry.payload || !status) return null;

  if (entry.isCard) {
    const content = [String(entry.payload.content ?? '').trim(), status].filter(Boolean).join('\n');
    return { content, allowed_mentions: NO_MENTIONS };
  }

  const embed = entry.payload.embeds?.[0];
  if (!embed) return null;
  const description = [String(embed.description ?? '').trim(), status].filter(Boolean).join('\n');
  return {
    embeds: [{ ...embed, title: finalTitle, description: description.slice(0, 4096) }],
    allowed_mentions: NO_MENTIONS,
  };
}
