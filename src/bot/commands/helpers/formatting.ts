import { ValidationError } from '../../../core/errors.ts';
import { buildEmbed, knownSourceLabel } from '../../messageFormatter.ts';
import { escapeMarkdown, maskedLink, relativeFromNow, subtext } from '../../fluxerMarkdown.ts';
import type { CommandDefinition, EmbedAuthor, MessagePayload } from '../../../types/core.ts';
import type { TranslationKey, Translator } from '../../../i18n/index.ts';
import {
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
  const titleRaw = compactTrackTitle(track?.title);
  const staticLength = prefix.length + by.length + duration.length + 7;
  const titleBudget = Math.max(16, Number.parseInt(String(maxChars), 10) - staticLength);
  const safeTitle = escapeMarkdown(truncateWithEllipsis(titleRaw, titleBudget));
  return `${prefix}**${safeTitle}** (${duration})${by}`;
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
  const title = escapeMarkdown(cleanTrackTitle(track));
  const linked = maskedLink(`**${title}**`, track?.url ?? null) || `**${title}**`;
  const artist = String(track?.artist ?? '').trim();
  return artist ? `${linked}, ${escapeMarkdown(artist)}` : linked;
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

export function trackLabelWithLink(track: TrackLike, t?: Translator) {
  const duration = String(track?.duration ?? (t ? t('common.unknown') : 'Unknown'));
  const title = escapeMarkdown(compactTrackTitle(track?.title));
  const linkedTitle = maskedLink(`**${title}**`, track?.url ?? null) || `**${title}**`;
  const requesterLabel = t ? t('common.requestedByLower') : 'requested by';
  const by = track?.requestedBy ? `, ${requesterLabel} <@${track.requestedBy}>` : '';
  return `${linkedTitle} (${duration})${by}`;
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

export function buildSessionStatusFooter(session: SessionLike, t?: Translator) {
  const onOff = (value: boolean | undefined) => (t ? t(value ? 'common.on' : 'common.off') : (value ? 'on' : 'off'));
  const params = {
    loop: String(session.player?.loopMode ?? 'off'),
    volume: session.player?.volumePercent ?? 100,
    dedupe: onOff(session.settings?.dedupeEnabled),
    stay: onOff(session.settings?.stayInVoiceEnabled),
  };
  if (t) return t('now.statusFooter', params);
  return `Loop ${params.loop}, volume ${params.volume}%, dedupe ${params.dedupe}, 24/7 ${params.stay}`;
}

export function formatQueuePage(session: SessionLike, page: number, t?: Translator) {
  const pending = session.player?.pendingTracks ?? [];
  const current = session.player?.displayTrack ?? session.player?.currentTrack;
  if (!current && pending.length === 0) return { description: t ? t('queue.empty') : 'Queue is empty.', fields: [] };

  const totalPages = Math.max(1, Math.ceil(pending.length / PENDING_PAGE_SIZE));
  const safePage = Math.max(1, Math.min(page, totalPages));
  const start = (safePage - 1) * PENDING_PAGE_SIZE;
  const pageItems = pending.slice(start, start + PENDING_PAGE_SIZE);
  const fields = [];

  if (current) {
    const durationSec = parseDurationToSeconds(current.duration);
    const progressSec = session.player?.getProgressSeconds?.() ?? 0;
    fields.push({
      name: t ? t('queue.nowPlaying') : 'Now Playing',
      value: joinLinesWithinLimit([
        trackLabelWithLink(current, t),
        buildProgressBar(progressSec, durationSec ?? Number.NaN, 12, { isLive: Boolean(current?.isLive), ...(t ? { t } : {}) }),
      ], EMBED_FIELD_TEXT_LIMIT, t),
    });
  }

  if (pageItems.length) {
    fields.push({
      name: t ? t('queue.upNext', { page: safePage, total: totalPages }) : `Up Next (Page ${safePage}/${totalPages})`,
      value: joinLinesWithinLimit(
        pageItems.map((track, i) => formatTrackListLine(track, start + i + 1, TRACK_LINE_MAX_CHARS, { includeRequester: false, ...(t ? { t } : {}) })),
        EMBED_FIELD_TEXT_LIMIT,
        t,
      ),
    });
  }

  const pendingDurationSec = sumTrackDurationsSeconds(pending);
  const footer = buildSessionStatusFooter(session, t);
  const currentRemainingSec = current?.isLive
    ? 0
    : Math.max(0, (parseDurationToSeconds(current?.duration) ?? 0) - (session.player?.getProgressSeconds?.() ?? 0));
  const endsAt = current?.isLive ? '' : formatEta(pendingDurationSec + currentRemainingSec);
  const summary = t
    ? t('queue.summary', { count: pending.length, remaining: formatSeconds(pendingDurationSec) })
    : `${pending.length} tracks, ${formatSeconds(pendingDurationSec)} left`;
  const endsSuffix = endsAt ? `, ${t ? t('queue.endsAt', { time: endsAt }) : `ends ${endsAt}`}` : '';

  return {
    description: `${summary}${endsSuffix}`,
    footer,
    fields,
  };
}

export function formatHistoryPage(session: SessionLike, page: number, t?: Translator) {
  const history = session.player?.historyTracks ?? [];
  if (!history.length) return { description: t ? t('history.empty') : 'No playback history yet.', fields: [] };

  const totalPages = Math.max(1, Math.ceil(history.length / HISTORY_PAGE_SIZE));
  const safePage = Math.max(1, Math.min(page, totalPages));
  const start = (safePage - 1) * HISTORY_PAGE_SIZE;
  const pageItems = history.slice().reverse().slice(start, start + HISTORY_PAGE_SIZE);

  return {
    description: t
      ? t('history.summary', { page: safePage, totalPages, count: history.length })
      : `Page ${safePage} of ${totalPages}, ${history.length} tracks`,
    fields: [{
      name: t ? t('history.recentlyPlayed') : 'Recently Played',
      value: joinLinesWithinLimit(
        pageItems.map((track, idx) => formatTrackListLine(track, start + idx + 1, TRACK_LINE_MAX_CHARS, t ? { t } : {})),
        EMBED_FIELD_TEXT_LIMIT,
        t,
      ),
    }],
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

export function buildCommandUsage(ctx: CommandUsageContext) {
  const { command: cmd, prefix, t } = ctx;

  const aliasLabel = t ? t('help.aliases') : 'aliases';
  const aliases = cmd.aliases?.length ? ` (${aliasLabel}: \`${cmd.aliases.join('`, `')}\`)` : '';
  return `\`${prefix}${cmd.usage}\` - ${commandDescription(cmd, t)}${aliases}`;
}

type HelpPayloadContext = {
  title: string;
  description: string;
};

export function buildHelpPayload(ctx: HelpPayloadContext): MessagePayload {
  return {
    embeds: [
      buildEmbed({
        title: ctx.title,
        description: ctx.description,
        footer: `Support: ${SUPPORT_SERVER_URL}, donate: ${DONATE_PAGE_URL}`,
      }),
    ],
    allowed_mentions: {
      parse: [],
      users: [],
      roles: [],
      replied_user: false,
    },
  };
}

type HelpPageContext = {
  prefix: string;
  registry: {
    list(): CommandDefinition[];
  };
  t?: Translator;
};

export function buildHelpPages(ctx: HelpPageContext): MessagePayload[] {
  const lines = ctx.registry.list().map((cmd) => buildCommandUsage({
    prefix: ctx.prefix,
    command: cmd,
    ...(ctx.t ? { t: ctx.t } : {}),
  }));

  const pageSize = 12;
  const pages: MessagePayload[] = [];
  const totalPages = Math.max(1, Math.ceil(lines.length / pageSize));

  for (let i = 0; i < totalPages; i += 1) {
    const slice = lines.slice(i * pageSize, (i + 1) * pageSize);
    pages.push(
      buildHelpPayload({
        title: ctx.t ? ctx.t('help.titlePaged', { current: i + 1, total: totalPages }) : `Help ${i + 1}/${totalPages}`,
        description: slice.join('\n').slice(0, 3900),
      })
    );
  }

  return pages;
}




