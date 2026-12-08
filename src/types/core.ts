export type BivariantCallback<TArgs extends unknown[] = unknown[], TResult = unknown> = {
  bivarianceHack(...args: TArgs): TResult;
}['bivarianceHack'];

export type Dict<T = unknown> = Record<string, T>;

export interface LoggerLike {
  debug?: (message: string, context?: Dict) => void;
  info?: (message: string, context?: Dict) => void;
  warn?: (message: string, context?: Dict) => void;
  error?: (message: string, context?: Dict) => void;
  child?: (childName: string) => LoggerLike;
}

export interface EmbedField {
  name: string;
  value: string;
  inline?: boolean;
}

export interface EmbedImage {
  url: string;
}

export interface EmbedFooter {
  text: string;
  icon_url?: string;
}

export interface EmbedAuthor {
  name: string;
  url?: string;
  icon_url?: string;
}

export interface EmbedPayload {
  color: number;
  timestamp?: string;
  title?: string;
  url?: string;
  description?: string;
  author?: EmbedAuthor;
  fields?: EmbedField[];
  thumbnail?: EmbedImage;
  image?: EmbedImage;
  footer?: EmbedFooter;
}

export interface ReplyOptions {
  replyToMessageId: string;
  replyToChannelId?: string | undefined;
  replyToGuildId?: string | undefined;
  mentionRepliedUser?: boolean | undefined;
}

export interface MessageReference {
  message_id: string;
  channel_id?: string | undefined;
  guild_id?: string | undefined;
}

export interface AllowedMentions {
  parse: string[];
  users: string[];
  roles: string[];
  replied_user: boolean;
}

export interface MessagePayload {
  content?: string | null | undefined;
  embeds?: EmbedPayload[] | undefined;
  allowed_mentions?: AllowedMentions | undefined;
  message_reference?: MessageReference | undefined;
  nonce?: string | undefined;
  flags?: number | undefined;
  [key: string]: unknown;
}

export interface ResponderEmbedOptions {
  title?: string | null;
  minimalMode?: boolean;
  silent?: boolean;
  footer?: string | null;
  thumbnailUrl?: string | null;
  imageUrl?: string | null;
  author?: EmbedAuthor | null;
  url?: string | null;
  footerIconUrl?: string | null;
  color?: number | null;
}

export interface RestLike {
  sendMessage: (channelId: string, payload: MessagePayload) => Promise<unknown>;
}

export interface ParsedCommand {
  name: string;
  args: string[];
  rawArgs: string;
}

export type CommandCategory = 'playback' | 'queue' | 'sound' | 'library' | 'lastfm' | 'stats' | 'settings' | 'vinto';

export interface CommandDefinition {
  name: string;
  category?: CommandCategory;
  aliases?: string[];
  description?: string;
  usage?: string;
  usageHintKey?: string;
  hidden?: boolean;
  execute?: BivariantCallback<unknown[], unknown>;
  [key: string]: unknown;
}

export interface MessageLike {
  id?: string;
  message_id?: string;
  channel_id?: string;
  channelId?: string;
  guild_id?: string;
  guildId?: string;
  [key: string]: unknown;
}

export interface TrackLike {
  title?: string;
  duration?: string;
  requestedBy?: string | null;
  [key: string]: unknown;
}
