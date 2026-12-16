'use client';

import { useState } from 'react';
import { ArrowLeft, MagnifyingGlass } from '@phosphor-icons/react';
import { BRAND, BarList, DataTable, LineChart, SERIES_COLORS, StatTile, formatNumber } from './charts';
import { GuildLink, Grid, Loading, Panel, Tiles } from './Panel';
import { adminAction, formatAgo, formatDate, formatDuration, useAdminData } from './useAdminData';

type GuildRow = {
  id: string;
  name: string | null;
  memberCount: number | null;
  active: boolean;
  joinedAt: string | null;
  joinedKnown: boolean;
  firstSeenAt: string | null;
  leftAt: string | null;
  joins: number;
  leaves: number;
  shard: number;
  plays: number;
  listeningHours: number;
  commands: number;
  lastPlayedAt: string | null;
  blocked: boolean;
};

type GuildList = { total: number; guilds: GuildRow[]; sort: string; status: string };

const SORTS = [
  ['members', 'Members'],
  ['plays', 'Plays'],
  ['listening', 'Hours listened'],
  ['commands', 'Commands'],
  ['joined', 'Newest'],
  ['left', 'Recently left'],
  ['name', 'Name'],
] as const;

export function GuildsSection({ days, openGuild, onOpenGuild }: { days: number; openGuild: string | null; onOpenGuild: (id: string | null) => void }) {
  if (openGuild) return <GuildDetail guildId={openGuild} days={days} onBack={() => onOpenGuild(null)} />;
  return <GuildList days={days} onOpenGuild={onOpenGuild} />;
}

function GuildList({ days, onOpenGuild }: { days: number; onOpenGuild: (id: string) => void }) {
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('active');
  const [sort, setSort] = useState('members');
  const [page, setPage] = useState(0);
  const limit = 50;
  const { data, error, loading } = useAdminData<GuildList>('guilds', { days, q: search, status, sort, limit, offset: page * limit });

  return (
    <>
      <div className="admin-toolbar">
        <form
          className="admin-search"
          onSubmit={(event) => {
            event.preventDefault();
            setPage(0);
            setSearch(query.trim());
          }}
        >
          <MagnifyingGlass size={16} />
          <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Name or ID" aria-label="Search communities" />
        </form>
        <div className="admin-range" role="group" aria-label="Status">
          {[['active', 'Active'], ['left', 'Left'], ['all', 'All']].map(([value, label]) => (
            <button key={value} type="button" className={status === value ? 'active' : ''} onClick={() => { setStatus(value!); setPage(0); }}>{label}</button>
          ))}
        </div>
        <label className="admin-select">
          Sort by
          <select value={sort} onChange={(event) => { setSort(event.target.value); setPage(0); }}>
            {SORTS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        {data ? <span className="admin-muted">{formatNumber(data.total)} communities</span> : null}
      </div>
      {!data ? <Loading error={error} loading={loading} /> : (
        <Panel title="Communities" sub={`Activity over the last ${days} days`} wide>
          <DataTable
            rows={data.guilds}
            tall
            columns={[
              { key: 'name', label: 'Community', render: (row) => (
                <span className="admin-guild-cell">
                  <GuildLink id={row.id} name={row.name} onOpen={onOpenGuild} />
                  {row.blocked ? <span className="admin-pill bad">blocked</span> : null}
                  {!row.active ? <span className="admin-pill">left</span> : null}
                </span>
              ) },
              { key: 'memberCount', label: 'Members', num: true, render: (row) => formatNumber(row.memberCount) },
              { key: 'plays', label: 'Plays', num: true, render: (row) => formatNumber(row.plays) },
              { key: 'listeningHours', label: 'Hours', num: true, render: (row) => formatNumber(row.listeningHours, 1) },
              { key: 'commands', label: 'Commands', num: true, render: (row) => formatNumber(row.commands) },
              { key: 'lastPlayedAt', label: 'Last play', render: (row) => formatAgo(row.lastPlayedAt), sort: (row) => (row.lastPlayedAt ? new Date(row.lastPlayedAt).getTime() : 0) },
              { key: 'joinedAt', label: 'Joined', render: (row) => (row.joinedAt ? formatDate(row.joinedAt, false) : 'before tracking'), sort: (row) => (row.joinedAt ? new Date(row.joinedAt).getTime() : 0) },
              { key: 'shard', label: 'Shard', num: true },
            ]}
            onRowClick={(row) => onOpenGuild(row.id)}
          />
          <div className="admin-pager">
            <button type="button" disabled={page === 0} onClick={() => setPage((value) => Math.max(0, value - 1))}>Previous</button>
            <span className="admin-muted">Page {page + 1} of {Math.max(1, Math.ceil(data.total / limit))}</span>
            <button type="button" disabled={(page + 1) * limit >= data.total} onClick={() => setPage((value) => value + 1)}>Next</button>
          </div>
        </Panel>
      )}
    </>
  );
}

type GuildDetailData = {
  guildId: string;
  blocked: boolean;
  registry: Record<string, unknown> | null;
  config: { prefix?: string; settings?: Record<string, unknown>; createdAt?: string } | null;
  events: Array<{ kind: string; at: string; memberCount: number | null; rejoin?: boolean; stayedSec?: number | null; detectedBy?: string }>;
  series: Array<{ day: string; members: number | null; plays: number; listeningHours: number; requesters: number }>;
  topTracks: Array<{ title: string | null; artist: string | null; plays: number; source: string | null }>;
  sources: Array<{ source: string; plays: number }>;
  commands: Array<{ command: string; count: number; errors: number }>;
  sessions: Array<{ reason: string; count: number; avgMinutes: number; peakListeners: number }>;
  errors: Array<{ at: string; source?: string; title?: string; error?: string }>;
};

export function GuildDetail({ guildId, days, onBack }: { guildId: string; days: number; onBack: () => void }) {
  const { data, error, loading, reload } = useAdminData<GuildDetailData>('guild', { guildId, days });
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const run = async (body: Record<string, unknown>, confirmText: string | null) => {
    if (confirmText && !window.confirm(confirmText)) return;
    setBusy(true);
    const result = await adminAction({ guildId, ...body });
    setBusy(false);
    setMessage(result.message);
    reload();
  };

  const registry = data?.registry ?? {};
  const name = String(registry.name ?? guildId);
  const totals = data?.series.reduce((acc, row) => ({ plays: acc.plays + row.plays, hours: acc.hours + row.listeningHours }), { plays: 0, hours: 0 });

  return (
    <>
      <div className="admin-toolbar">
        <button type="button" className="admin-button ghost" onClick={onBack}><ArrowLeft size={16} /> All communities</button>
        <h2 className="admin-detail-title">{name}</h2>
        {data?.blocked ? <span className="admin-pill bad">blocked</span> : null}
        {registry.active === false ? <span className="admin-pill">left</span> : null}
        <span className="admin-muted">{guildId}</span>
      </div>
      {!data ? <Loading error={error} loading={loading} /> : (
        <>
          <Tiles>
            <StatTile label="Members" value={formatNumber(registry.memberCount)} />
            <StatTile label={`Plays, ${days} days`} value={formatNumber(totals?.plays ?? 0)} sub={`${formatNumber(totals?.hours ?? 0, 1)} hours`} />
            <StatTile label="Joined" value={registry.joinedAt ? formatDate(registry.joinedAt, false) : 'before tracking'} sub={`${formatNumber(registry.joins)} joins, ${formatNumber(registry.leaves)} leaves`} />
            <StatTile label="Shard" value={formatNumber(registry.shard)} sub={registry.leftAt ? `left ${formatAgo(registry.leftAt)}` : 'active'} />
          </Tiles>
          <div className="admin-actions">
            <button type="button" className="admin-button" disabled={busy} onClick={() => run({ action: 'session_skip' }, null)}>Skip track</button>
            <button type="button" className="admin-button" disabled={busy} onClick={() => run({ action: 'session_stop' }, `Stop the session in ${name}?`)}>Stop session</button>
            {data.blocked
              ? <button type="button" className="admin-button" disabled={busy} onClick={() => run({ action: 'guild_unblock' }, null)}>Unblock</button>
              : <button type="button" className="admin-button danger" disabled={busy} onClick={() => run({ action: 'guild_block', reason: window.prompt('Reason (optional)') ?? '' }, `Block ${name}? Vinto leaves and will leave again on every invite.`)}>Block and leave</button>}
            <button type="button" className="admin-button danger" disabled={busy} onClick={() => run({ action: 'guild_leave' }, `Leave ${name}? It can invite Vinto again.`)}>Leave</button>
            {message ? <span className="admin-muted">{message}</span> : null}
          </div>
          <Grid>
            <Panel title="Members">
              <LineChart data={data.series.map((row) => ({ x: row.day, members: row.members }))} series={[{ key: 'members', label: 'Members', color: SERIES_COLORS[2]! }]} zero={false} format={(value) => formatNumber(value)} empty="Member history starts with the daily snapshots" />
            </Panel>
            <Panel title="Plays per day">
              <LineChart data={data.series.map((row) => ({ x: row.day, plays: row.plays }))} series={[{ key: 'plays', label: 'Plays', color: BRAND }]} format={(value) => formatNumber(value)} />
            </Panel>
            <Panel title="Top tracks">
              <BarList rows={data.topTracks.map((row) => ({ label: [row.title, row.artist].filter(Boolean).join(', ') || 'unknown', value: row.plays, detail: row.source ?? undefined }))} />
            </Panel>
            <Panel title="Commands">
              <BarList rows={data.commands.map((row) => ({ label: row.command, value: row.count, detail: row.errors ? `${row.errors} errors` : undefined }))} color={SERIES_COLORS[0]} />
            </Panel>
            <Panel title="Sources">
              <BarList rows={data.sources.map((row) => ({ label: row.source, value: row.plays }))} color={SERIES_COLORS[6]} />
            </Panel>
            <Panel title="Session ends">
              <DataTable
                rows={data.sessions}
                columns={[
                  { key: 'reason', label: 'End reason' },
                  { key: 'count', label: 'Sessions', num: true, render: (row) => formatNumber(row.count) },
                  { key: 'avgMinutes', label: 'Avg length', num: true, render: (row) => `${formatNumber(row.avgMinutes, 1)} min` },
                  { key: 'peakListeners', label: 'Peak listeners', num: true },
                ]}
              />
            </Panel>
            <Panel title="Join history">
              <DataTable
                rows={data.events}
                columns={[
                  { key: 'kind', label: 'Event', render: (row) => (row.kind === 'join' ? (row.rejoin ? 'rejoined' : 'joined') : 'left') },
                  { key: 'at', label: 'When', render: (row) => formatDate(row.at) },
                  { key: 'memberCount', label: 'Members', num: true, render: (row) => formatNumber(row.memberCount) },
                  { key: 'stayedSec', label: 'Stayed', num: true, render: (row) => (row.kind === 'leave' ? formatDuration(row.stayedSec) : '') },
                ]}
                empty="No joins or leaves recorded"
              />
            </Panel>
            <Panel title="Recent playback errors">
              <DataTable
                rows={data.errors}
                columns={[
                  { key: 'at', label: 'When', render: (row) => formatAgo(row.at) },
                  { key: 'title', label: 'Track' },
                  { key: 'source', label: 'Source' },
                  { key: 'error', label: 'Error' },
                ]}
                empty="No playback errors"
              />
            </Panel>
            <Panel title="Settings" wide>
              {data.config ? <pre className="admin-pre">{JSON.stringify(data.config, null, 2)}</pre> : <div className="admin-empty">Default settings</div>}
            </Panel>
          </Grid>
        </>
      )}
    </>
  );
}

