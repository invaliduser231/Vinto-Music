import { ValidationError } from '../../../core/errors.ts';
import { knownSourceLabel } from '../../messageFormatter.ts';
import { escapeMarkdown, maskedLink, relativeFromNow, subtext } from '../../fluxerMarkdown.ts';
import type { CommandCategory, CommandDefinition, EmbedAuthor, EmbedField } from '../../../types/core.ts';
import { createTranslator, type TranslationKey, type Translator } from '../../../i18n/index.ts';
import {
  DESCRIPTION_TEXT_LIMIT,
  EMBED_FIELD_TEXT_LIMIT,
  HISTORY_PAGE_SIZE,
  PENDING_PAGE_SIZE,
  DONATE_PAGE_URL,
  SUPPORT_SERVER_URL,
  TRACK_LINE_MAX_CHARS,
  VOICE_CHANNEL_PATTERN,
} from './constants.ts';

type TrackLike = {
  requestedBy?: string | null;
  duration?: string | null;
  title?: string | null;
  isLive?: boolean | null;
  url?: string | null;
  artist?: string | null;
  source?: string | null;
};

type SessionLike = {
  player?: {
    pendingTracks?: TrackLike[];
    displayTrack?: TrackLike | null;
    currentTrack?: TrackLike | null;
    getProgressSeconds?: () => number;
    loopMode?: string;
    volumePercent?: number;
    defaultVolumePercent?: number;
    historyTracks?: TrackLike[];
  };
  settings?: {
    dedupeEnabled?: boolean;
    stayInVoiceEnabled?: boolean;
  };
};

function truncateWithEllipsis(text: unknown, maxChars: number | string) {
  const value = String(text ?? '');
  const limit = Number.parseInt(String(maxChars), 10);
  if (!Number.isFinite(limit) || limit <= 0) return '';
  if (value.length <= limit) return value;
  if (limit <= 3) return '.'.repeat(limit);
  return `${value.slice(0, limit - 3)}...`;
}

export function compactTrackTitle(title: unknown) {
  let value = String(title ?? '').trim() || 'Unknown title';
  value = value.replace(/^[\[({<【❰「『].*?[\])}>】❱」』]\s*/u, '');
  value = value.replace(/\s*[\[(](official (music )?video|official audio|official lyric video|lyric video|lyrics?|visualizer|audio|hd)[\])]\s*/gi, '');
  value = value.replace(/\s+-\s+(official (music )?video|official audio|visualizer|audio|lyrics?)$/gi, '');
  value = value.replace(/\s{2,}/g, ' ').trim();
  return value || 'Unknown title';
}

function formatTrackListLine(
  track: TrackLike,
  index: number | null = null,
  maxChars: number = TRACK_LINE_MAX_CHARS,
  options: { includeRequester?: boolean; t?: Translator } = {},
) {
  const prefix = Number.isFinite(index) ? `${index}. ` : '';
  const requesterLabel = options.t ? options.t('common.requestedByLower') : 'requested by';
  const by = options.includeRequester !== false && track?.requestedBy ? `, ${requesterLabel} <@${track.requestedBy}>` : '';
  const duration = String(track?.duration ?? (options.t ? options.t('common.unknown') : 'Unknown'));
  const artistRaw = String(track?.artist ?? '').trim();
  const titleRaw = cleanTrackTitle(track);
  const artist = artistRaw ? `, ${escapeMarkdown(truncateWithEllipsis(artistRaw, 40))}` : '';
  const staticLength = prefix.length + by.length + duration.length + artist.length + 7;
  const titleBudget = Math.max(16, Number.parseInt(String(maxChars), 10) - staticLength);
  const safeTitle = escapeMarkdown(truncateWithEllipsis(titleRaw, titleBudget));
  return `${prefix}**${safeTitle}**${artist} (${duration})${by}`;
}

export function joinLinesWithinLimit(lines: unknown[], maxChars: number = EMBED_FIELD_TEXT_LIMIT, t?: Translator) {
  const normalized = Array.isArray(lines) ? lines.map((line) => String(line ?? '').trim()).filter(Boolean) : [];
  if (!normalized.length) return '-';

  const limit = Number.parseInt(String(maxChars), 10);
  const safeLimit = Number.isFinite(limit) && limit > 0 ? limit : EMBED_FIELD_TEXT_LIMIT;
  const kept = [];
  let used = 0;

  for (const line of normalized) {
    const separatorLength = kept.length > 0 ? 1 : 0;
    const nextLength = used + separatorLength + line.length;
    if (nextLength > safeLimit) break;
    kept.push(line);
    used = nextLength;
  }

  if (!kept.length) return truncateWithEllipsis(normalized[0], safeLimit);

  let hidden = normalized.length - kept.length;
  while (hidden > 0) {
    const suffix = `\n${t ? t('common.andMore', { count: hidden }) : `...and ${hidden} more`}`;
    const body = kept.join('\n');
    if (body.length + suffix.length <= safeLimit) {
      return `${body}${suffix}`;
    }
    if (kept.length <= 1) break;
    kept.pop();
    hidden = normalized.length - kept.length;
  }

  return kept.join('\n');
}

export function parseVoiceChannelArgument(args: string[] | null | undefined) {
  if (!args?.length) return { channelId: null, rest: args ?? [] };

  const first = args[0];
  const mention = String(first).match(VOICE_CHANNEL_PATTERN);
  if (mention) return { channelId: mention[1], rest: args.slice(1) };
  if (/^\d{10,}$/.test(String(first))) return { channelId: String(first), rest: args.slice(1) };
  return { channelId: null, rest: args };
}

export function cleanTrackTitle(track: TrackLike | null | undefined) {
  const title = compactTrackTitle(track?.title);
  const artist = String(track?.artist ?? '').trim();
  if (!artist) return title;
  const prefix = `${artist.toLowerCase()} - `;
  if (!title.toLowerCase().startsWith(prefix)) return title;
  return title.slice(prefix.length).trim() || title;
}

export function trackHeadline(track: TrackLike | null | undefined) {
  const title = escapeMarkdown(truncateWithEllipsis(cleanTrackTitle(track), 200));
  const linked = maskedLink(`**${title}**`, track?.url ?? null) || `**${title}**`;
  const artist = String(track?.artist ?? '').trim();
  return artist ? `${linked}, ${escapeMarkdown(artist)}` : linked;
}

export function formatSearchResult(track: TrackLike, index: number): string {
  const title = cleanTrackTitle(track);
  const safeTitle = escapeMarkdown(truncateWithEllipsis(title, 72));
  const details = [
    escapeMarkdown(String(track?.artist ?? '').trim()),
    String(track?.duration ?? '').trim(),
    knownSourceLabel(track?.source),
  ].filter(Boolean).join(', ');
  const line = `**${index}.** ${maskedLink(safeTitle, track?.url ?? null) || safeTitle}`;
  return details ? `${line}\n${subtext(details)}` : line;
}

export function trackLabel(track: TrackLike) {
  const duration = String(track?.duration ?? '').trim();
  return duration ? `${trackHeadline(track)} (${duration})` : trackHeadline(track);
}

type QueuePlayerLike = {
  pendingTracks?: TrackLike[];
  displayTrack?: TrackLike | null;
  currentTrack?: TrackLike | null;
  getProgressSeconds?: () => number;
  loopMode?: string;
};

export function queuedTrackPosition(player: QueuePlayerLike | null | undefined, track: TrackLike | null | undefined, t: Translator): string {
  if (!player || !track) return '';
  const pending = player.pendingTracks ?? [];
  const index = pending.indexOf(track);
  if (index < 0) return '';

  const position = index + 1;
  const current = player.displayTrack ?? player.currentTrack ?? null;
  const currentTotal = current ? parseDurationToSeconds(current.duration) : 0;
  const ahead = pending.slice(0, index).map((item) => parseDurationToSeconds(item?.duration));
  const canEstimate = player.loopMode !== 'track'
    && !current?.isLive
    && currentTotal != null
    && ahead.every((value) => value != null);
  if (!canEstimate) return t('play.position', { position });

  const currentRemaining = current ? Math.max(0, (currentTotal ?? 0) - (player.getProgressSeconds?.() ?? 0)) : 0;
  const waitSec = currentRemaining + ahead.reduce<number>((sum, value) => sum + (value ?? 0), 0);
  const time = formatEta(waitSec);
  return time ? t('play.positionEta', { position, time }) : t('play.position', { position });
}

export function queuedTrackText(t: Translator, player: QueuePlayerLike | null | undefined, track: TrackLike | null | undefined, key: 'play.queuedShort' | 'playnext.queuedNext' = 'play.queuedShort'): string {
  const line = t(key, { track: trackHeadline(track) });
  const detail = subtext(queuedTrackPosition(player, track, t));
  return detail ? `${line}\n${detail}` : line;
}


export function formatEta(remainingSeconds: number | null | undefined): string {
  const remaining = Number(remainingSeconds);
  if (!Number.isFinite(remaining) || remaining <= 0) return '';
  return relativeFromNow(remaining);
}

export function buildTrackAuthor(track: TrackLike): EmbedAuthor | null {
  const artist = String(track?.artist ?? '').trim();
  if (!artist) return null;

  const author: EmbedAuthor = { name: escapeMarkdown(artist) };
  const url = String(track?.url ?? '').trim();
  if (/^https?:\/\//i.test(url)) author.url = url;
  return author;
}

export function buildNowPlayingDetails(
  t: Translator,
  track: TrackLike,
  options: { voiceChannelId?: string | null; scrobbling?: string | null } = {},
): string {
  const user = String(track?.requestedBy ?? '').trim();
  const channel = String(options.voiceChannelId ?? '').trim();
  const who = user
    ? (channel
      ? t('np.requestedByIn', { user: `<@${user}>`, channel: `<#${channel}>` })
      : t('np.requestedBy', { user: `<@${user}>` }))
    : (channel ? t('np.autoplayIn', { channel: `<#${channel}>` }) : t('np.autoplay'));
  const duration = track?.isLive ? t('card.live').toLocaleLowerCase() : String(track?.duration ?? '').trim();
  const source = knownSourceLabel(track?.source);
  return [source, duration, who, options.scrobbling]
    .map((part) => String(part ?? '').trim())
    .filter(Boolean)
    .join(', ');
}

export function parseDurationToSeconds(value: unknown) {
  if (!value || typeof value !== 'string') return null;
  if (value.toLowerCase() === 'unknown') return null;

  const parts = value.split(':').map((part) => Number.parseInt(part, 10));
  if (!parts.every((part) => Number.isFinite(part) && part >= 0)) return null;
  if (parts.length === 2) return (parts[0] ?? 0) * 60 + (parts[1] ?? 0);
  if (parts.length === 3) return ((parts[0] ?? 0) * 3600) + ((parts[1] ?? 0) * 60) + (parts[2] ?? 0);
  return null;
}

const SEEK_UNIT_SECONDS: Record<string, number> = { h: 3600, m: 60, s: 1 };

export function parseSeekTargetSeconds(value: unknown): number | null {
  const raw = String(value ?? '').trim().toLowerCase().replace(/\s+/g, '');
  if (!raw) return null;

  if (/^\d+$/.test(raw)) return Number.parseInt(raw, 10);
  if (/^\d+(:\d{1,2}){1,2}$/.test(raw)) return parseDurationToSeconds(raw);
  if (!/^(\d+(\.\d+)?[hms])+$/.test(raw)) return null;

  let total = 0;
  const seen = new Set<string>();
  for (const [, amount, unit] of raw.matchAll(/(\d+(?:\.\d+)?)([hms])/g)) {
    if (!unit || seen.has(unit)) return null;
    seen.add(unit);
    total += Number(amount) * (SEEK_UNIT_SECONDS[unit] ?? 0);
  }

  return Number.isFinite(total) ? Math.floor(total) : null;
}

export function formatSeconds(seconds: number) {
  const safe = Math.max(0, Math.floor(seconds));
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function formatUptimeCompact(totalSeconds: number) {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const days = Math.floor(safe / 86_400);
  const hours = Math.floor((safe % 86_400) / 3_600);
  const minutes = Math.floor((safe % 3_600) / 60);
  const secs = safe % 60;

  const parts = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0 || parts.length) parts.push(`${hours}h`);
  if (minutes > 0 || parts.length) parts.push(`${minutes}m`);
  parts.push(`${secs}s`);
  return parts.join(' ');
}

export function buildProgressBar(
  positionSec: number,
  totalSec: number,
  size: number = 16,
  options: { isLive?: boolean; t?: Translator; codeTimes?: boolean } = { isLive: false }
) {
  const isLive = options?.isLive === true;
  const time = (value: number) => (options?.codeTimes ? `\`${formatSeconds(value)}\`` : formatSeconds(value));
  if (!Number.isFinite(totalSec) || totalSec <= 0) {
    const t = options?.t;
    const label = isLive ? (t ? t('card.live') : 'Live') : (t ? t('common.unknown') : 'Unknown');
    return `${time(positionSec)}, ${label.toLocaleLowerCase()}`;
  }

  const clamped = Math.max(0, Math.min(positionSec, totalSec));
  const progress = clamped / totalSec;
  const marker = Math.min(size - 1, Math.max(0, Math.floor(progress * (size - 1))));
  const chars = [];
  for (let i = 0; i < size; i += 1) chars.push(i === marker ? '●' : '━');
  return `${time(clamped)} ${chars.join('')} ${time(totalSec)}`;
}

function sumTrackDurationsSeconds(tracks: TrackLike[]) {
  let total = 0;
  for (const track of tracks) {
    const parsed = parseDurationToSeconds(track?.duration);
    if (parsed != null) total += parsed;
  }
  return total;
}

export type ListPage = {
  title: string;
  description: string;
  footer: string | null;
};

function nonDefaultQueueSettings(session: SessionLike, t: Translator): string[] {
  const player = session.player;
  const settings: string[] = [];
  if (player?.loopMode === 'track') settings.push(t('queue.loopTrack'));
  if (player?.loopMode === 'queue') settings.push(t('queue.loopQueue'));
  if (session.settings?.stayInVoiceEnabled) settings.push(t('queue.stayOn'));
  if (session.settings?.dedupeEnabled) settings.push(t('queue.dedupeOn'));
  const volume = player?.volumePercent ?? 100;
  if (volume !== (player?.defaultVolumePercent ?? 100)) settings.push(t('queue.volume', { percent: volume }));
  return settings;
}

function playingLine(session: SessionLike, current: TrackLike, t: Translator): string {
  const totalSec = parseDurationToSeconds(current.duration);
  const progressSec = session.player?.getProgressSeconds?.() ?? 0;
  const progress = current.isLive || totalSec == null
    ? buildProgressBar(progressSec, Number.NaN, 0, { isLive: Boolean(current.isLive), t })
    : t('queue.progressOf', { position: formatSeconds(Math.min(progressSec, totalSec)), total: formatSeconds(totalSec) });
  const requester = String(current.requestedBy ?? '').trim();
  return [
    t('queue.playing'),
    progress,
    requester ? t('np.requestedBy', { user: `<@${requester}>` }) : '',
  ].filter(Boolean).join(', ');
}

export function formatQueuePage(session: SessionLike, page: number, t: Translator = createTranslator()): ListPage {
  const pending = session.player?.pendingTracks ?? [];
  const current = session.player?.displayTrack ?? session.player?.currentTrack;
  const title = t('queue.title');
  if (!current && pending.length === 0) return { title, description: t('queue.empty'), footer: null };

  const totalPages = Math.max(1, Math.ceil(pending.length / PENDING_PAGE_SIZE));
  const safePage = Math.max(1, Math.min(page, totalPages));
  const start = (safePage - 1) * PENDING_PAGE_SIZE;
  const pageItems = pending.slice(start, start + PENDING_PAGE_SIZE);
  const lines: string[] = [];

  if (current) {
    lines.push(trackHeadline(current), subtext(playingLine(session, current, t)));
  }

  if (pageItems.length) {
    if (lines.length) lines.push('');
    lines.push(`**${t('card.upNext')}**`);
    lines.push(...pageItems.map((track, i) => formatTrackListLine(track, start + i + 1, TRACK_LINE_MAX_CHARS, { includeRequester: false, t })));
  }

  const pendingDurationSec = sumTrackDurationsSeconds(pending);
  const currentRemainingSec = current?.isLive
    ? 0
    : Math.max(0, (parseDurationToSeconds(current?.duration) ?? 0) - (session.player?.getProgressSeconds?.() ?? 0));
  const endsAt = current?.isLive ? '' : formatEta(pendingDurationSec + currentRemainingSec);
  const summary = [
    pending.length ? t('queue.summary', { count: pending.length, remaining: formatSeconds(pendingDurationSec) }) : '',
    pending.length && endsAt ? t('queue.endsAt', { time: endsAt }) : '',
    ...nonDefaultQueueSettings(session, t),
  ].filter(Boolean).join(', ');

  const body = joinLinesWithinLimit(lines, DESCRIPTION_TEXT_LIMIT, t);
  return {
    title,
    description: summary ? `${body}\n\n${subtext(summary)}` : body,
    footer: totalPages > 1 ? t('common.pageOf', { current: safePage, total: totalPages }) : null,
  };
}

export function formatHistoryLines(tracks: TrackLike[], start: number, t: Translator): string {
  return joinLinesWithinLimit(
    tracks.map((track, idx) => formatTrackListLine(track, start + idx + 1, TRACK_LINE_MAX_CHARS, { t })),
    DESCRIPTION_TEXT_LIMIT,
    t,
  );
}

export function formatHistoryPage(session: SessionLike, page: number, t: Translator = createTranslator()): ListPage {
  const history = session.player?.historyTracks ?? [];
  const title = t('history.recentlyPlayed');
  if (!history.length) return { title, description: t('history.empty'), footer: null };

  const totalPages = Math.max(1, Math.ceil(history.length / HISTORY_PAGE_SIZE));
  const safePage = Math.max(1, Math.min(page, totalPages));
  const start = (safePage - 1) * HISTORY_PAGE_SIZE;
  const pageItems = history.slice().reverse().slice(start, start + HISTORY_PAGE_SIZE);

  return {
    title,
    description: `${formatHistoryLines(pageItems, start, t)}\n\n${subtext(t('common.trackCount', { count: history.length }))}`,
    footer: totalPages > 1 ? t('common.pageOf', { current: safePage, total: totalPages }) : null,
  };
}

export function parseRequiredInteger(value: unknown, label: TranslationKey, t: Translator) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed)) throw new ValidationError(t('errors.mustBeInteger', { field: t(label) }));
  return parsed;
}

export function parseOnOff(value: unknown, fallback: boolean | null = null) {
  if (value == null) return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (['on', 'true', '1', 'yes', 'enable', 'enabled'].includes(normalized)) return true;
  if (['off', 'false', '0', 'no', 'disable', 'disabled'].includes(normalized)) return false;
  return fallback;
}

export function normalizeIndex(value: unknown, label: TranslationKey, t: Translator) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new ValidationError(t('errors.mustBePositiveInteger', { field: t(label) }));
  }
  return parsed;
}

export function createCommand<T extends CommandDefinition>(definition: T): Readonly<T> {
  return Object.freeze(definition);
}

type CommandUsageContext = {
  prefix: string;
  command: CommandDefinition;
  t?: Translator;
};

export function commandDescription(command: CommandDefinition, t?: Translator): string {
  const translated = t?.optional(`cmd.${String(command.name)}.description`);
  return translated ?? String(command.description ?? '');
}

export const COMMAND_CATEGORIES: readonly CommandCategory[] = [
  'playback',
  'queue',
  'sound',
  'library',
  'lastfm',
  'stats',
  'settings',
  'vinto',
];

const CATEGORY_KEYS: Record<CommandCategory, TranslationKey> = {
  playback: 'help.category.playback',
  queue: 'help.category.queue',
  sound: 'help.category.sound',
  library: 'help.category.library',
  lastfm: 'help.category.lastfm',
  stats: 'help.category.stats',
  settings: 'help.category.settings',
  vinto: 'help.category.vinto',
};

type HelpRegistry = {
  list(): CommandDefinition[];
  listByRegistration?(): CommandDefinition[];
};

export type HelpContent = {
  title: string;
  description: string;
  fields: EmbedField[];
};

function orderedCommands(registry: HelpRegistry): CommandDefinition[] {
  return registry.listByRegistration?.() ?? registry.list();
}

function commandsIn(registry: HelpRegistry, category: CommandCategory): CommandDefinition[] {
  return orderedCommands(registry).filter((command) => command.category === category);
}

export function buildHelpOverview(ctx: CommandUsageContext & { registry: HelpRegistry; t: Translator }): HelpContent {
  const { prefix, t } = ctx;
  const hint = t('help.overviewHint', {
    command: `\`${prefix}help play\``,
    support: maskedLink(t('support.title'), SUPPORT_SERVER_URL),
    donate: maskedLink(t('help.donateLink'), DONATE_PAGE_URL),
  });
  const fields = COMMAND_CATEGORIES
    .map((category) => ({
      name: t(CATEGORY_KEYS[category]),
      value: commandsIn(ctx.registry, category).map((command) => `\`${command.name}\``).join(' '),
    }))
    .filter((field) => field.value);
  return { title: t('help.commandsTitle'), description: subtext(hint), fields };
}

export function buildCommandHelp(ctx: CommandUsageContext & { registry: HelpRegistry; t: Translator }): HelpContent {
  const { command, prefix, t } = ctx;
  const aliases = (command.aliases ?? []).map((alias) => `\`${prefix}${alias}\``);
  const category = command.category ?? null;
  const siblings = category ? commandsIn(ctx.registry, category) : [];
  const index = siblings.findIndex((entry) => entry.name === command.name);
  const neighbours = [...siblings.slice(index + 1), ...siblings.slice(0, Math.max(0, index))]
    .slice(0, 3)
    .map((entry) => `\`${entry.name}\``);
  const extra = [
    aliases.length ? t('help.also', { aliases: aliases.join(', ') }) : '',
    category && neighbours.length
      ? t('help.inCategory', { category: t(CATEGORY_KEYS[category]), siblings: neighbours.join(', ') })
      : '',
  ].filter(Boolean).join(' ');
  const hintKey = typeof command.usageHintKey === 'string' ? command.usageHintKey : null;
  const hint = hintKey ? t.optional(hintKey) : null;

  return {
    title: command.name,
    description: [
      commandDescription(command, t),
      `\`${prefix}${command.usage ?? command.name}\``,
      subtext(extra),
      subtext(hint),
    ].filter(Boolean).join('\n'),
    fields: [],
  };
}




