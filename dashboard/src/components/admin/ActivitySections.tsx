'use client';

import { BRAND, BarList, DataTable, Heatmap, LineChart, SERIES_COLORS, StatTile, formatNumber } from './charts';
import { GuildLink, Grid, Loading, Panel, Tiles } from './Panel';
import { formatAgo, useAdminData } from './useAdminData';

type CountRow = { key: string; count: number };

const toBars = (rows: CountRow[]) => rows.map((row) => ({ label: row.key, value: row.count }));

type CommandRow = {
  command: string;
  count: number;
  success: number;
  validation: number;
  errors: number;
  guilds: number;
  users: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  lastAt: string | null;
};

type Commands = {
  total: number;
  commands: CommandRow[];
  topCommands: string[];
  series: Array<Record<string, string | number>>;
  prefixes: CountRow[];
  argKinds: CountRow[];
  urlHosts: CountRow[];
  locales: CountRow[];
  outcomes: CountRow[];
  recentErrors: Array<{ at: string; guildId: string | null; command?: string; error?: string; durationMs?: number }>;
};

function rate(part: number, total: number): string {
  return total ? `${formatNumber((part / total) * 100, 1)}%` : '-';
}

export function CommandsSection({ days, onOpenGuild }: { days: number; onOpenGuild: (id: string) => void }) {
  const { data, error, loading } = useAdminData<Commands>('commands', { days });
  if (!data) return <Loading error={error} loading={loading} />;
  const success = data.commands.reduce((sum, row) => sum + row.success, 0);
  const errors = data.commands.reduce((sum, row) => sum + row.errors, 0);
  const play = data.commands.find((row) => row.command === 'play');
  const lines = data.topCommands.slice(0, 5).map((command, index) => ({ key: command, label: command, color: SERIES_COLORS[index]! }));

  return (
    <>
      <Tiles>
        <StatTile label="Commands" value={formatNumber(data.total)} sub={`${formatNumber(data.total / Math.max(1, days))} per day`} />
        <StatTile label="Succeeded" value={rate(success, data.total)} />
        <StatTile label="Internal errors" value={formatNumber(errors)} sub={rate(errors, data.total)} tone={errors ? 'bad' : 'good'} />
        <StatTile label="Play, median" value={play ? `${formatNumber(play.p50Ms / 1000, 1)} s` : '-'} sub={play ? `p95 ${formatNumber(play.p95Ms / 1000, 1)} s` : undefined} />
        <StatTile label="Different commands" value={formatNumber(data.commands.length)} />
      </Tiles>
      <Grid>
        <Panel title="Top commands per day" wide>
          <LineChart data={data.series.map((row) => ({ ...row, x: row.day }))} series={lines} format={(value) => formatNumber(value)} />
        </Panel>
        <Panel title="All commands" wide>
          <DataTable
            rows={data.commands}
            initialSort={{ key: 'count', dir: -1 }}
            columns={[
              { key: 'command', label: 'Command' },
              { key: 'count', label: 'Uses', num: true, render: (row) => formatNumber(row.count) },
              { key: 'success', label: 'Success', num: true, render: (row) => rate(row.success, row.count), sort: (row) => row.success / Math.max(1, row.count) },
              { key: 'validation', label: 'User errors', num: true, render: (row) => formatNumber(row.validation) },
              { key: 'errors', label: 'Internal errors', num: true, render: (row) => formatNumber(row.errors) },
              { key: 'guilds', label: 'Communities', num: true, render: (row) => formatNumber(row.guilds) },
              { key: 'users', label: 'Users', num: true, render: (row) => formatNumber(row.users) },
              { key: 'p50Ms', label: 'Median', num: true, render: (row) => `${formatNumber(row.p50Ms)} ms` },
              { key: 'p95Ms', label: 'p95', num: true, render: (row) => `${formatNumber(row.p95Ms)} ms` },
              { key: 'lastAt', label: 'Last used', render: (row) => formatAgo(row.lastAt), sort: (row) => (row.lastAt ? new Date(row.lastAt).getTime() : 0) },
            ]}
          />
        </Panel>
        <Panel title="Outcomes"><BarList rows={toBars(data.outcomes)} color={SERIES_COLORS[0]} /></Panel>
        <Panel title="How the command was called"><BarList rows={toBars(data.prefixes)} color={SERIES_COLORS[2]} /></Panel>
        <Panel title="Arguments"><BarList rows={toBars(data.argKinds)} color={SERIES_COLORS[6]} /></Panel>
        <Panel title="Linked sites" sub="Hosts of URLs passed to commands"><BarList rows={toBars(data.urlHosts)} color={BRAND} /></Panel>
        <Panel title="Languages"><BarList rows={toBars(data.locales)} color={SERIES_COLORS[1]} /></Panel>
        <Panel title="Recent internal errors">
          <DataTable
            rows={data.recentErrors}
            columns={[
              { key: 'at', label: 'When', render: (row) => formatAgo(row.at) },
              { key: 'command', label: 'Command' },
              { key: 'guildId', label: 'Community', render: (row) => (row.guildId ? <GuildLink id={row.guildId} name={row.guildId} onOpen={onOpenGuild} /> : 'DM') },
              { key: 'error', label: 'Error' },
            ]}
            empty="No internal errors"
          />
        </Panel>
      </Grid>
    </>
  );
}

type Playback = {
  totals: { plays: number; listeningHours: number; avgTrackMinutes: number; guilds: number; uniqueTracks: number };
  sources: Array<{ source: string; plays: number; listeningHours: number; earlySkips: number; errors: number }>;
  sourceSeries: Array<Record<string, string | number>>;
  sourceKeys: string[];
  topTracks: Array<{ title: string | null; artist: string | null; plays: number; guilds: number; source: string | null }>;
  topArtists: Array<{ artist: string; plays: number; guilds: number }>;
  endReasons: CountRow[];
  heatmap: Array<{ weekday: number; hour: number; count: number }>;
  errorsBySource: CountRow[];
  errorMessages: Array<{ error: string; count: number; lastAt: string | null }>;
  recentErrors: Array<{ at: string; guildId: string; source?: string; title?: string; error?: string }>;
};

export function PlaybackSection({ days, onOpenGuild }: { days: number; onOpenGuild: (id: string) => void }) {
  const { data, error, loading } = useAdminData<Playback>('playback', { days });
  if (!data) return <Loading error={error} loading={loading} />;
  const skipped = data.endReasons.find((row) => row.key === 'skipped')?.count ?? 0;
  const early = data.sources.reduce((sum, row) => sum + row.earlySkips, 0);
  const shownSources = data.sourceKeys.slice(0, 4);
  const lines = shownSources.map((source, index) => ({ key: source, label: source, color: SERIES_COLORS[index]! }));
  const series = data.sourceSeries.map((row) => {
    const other = data.sourceKeys.slice(4).reduce((sum, key) => sum + Number(row[key] ?? 0), 0);
    return { ...row, x: row.day, other };
  });
  if (data.sourceKeys.length > 4) lines.push({ key: 'other', label: 'other', color: SERIES_COLORS[4]! });

  return (
    <>
      <Tiles>
        <StatTile label="Plays" value={formatNumber(data.totals.plays)} sub={`${formatNumber(data.totals.uniqueTracks)} different tracks`} />
        <StatTile label="Hours listened" value={formatNumber(data.totals.listeningHours)} />
        <StatTile label="Average track" value={`${formatNumber(data.totals.avgTrackMinutes, 1)} min`} />
        <StatTile label="Skipped" value={rate(skipped, data.totals.plays)} sub={`${formatNumber(early)} within 30 s`} />
        <StatTile label="Communities playing" value={formatNumber(data.totals.guilds)} />
      </Tiles>
      <Grid>
        <Panel title="Plays per source" wide>
          <LineChart data={series} series={lines} format={(value) => formatNumber(value)} />
        </Panel>
        <Panel title="Sources" wide>
          <DataTable
            rows={data.sources}
            columns={[
              { key: 'source', label: 'Source' },
              { key: 'plays', label: 'Plays', num: true, render: (row) => formatNumber(row.plays) },
              { key: 'listeningHours', label: 'Hours', num: true, render: (row) => formatNumber(row.listeningHours) },
              { key: 'earlySkips', label: 'Skipped within 30 s', num: true, render: (row) => `${formatNumber(row.earlySkips)} (${rate(row.earlySkips, row.plays)})` },
              { key: 'errors', label: 'Ended by error', num: true, render: (row) => formatNumber(row.errors) },
            ]}
          />
        </Panel>
        <Panel title="When people listen" wide><Heatmap cells={data.heatmap} /></Panel>
        <Panel title="Top tracks">
          <BarList rows={data.topTracks.map((row) => ({ label: [row.title, row.artist].filter(Boolean).join(', ') || 'unknown', value: row.plays, detail: `${row.guilds} communities` }))} max={15} />
        </Panel>
        <Panel title="Top artists">
          <BarList rows={data.topArtists.map((row) => ({ label: row.artist, value: row.plays, detail: `${row.guilds} communities` }))} color={SERIES_COLORS[6]} max={15} />
        </Panel>
        <Panel title="How tracks ended"><BarList rows={toBars(data.endReasons)} color={SERIES_COLORS[0]} /></Panel>
        <Panel title="Playback errors by source"><BarList rows={toBars(data.errorsBySource)} color={SERIES_COLORS[7]} /></Panel>
        <Panel title="Most common playback errors" wide>
          <DataTable
            rows={data.errorMessages}
            columns={[
              { key: 'error', label: 'Error' },
              { key: 'count', label: 'Count', num: true, render: (row) => formatNumber(row.count) },
              { key: 'lastAt', label: 'Last', render: (row) => formatAgo(row.lastAt) },
            ]}
            empty="No playback errors"
          />
        </Panel>
        <Panel title="Latest playback errors" wide>
          <DataTable
            rows={data.recentErrors}
            columns={[
              { key: 'at', label: 'When', render: (row) => formatAgo(row.at) },
              { key: 'title', label: 'Track' },
              { key: 'source', label: 'Source' },
              { key: 'guildId', label: 'Community', render: (row) => <GuildLink id={row.guildId} name={row.guildId} onOpen={onOpenGuild} /> },
              { key: 'error', label: 'Error' },
            ]}
            empty="No playback errors"
          />
        </Panel>
      </Grid>
    </>
  );
}

type Users = {
  active: { requesters: { day: number; week: number; month: number }; listeners: { day: number; week: number; month: number } };
  retention: { thisWeek: number; lastWeek: number; returning: number; rate: number | null };
  series: Array<{ day: string; requesters: number; listeners: number; commandUsers: number }>;
  locales: CountRow[];
};

export function UsersSection({ days }: { days: number }) {
  const { data, error, loading } = useAdminData<Users>('users', { days });
  if (!data) return <Loading error={error} loading={loading} />;
  return (
    <>
      <Tiles>
        <StatTile label="Listeners today" value={formatNumber(data.active.listeners.day)} sub={`${formatNumber(data.active.listeners.week)} this week`} />
        <StatTile label="Listeners, 30 days" value={formatNumber(data.active.listeners.month)} />
        <StatTile label="Requesters today" value={formatNumber(data.active.requesters.day)} sub={`${formatNumber(data.active.requesters.week)} this week`} />
        <StatTile label="Requesters, 30 days" value={formatNumber(data.active.requesters.month)} />
        <StatTile label="Came back" value={data.retention.rate == null ? '-' : `${formatNumber(data.retention.rate, 1)}%`} sub={`${formatNumber(data.retention.returning)} of last week's ${formatNumber(data.retention.lastWeek)} requesters`} />
      </Tiles>
      <Grid>
        <Panel title="People per day" sub="Listeners were in the voice channel, requesters added a track, command users ran any command" wide>
          <LineChart
            data={data.series.map((row) => ({ x: row.day, ...row }))}
            series={[
              { key: 'listeners', label: 'Listeners', color: SERIES_COLORS[0]! },
              { key: 'requesters', label: 'Requesters', color: SERIES_COLORS[1]! },
              { key: 'commandUsers', label: 'Command users', color: SERIES_COLORS[2]! },
            ]}
            format={(value) => formatNumber(value)}
          />
        </Panel>
        <Panel title="Languages" sub="Per person"><BarList rows={toBars(data.locales)} color={SERIES_COLORS[1]} /></Panel>
      </Grid>
    </>
  );
}
