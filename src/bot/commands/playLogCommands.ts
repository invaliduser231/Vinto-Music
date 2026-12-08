import { ValidationError } from '../../core/errors.ts';
import { escapeMarkdown, timestampTag } from '../fluxerMarkdown.ts';
import { joinLinesWithinLimit } from './helpers/formatting.ts';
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

export async function replyPlayLogCharts(ctx: CommandContextLike, playLog: PlayLogStore): Promise<void> {
  ensureGuild(ctx);
  const { days, global } = parseChartArgs(ctx.args, 7);
  const scope = { guildId: global ? null : ctx.guildId, since: sinceFor(days) };
  const [tracks, artists] = await Promise.all([playLog.topTracks(scope, 10), playLog.topArtists(scope, 5)]);
  if (!tracks.length) {
    await ctx.reply.warning(ctx.t('charts.empty'));
    return;
  }

  const trackLines = tracks.map((entry, index) => `${index + 1}. ${escapeMarkdown(entry.title)} (${entry.plays})`);
  const artistLines = artists.map((entry, index) => `${index + 1}. ${escapeMarkdown(entry.artist)} (${entry.plays})`);
  await ctx.reply.info(
    ctx.t(global ? 'charts.titleGlobal' : 'charts.titleCommunity', { period: periodLabel(ctx, days) }),
    [
      { name: ctx.t('common.tracks'), value: joinLinesWithinLimit(trackLines, 1024, ctx.t) },
      { name: ctx.t('charts.artists'), value: artistLines.length ? joinLinesWithinLimit(artistLines, 1024, ctx.t) : ctx.t('common.noData') },
    ],
  );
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

      const hours = (recap.listenedMs / 3_600_000).toFixed(1);
      const topTracks = recap.topTracks.map((entry, index) => `${index + 1}. ${escapeMarkdown(entry.title)} (${entry.plays})`);
      const fields = [
        { name: ctx.t('wrapped.listened'), value: ctx.t('wrapped.hours', { hours }), inline: true },
        { name: ctx.t('wrapped.heard'), value: String(recap.heard), inline: true },
        { name: ctx.t('wrapped.requested'), value: String(recap.requested), inline: true },
        {
          name: ctx.t('wrapped.topArtist'),
          value: recap.topArtist ? `${escapeMarkdown(recap.topArtist.artist)} (${recap.topArtist.plays})` : ctx.t('common.noData'),
          inline: true,
        },
        {
          name: ctx.t('wrapped.peakHour'),
          value: recap.peakHourUtc == null ? ctx.t('common.noData') : peakHourTag(recap.peakHourUtc),
          inline: true,
        },
        {
          name: ctx.t('wrapped.djRank'),
          value: rank ? ctx.t('wrapped.djRankValue', { rank: rank.rank, total: rank.total }) : ctx.t('common.noData'),
          inline: true,
        },
        { name: ctx.t('wrapped.topTracks'), value: topTracks.length ? joinLinesWithinLimit(topTracks, 1024, ctx.t) : ctx.t('common.noData') },
      ];

      const counting = recap.firstPlayedAt && (!since || recap.firstPlayedAt > since)
        ? `\n${ctx.t('wrapped.countingSince', { date: timestampTag(recap.firstPlayedAt, 'D') })}`
        : '';
      await ctx.reply.info(
        `${ctx.t('wrapped.title', { user: `<@${userId}>`, period: periodLabel(ctx, days) })}${counting}`,
        fields,
      );
    },
  }));
}
