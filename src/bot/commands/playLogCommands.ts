import { ValidationError } from '../../core/errors.ts';
import { escapeMarkdown, maskedLink, subtext, timestampTag } from '../fluxerMarkdown.ts';
import { cleanTrackTitle, joinLinesWithinLimit } from './helpers/formatting.ts';
import { DESCRIPTION_TEXT_LIMIT } from './helpers/constants.ts';
import type { Translator } from '../../i18n/index.ts';
import { createCommand, ensureGuild } from './commandHelpers.ts';
import type { CommandContextLike } from './helpers/types.ts';
import type { CommandRegistry } from '../commandRegistry.ts';
import type { PlayLogStore } from '../services/playLogStore.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const NAMED_PERIODS: Record<string, number | null> = {
  '24h': 1,
  day: 1,
  week: 7,
  month: 30,
  year: 365,
  all: null,
};

export type ChartPeriod = { days: number | null; global: boolean; userId: string | null };

export function parseChartArgs(args: string[], defaultDays: number | null): ChartPeriod {
  let days = defaultDays;
  let global = false;
  let userId: string | null = null;
  for (const raw of args) {
    const arg = String(raw ?? '').trim().toLowerCase();
    if (!arg) continue;
    if (arg === 'global') {
      global = true;
      continue;
    }
    if (arg in NAMED_PERIODS) {
      days = NAMED_PERIODS[arg] ?? null;
      continue;
    }
    const mention = /^<@!?(\d{6,})>$/.exec(arg) ?? /^(\d{6,})$/.exec(arg);
    if (mention?.[1]) {
      userId = mention[1];
      continue;
    }
    const number = Number.parseInt(arg, 10);
    if (/^\d+d?$/.test(arg) && number > 0) {
      days = Math.min(400, number);
      continue;
    }
    throw new ValidationError(`Unknown period ${arg}`, { translationKey: 'charts.badPeriod', translationParams: { value: arg } });
  }
  return { days, global, userId };
}

function sinceFor(days: number | null, now: number = Date.now()): Date | null {
  return days == null ? null : new Date(now - days * DAY_MS);
}

function periodLabel(ctx: CommandContextLike, days: number | null): string {
  return days == null ? ctx.t('charts.periodAll') : ctx.t('charts.periodDays', { count: days });
}

function peakHourTag(hourUtc: number, now: Date = new Date()): string {
  const at = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hourUtc);
  return timestampTag(at, 't');
}

export type ChartTrack = { title?: string | null; url?: string | null; artist?: string | null; plays?: number | null };

export function chartTrackLabel(entry: ChartTrack, options: { bold?: boolean } = {}): string {
  const title = escapeMarkdown(cleanTrackTitle({ title: entry.title ?? null, artist: entry.artist ?? null }));
  const linked = maskedLink(title, entry.url ?? null) || title;
  const shown = options.bold ? `**${linked}**` : linked;
  const artist = String(entry.artist ?? '').trim();
  return artist ? `${shown}, ${escapeMarkdown(artist)}` : shown;
}

export function buildChartDescription(t: Translator, tracks: ChartTrack[], summary: string | null): string {
  const lines = tracks.map((entry, index) => `${index + 1}. ${chartTrackLabel(entry)} **${Number(entry.plays ?? 0)}**`);
  const body = joinLinesWithinLimit(lines, DESCRIPTION_TEXT_LIMIT, t);
  return summary ? `${body}\n\n${subtext(summary)}` : body;
}

export function buildRecapContent(
  t: Translator,
  recap: { playCount: number; topTracks: ChartTrack[]; topRequesters: Array<{ userId?: string | null; plays?: number | null }> },
): { title: string; description: string } {
  const requesters = recap.topRequesters
    .slice(0, 5)
    .filter((entry) => entry.userId)
    .map((entry) => `<@${entry.userId}> ${Number(entry.plays ?? 0)}`)
    .join(', ');
  const summary = [
    t('recap.playsTotal', { count: recap.playCount }),
    requesters ? t('recap.requestersLine', { users: requesters }) : '',
  ].filter(Boolean).join(', ');
  return {
    title: t('recap.thisWeek'),
    description: buildChartDescription(t, recap.topTracks.slice(0, 5), summary),
  };
}

export async function replyPlayLogCharts(ctx: CommandContextLike, playLog: PlayLogStore): Promise<void> {
  ensureGuild(ctx);
  const { days, global } = parseChartArgs(ctx.args, 7);
  const scope = { guildId: global ? null : ctx.guildId, since: sinceFor(days) };
  const [tracks, artists] = await Promise.all([playLog.topTracks(scope, 10), playLog.topArtists(scope, 5)]);
  if (!tracks.length) {
    await ctx.reply.warning(ctx.t('charts.empty'));
    return;
  }

  const artistSummary = artists.length
    ? `${ctx.t('charts.artists')}: ${artists.map((entry) => `${escapeMarkdown(entry.artist)} ${entry.plays}`).join(', ')}`
    : null;
  await ctx.reply.info(buildChartDescription(ctx.t, tracks, artistSummary), [], {
    title: ctx.t(global ? 'charts.titleGlobal' : 'charts.titleHere', { period: periodLabel(ctx, days) }),
  });
}

type MentionLike = { id?: unknown; username?: unknown; global_name?: unknown; member?: { nick?: unknown } | null };

function displayNameFor(ctx: CommandContextLike, userId: string): string | null {
  const message = (ctx.message ?? {}) as {
    author?: MentionLike | null;
    member?: { nick?: unknown } | null;
    mentions?: MentionLike[] | null;
  };
  const pick = (...values: unknown[]) => values.map((value) => String(value ?? '').trim()).find(Boolean) ?? null;
  if (String(message.author?.id ?? '') === userId) {
    return pick(message.member?.nick, message.author?.global_name, message.author?.username);
  }
  const mention = (Array.isArray(message.mentions) ? message.mentions : []).find((entry) => String(entry?.id ?? '') === userId);
  return mention ? pick(mention.member?.nick, mention.global_name, mention.username) : null;
}

function formatHours(listenedMs: number, locale: string): string {
  const hours = listenedMs / 3_600_000;
  const digits = hours < 10 ? 1 : 0;
  return hours.toLocaleString(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export function registerPlayLogCommands(registry: CommandRegistry): void {
  registry.register(createCommand({
    name: 'wrapped',
    category: 'stats',
    aliases: ['mywrapped', 'myrecap'],
    description: 'Show your listening recap: time, top tracks, top artist and DJ rank.',
    usage: 'wrapped [@user] [week|month|year|all]',
    async execute(ctx: CommandContextLike) {
      ensureGuild(ctx);
      const playLog = ctx.playLog;
      if (!playLog) throw new ValidationError(ctx.t('wrapped.unavailable'));

      const { days, userId: mentioned } = parseChartArgs(ctx.args, 365);
      const userId = mentioned ?? String(ctx.authorId ?? '');
      const since = sinceFor(days);
      const [recap, rank] = await Promise.all([
        playLog.userRecap(userId, { since }),
        playLog.djRank(String(ctx.guildId), userId, since),
      ]);

      if (!recap.heard && !recap.requested) {
        await ctx.reply.warning(ctx.t(mentioned ? 'wrapped.emptyOther' : 'wrapped.emptySelf', { user: `<@${userId}>` }));
        return;
      }

      const locale = ctx.t.locale;
      const hoursValue = recap.listenedMs / 3_600_000;
      const topTracks = recap.topTracks.map((entry, index) => `${index + 1}. ${chartTrackLabel(entry, { bold: true })} (${entry.plays})`);
      const noData = ctx.t('common.noData');
      const fields = [
        {
          name: ctx.t('wrapped.topArtist'),
          value: recap.topArtist
            ? `${escapeMarkdown(recap.topArtist.artist)}\n${subtext(ctx.t('wrapped.plays', { count: recap.topArtist.plays, amount: recap.topArtist.plays.toLocaleString(locale) }))}`
            : noData,
          inline: true,
        },
        {
          name: ctx.t('wrapped.usuallyAt'),
          value: recap.peakHourUtc == null ? noData : `${peakHourTag(recap.peakHourUtc)}\n${subtext(ctx.t('wrapped.localTime'))}`,
          inline: true,
        },
        {
          name: ctx.t('wrapped.djRank'),
          value: rank ? `#${rank.rank}\n${subtext(ctx.t('wrapped.ofHere', { total: rank.total }))}` : noData,
          inline: true,
        },
        { name: ctx.t('wrapped.topTracks'), value: topTracks.length ? joinLinesWithinLimit(topTracks, 1024, ctx.t) : noData },
      ];

      const counting = recap.firstPlayedAt && (!since || recap.firstPlayedAt > since)
        ? ` ${ctx.t('wrapped.countingSince', { date: timestampTag(recap.firstPlayedAt, 'D') })}`
        : '';
      const counts = ctx.t('wrapped.countsLine', {
        count: recap.heard,
        heard: recap.heard.toLocaleString(locale),
        requested: recap.requested.toLocaleString(locale),
        user: `<@${userId}>`,
      });
      const description = [
        `## ${ctx.t('wrapped.hours', { count: hoursValue, hours: formatHours(recap.listenedMs, locale) })}`,
        subtext(`${counts}${counting}`),
      ].join('\n');
      const name = displayNameFor(ctx, userId);
      const period = periodLabel(ctx, days);
      await ctx.reply.info(description, fields, {
        title: name ? `${escapeMarkdown(name)}, ${period}` : ctx.t('wrapped.titleNoName', { period }),
      });
    },
  }));
}
