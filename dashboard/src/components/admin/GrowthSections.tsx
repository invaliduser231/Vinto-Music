'use client';

import { BRAND, BarList, DataTable, DivergingColumns, DOWN_COLOR, LineChart, SERIES_COLORS, StatTile, UP_COLOR, formatNumber } from './charts';
import { GuildLink, Grid, Loading, Panel, Tiles } from './Panel';
import { formatAgo, formatDate, formatDuration, useAdminData } from './useAdminData';

type DayRow = {
  day: string;
  guilds: number | null;
  members: number | null;
  peakSessions: number | null;
  peakListeners: number | null;
  joins: number;
  leaves: number;
  commands: number;
  commandErrors: number;
  commandUsers: number;
  plays: number;
  listeningHours: number;
  activeGuilds: number;
  activeUsers: number;
};

type Overview = { days: number; registry: { active: number; ever: number; left: number; members: number }; series: DayRow[] };

function sum(rows: DayRow[], key: keyof DayRow): number {
  return rows.reduce((total, row) => total + (Number(row[key]) || 0), 0);
}

export function OverviewSection({ days }: { days: number }) {
  const { data, error, loading } = useAdminData<Overview>('overview', { days });
  if (!data) return <Loading error={error} loading={loading} />;
  const rows = data.series;
  const points = rows.map((row) => ({ x: row.day, ...row }));
  const joins = sum(rows, 'joins');
  const leaves = sum(rows, 'leaves');
  const today = rows[rows.length - 1];

  return (
    <>
      <Tiles>
        <StatTile label="Communities" value={formatNumber(data.registry.active)} sub={`${formatNumber(data.registry.ever)} ever, ${formatNumber(data.registry.left)} left`} />
        <StatTile label="Members reached" value={formatNumber(data.registry.members)} />
        <StatTile label={`Net growth, ${days} days`} value={`${joins - leaves >= 0 ? '+' : ''}${formatNumber(joins - leaves)}`} sub={`${formatNumber(joins)} joined, ${formatNumber(leaves)} left`} tone={joins >= leaves ? 'good' : 'bad'} />
        <StatTile label="Plays" value={formatNumber(sum(rows, 'plays'))} sub={`${formatNumber(sum(rows, 'listeningHours'))} hours listened`} />
        <StatTile label="Commands" value={formatNumber(sum(rows, 'commands'))} sub={`${formatNumber(sum(rows, 'commandErrors'))} internal errors`} />
        <StatTile label="Active today" value={formatNumber(today?.activeGuilds ?? 0)} sub={`communities, ${formatNumber(today?.activeUsers ?? 0)} requesters`} />
      </Tiles>
      <Grid>
        <Panel title="Communities" sub="Servers with Vinto at the end of each day" wide>
          <LineChart data={points} series={[{ key: 'guilds', label: 'Communities', color: BRAND }]} zero={false} format={(value) => formatNumber(value)} empty="Daily counts start with the first snapshot after the deploy" />
        </Panel>
        <Panel title="Joins and leaves">
          <DivergingColumns data={points} up={{ key: 'joins', label: 'Joined', color: UP_COLOR }} down={{ key: 'leaves', label: 'Left', color: DOWN_COLOR }} />
        </Panel>
        <Panel title="Members reached" sub="Sum of member counts across all communities">
          <LineChart data={points} series={[{ key: 'members', label: 'Members', color: SERIES_COLORS[2]! }]} zero={false} format={(value) => formatNumber(value)} />
        </Panel>
        <Panel title="Plays per day">
          <LineChart data={points} series={[{ key: 'plays', label: 'Plays', color: BRAND }]} format={(value) => formatNumber(value)} />
        </Panel>
        <Panel title="Hours listened per day">
          <LineChart data={points} series={[{ key: 'listeningHours', label: 'Hours', color: SERIES_COLORS[6]! }]} />
        </Panel>
        <Panel title="Commands per day">
          <LineChart data={points} series={[{ key: 'commands', label: 'Commands', color: SERIES_COLORS[0]! }]} format={(value) => formatNumber(value)} />
        </Panel>
        <Panel title="Active per day" sub="Communities that played something, and people who requested a track">
          <LineChart
            data={points}
            series={[
              { key: 'activeGuilds', label: 'Communities', color: SERIES_COLORS[0]! },
              { key: 'activeUsers', label: 'Requesters', color: SERIES_COLORS[1]! },
            ]}
            format={(value) => formatNumber(value)}
          />
        </Panel>
        <Panel title="Daily peaks" sub="Highest concurrent voice sessions and listeners">
          <LineChart
            data={points}
            series={[
              { key: 'peakSessions', label: 'Sessions', color: SERIES_COLORS[0]! },
              { key: 'peakListeners', label: 'Listeners', color: SERIES_COLORS[1]! },
            ]}
            format={(value) => formatNumber(value)}
          />
        </Panel>
      </Grid>
    </>
  );
}

type GuildEvent = { guildId: string; name: string | null; memberCount: number | null; at: string; rejoin: boolean; stayedSec: number | null; detectedBy: string; played: boolean };
type Growth = {
  days: number;
  series: Array<{ day: string; joins: number; leaves: number }>;
  recentJoins: GuildEvent[];
  recentLeaves: GuildEvent[];
  stay: Array<{ label: string; count: number }>;
  stayUnknown: number;
  cohorts: Array<{ week: string; joined: number; stillActive: number; played: number; members: number }>;
};

function percent(part: number, total: number): string {
  if (!total) return '-';
  return `${formatNumber((part / total) * 100, 0)}%`;
}

export function GrowthSection({ days, onOpenGuild }: { days: number; onOpenGuild: (id: string) => void }) {
  const { data, error, loading } = useAdminData<Growth>('growth', { days });
  if (!data) return <Loading error={error} loading={loading} />;
  const joins = data.series.reduce((total, row) => total + row.joins, 0);
  const leaves = data.series.reduce((total, row) => total + row.leaves, 0);
  const quickLeaves = (data.stay[0]?.count ?? 0) + (data.stay[1]?.count ?? 0);
  const leftTotal = data.stay.reduce((total, row) => total + row.count, 0);
  const playedJoins = data.recentJoins.filter((event) => event.played).length;

  return (
    <>
      <Tiles>
        <StatTile label="Joined" value={formatNumber(joins)} sub={`${formatNumber(joins / Math.max(1, days), 1)} per day`} />
        <StatTile label="Left" value={formatNumber(leaves)} sub={`${formatNumber(leaves / Math.max(1, days), 1)} per day`} />
        <StatTile label="Net" value={`${joins - leaves >= 0 ? '+' : ''}${formatNumber(joins - leaves)}`} tone={joins >= leaves ? 'good' : 'bad'} />
        <StatTile label="Left within a day" value={percent(quickLeaves, leftTotal)} sub="of all leaves in this range" />
        <StatTile label="New communities that played" value={percent(playedJoins, data.recentJoins.length)} sub="of the latest joins" />
      </Tiles>
      <Grid>
        <Panel title="Joins and leaves per day" wide>
          <DivergingColumns data={data.series.map((row) => ({ x: row.day, ...row }))} up={{ key: 'joins', label: 'Joined', color: UP_COLOR }} down={{ key: 'leaves', label: 'Left', color: DOWN_COLOR }} height={240} />
        </Panel>
        <Panel title="How long communities stayed before leaving" sub={data.stayUnknown ? `${formatNumber(data.stayUnknown)} leaves without a known join date` : undefined}>
          <BarList rows={data.stay.map((row) => ({ label: row.label, value: row.count }))} color={DOWN_COLOR} />
        </Panel>
        <Panel title="Weekly cohorts" sub="Communities that joined in a week, and what became of them">
          <DataTable
            rows={data.cohorts}
            columns={[
              { key: 'week', label: 'Week of', render: (row) => formatDate(row.week, false) },
              { key: 'joined', label: 'Joined', num: true, render: (row) => formatNumber(row.joined) },
              { key: 'stillActive', label: 'Still there', num: true, render: (row) => `${formatNumber(row.stillActive)} (${percent(row.stillActive, row.joined)})` },
              { key: 'played', label: 'Played music', num: true, render: (row) => `${formatNumber(row.played)} (${percent(row.played, row.joined)})` },
              { key: 'members', label: 'Members', num: true, render: (row) => formatNumber(row.members) },
            ]}
            empty="Cohorts appear once joins are recorded"
          />
        </Panel>
        <Panel title="Latest joins">
          <DataTable
            rows={data.recentJoins}
            columns={[
              { key: 'name', label: 'Community', render: (row) => <GuildLink id={row.guildId} name={row.name} onOpen={onOpenGuild} /> },
              { key: 'memberCount', label: 'Members', num: true, render: (row) => formatNumber(row.memberCount) },
              { key: 'played', label: 'Played', render: (row) => (row.played ? 'yes' : 'no') },
              { key: 'rejoin', label: 'Rejoin', render: (row) => (row.rejoin ? 'yes' : '') },
              { key: 'at', label: 'When', render: (row) => formatAgo(row.at), sort: (row) => new Date(row.at).getTime() },
            ]}
            onRowClick={(row) => onOpenGuild(row.guildId)}
            empty="No joins recorded yet"
          />
        </Panel>
        <Panel title="Latest leaves">
          <DataTable
            rows={data.recentLeaves}
            columns={[
              { key: 'name', label: 'Community', render: (row) => <GuildLink id={row.guildId} name={row.name} onOpen={onOpenGuild} /> },
              { key: 'memberCount', label: 'Members', num: true, render: (row) => formatNumber(row.memberCount) },
              { key: 'stayedSec', label: 'Stayed', num: true, render: (row) => formatDuration(row.stayedSec), sort: (row) => row.stayedSec ?? -1 },
              { key: 'played', label: 'Played', render: (row) => (row.played ? 'yes' : 'no') },
              { key: 'at', label: 'When', render: (row) => `${formatAgo(row.at)}${row.detectedBy === 'ready' ? ' (while offline)' : ''}`, sort: (row) => new Date(row.at).getTime() },
            ]}
            onRowClick={(row) => onOpenGuild(row.guildId)}
            empty="No leaves recorded yet"
          />
        </Panel>
      </Grid>
    </>
  );
}
