'use client';

import { useState } from 'react';
import { BarList, DataTable, LineChart, SERIES_COLORS, StatTile, formatNumber } from './charts';
import { GuildLink, Grid, Loading, Panel, Tiles } from './Panel';
import { adminAction, formatAgo, formatDate, formatDuration, useAdminData } from './useAdminData';

type Stability = {
  eventTypes: string[];
  eventSeries: Array<Record<string, string | number>>;
  restarts: Array<{ at: string; type: string; shard: number; version: string | null; details: Record<string, unknown> }>;
  hourly: Array<Record<string, number | string>>;
  voiceRefusals: Array<{ label: string; count: number }>;
  voiceConnectFailures: Array<{ label: string; count: number }>;
  sessionEnds: Array<{ reason: string; count: number; avgMinutes: number; avgTracks: number; avgPeakListeners: number }>;
  regions: Array<{ region: string; sessions: number; avgMinutes: number }>;
};

const EVENT_LABELS: Record<string, string> = {
  process_start: 'Starts',
  gateway_disconnect: 'Gateway drops',
  voice_reconnect_failed: 'Voice reconnects given up',
  nodelink_down: 'NodeLink down',
  mongo_down: 'MongoDB down',
};

export function StabilitySection({ days }: { days: number }) {
  const { data, error, loading } = useAdminData<Stability>('stability', { days });
  if (!data) return <Loading error={error} loading={loading} />;
  const totals = (type: string) => data.eventSeries.reduce((sum, row) => sum + Number(row[type] ?? 0), 0);
  const eventLines = Object.keys(EVENT_LABELS).filter((type) => data.eventTypes.includes(type)).map((type, index) => ({ key: type, label: EVENT_LABELS[type]!, color: SERIES_COLORS[index]! }));
  const hourly = data.hourly.map((row) => ({ ...row, x: row.hour }));
  const failures = (key: string) => data.hourly.reduce((sum, row) => sum + Number(row[key] ?? 0), 0);

  return (
    <>
      <Tiles>
        <StatTile label="Restarts" value={formatNumber(totals('process_start'))} sub={`${formatNumber(totals('watchdog_exit'))} by the watchdog`} />
        <StatTile label="Gateway drops" value={formatNumber(totals('gateway_disconnect'))} />
        <StatTile label="Voice reconnects given up" value={formatNumber(totals('voice_reconnect_failed'))} />
        <StatTile label="Voice connect failures" value={formatNumber(failures('voice_connect_failures_total'))} sub={`${formatNumber(failures('voice_join_refusals_total'))} joins refused`} />
        <StatTile label="NodeLink load failures" value={formatNumber(failures('nodelink_load_failures_total'))} />
      </Tiles>
      <Grid>
        <Panel title="Incidents per day" wide>
          <LineChart data={data.eventSeries.map((row) => ({ ...row, x: row.day }))} series={eventLines} format={(value) => formatNumber(value)} />
        </Panel>
        <Panel title="Concurrent sessions" sub="Hourly maximum, all shards">
          <LineChart data={hourly} series={[{ key: 'sessionsMax', label: 'Sessions', color: SERIES_COLORS[0]! }]} xLabel="Hour" format={(value) => formatNumber(value)} empty="Hourly values start after the deploy" />
        </Panel>
        <Panel title="Memory" sub="Highest RSS of any shard, MB">
          <LineChart data={hourly} series={[{ key: 'rssMaxMb', label: 'RSS MB', color: SERIES_COLORS[6]! }]} xLabel="Hour" format={(value) => formatNumber(value)} />
        </Panel>
        <Panel title="Event loop delay" sub="Worst p99 per hour, ms">
          <LineChart data={hourly} series={[{ key: 'loopP99Max', label: 'p99 ms', color: SERIES_COLORS[1]! }]} xLabel="Hour" />
        </Panel>
        <Panel title="Gateway latency" sub="Hourly average, ms">
          <LineChart data={hourly} series={[{ key: 'gatewayLatencyAvg', label: 'Latency ms', color: SERIES_COLORS[2]! }]} xLabel="Hour" format={(value) => formatNumber(value)} />
        </Panel>
        <Panel title="Failures per hour" wide>
          <LineChart
            data={hourly}
            xLabel="Hour"
            series={[
              { key: 'voice_connect_failures_total', label: 'Voice connect', color: SERIES_COLORS[0]! },
              { key: 'nodelink_load_failures_total', label: 'NodeLink load', color: SERIES_COLORS[1]! },
              { key: 'track_errors_total', label: 'Track errors', color: SERIES_COLORS[2]! },
              { key: 'rest_rate_limited_total', label: 'Rate limited', color: SERIES_COLORS[3]! },
            ]}
            format={(value) => formatNumber(value)}
          />
        </Panel>
        <Panel title="How sessions ended" wide>
          <DataTable
            rows={data.sessionEnds}
            initialSort={{ key: 'count', dir: -1 }}
            columns={[
              { key: 'reason', label: 'Reason' },
              { key: 'count', label: 'Sessions', num: true, render: (row) => formatNumber(row.count) },
              { key: 'avgMinutes', label: 'Avg length', num: true, render: (row) => `${formatNumber(row.avgMinutes, 1)} min` },
              { key: 'avgTracks', label: 'Avg tracks', num: true, render: (row) => formatNumber(row.avgTracks, 1) },
              { key: 'avgPeakListeners', label: 'Avg peak listeners', num: true, render: (row) => formatNumber(row.avgPeakListeners, 1) },
            ]}
            empty="Session ends are recorded from the deploy on"
          />
        </Panel>
        <Panel title="Voice regions" sub="Sessions by Fluxer voice server region">
          <BarList rows={data.regions.map((row) => ({ label: row.region, value: row.sessions, detail: `avg ${formatNumber(row.avgMinutes, 1)} min` }))} color={SERIES_COLORS[2]} />
        </Panel>
        <Panel title="Refused voice joins">
          <BarList rows={data.voiceRefusals.map((row) => ({ label: row.label, value: row.count }))} color={SERIES_COLORS[7]} />
        </Panel>
        <Panel title="Restarts" wide>
          <DataTable
            rows={data.restarts}
            columns={[
              { key: 'at', label: 'When', render: (row) => formatDate(row.at) },
              { key: 'shard', label: 'Shard', num: true },
              { key: 'type', label: 'Kind', render: (row) => (row.type === 'watchdog_exit' ? `watchdog (${String(row.details.reason ?? '')})` : 'start') },
              { key: 'version', label: 'Version' },
              { key: 'uptime', label: 'Uptime before', num: true, render: (row) => formatDuration(row.details.previousUptimeSeconds ?? row.details.uptimeSeconds), sort: (row) => Number(row.details.previousUptimeSeconds ?? 0) },
            ]}
          />
        </Panel>
      </Grid>
    </>
  );
}

type LiveSession = {
  shardId: number;
  guildId: string;
  guildName: string | null;
  channelName: string | null;
  connected: boolean;
  endpoint: string | null;
  listeners: number;
  playing: boolean;
  paused: boolean;
  track: { title?: string | null; artist?: string | null; source?: string | null } | null;
  queue: number;
  stayInVoice: boolean;
  startedAt: string | null;
};

type Live = {
  shards: Array<{ shardId: number; shardCount: number; version: string | null; startedAt: string; guilds: number; rssMb: number; heapMb: number }>;
  sessions: LiveSession[];
  unreachable?: number;
};

function region(endpoint: string | null): string {
  if (!endpoint) return '-';
  const parts = endpoint.replace(/^wss?:\/\//, '').split('.');
  return parts.length >= 3 ? parts[1]! : '-';
}

export function LiveSection({ onOpenGuild }: { onOpenGuild: (id: string) => void }) {
  const { data, error, loading, reload } = useAdminData<Live>('live', {}, 10_000);
  const [message, setMessage] = useState<string | null>(null);
  if (!data) return <Loading error={error} loading={loading} />;
  const listeners = data.sessions.reduce((sum, row) => sum + row.listeners, 0);
  const playing = data.sessions.filter((row) => row.playing && !row.paused).length;

  const act = async (action: string, guildId: string) => {
    const result = await adminAction({ action, guildId });
    setMessage(result.message);
    reload();
  };

  return (
    <>
      <Tiles>
        <StatTile label="Sessions" value={formatNumber(data.sessions.length)} sub={`${formatNumber(playing)} playing`} />
        <StatTile label="Listeners" value={formatNumber(listeners)} />
        {data.shards.map((shard) => (
          <StatTile key={shard.shardId} label={`Shard ${shard.shardId}`} value={`${formatNumber(shard.rssMb)} MB`} sub={`${formatNumber(shard.guilds)} communities, v${shard.version ?? '?'}, up ${formatAgo(shard.startedAt).replace(' ago', '')}`} />
        ))}
        {data.unreachable ? <StatTile label="Unreachable shards" value={formatNumber(data.unreachable)} tone="bad" /> : null}
      </Tiles>
      {message ? <p className="admin-muted admin-note">{message}</p> : null}
      <Panel title="Active sessions" wide>
        <DataTable
          rows={data.sessions}
          tall
          initialSort={{ key: 'listeners', dir: -1 }}
          columns={[
            { key: 'guildName', label: 'Community', render: (row) => <GuildLink id={row.guildId} name={row.guildName} onOpen={onOpenGuild} /> },
            { key: 'channelName', label: 'Channel' },
            { key: 'track', label: 'Now playing', render: (row) => (row.track ? [row.track.title, row.track.artist].filter(Boolean).join(', ') : 'idle'), sort: (row) => String(row.track?.title ?? '') },
            { key: 'source', label: 'Source', render: (row) => row.track?.source ?? '-', sort: (row) => String(row.track?.source ?? '') },
            { key: 'listeners', label: 'Listeners', num: true },
            { key: 'queue', label: 'Queue', num: true },
            { key: 'state', label: 'State', render: (row) => `${!row.connected ? 'reconnecting' : row.paused ? 'paused' : row.playing ? 'playing' : 'idle'}${row.stayInVoice ? ', 24/7' : ''}`, sort: (row) => (row.playing ? 2 : row.paused ? 1 : 0) },
            { key: 'region', label: 'Region', render: (row) => region(row.endpoint), sort: (row) => region(row.endpoint) },
            { key: 'startedAt', label: 'Running', render: (row) => formatAgo(row.startedAt).replace(' ago', ''), sort: (row) => (row.startedAt ? -new Date(row.startedAt).getTime() : 0) },
            { key: 'shardId', label: 'Shard', num: true },
            { key: 'actions', label: '', render: (row) => (
              <span className="admin-row-actions">
                <button type="button" onClick={(event) => { event.stopPropagation(); void act(row.paused ? 'session_resume' : 'session_pause', row.guildId); }}>{row.paused ? 'Resume' : 'Pause'}</button>
                <button type="button" onClick={(event) => { event.stopPropagation(); void act('session_skip', row.guildId); }}>Skip</button>
                <button type="button" className="danger" onClick={(event) => { event.stopPropagation(); void act('session_stop', row.guildId); }}>Stop</button>
              </span>
            ) },
          ]}
          empty="No active sessions"
        />
      </Panel>
    </>
  );
}

type AdminStateData = {
  maintenance: { enabled: boolean; message: string | null; updatedAt: string | null };
  blocks: Array<{ type: string; targetId: string; reason: string | null; createdAt: string; name?: string | null }>;
};

type Audit = { entries: Array<{ at: string; adminId: string; action: string; target: string | null; details: Record<string, unknown>; ok: boolean }> };

export function ControlsSection({ onOpenGuild }: { onOpenGuild: (id: string) => void }) {
  const state = useAdminData<AdminStateData>('state');
  const audit = useAdminData<Audit>('audit');
  const [announce, setAnnounce] = useState('');
  const [maintenanceText, setMaintenanceText] = useState('');
  const [blockId, setBlockId] = useState('');
  const [blockType, setBlockType] = useState<'guild' | 'user'>('user');
  const [blockReason, setBlockReason] = useState('');
  const [message, setMessage] = useState<string | null>(null);

  const run = async (body: Record<string, unknown>) => {
    const result = await adminAction(body);
    setMessage(result.message);
    state.reload();
    audit.reload();
    return result.ok;
  };

  const maintenance = state.data?.maintenance;

  return (
    <>
      {message ? <p className="admin-muted admin-note">{message}</p> : null}
      <Grid>
        <Panel title="Maintenance mode" sub={maintenance?.enabled ? `On since ${formatDate(maintenance.updatedAt)}` : 'Off. Commands work normally.'}>
          <div className="admin-form">
            <textarea
              value={maintenanceText}
              onChange={(event) => setMaintenanceText(event.target.value)}
              placeholder={maintenance?.message ?? 'Vinto is under maintenance right now. Please try again later.'}
              rows={3}
            />
            <div className="admin-form-row">
              {maintenance?.enabled
                ? <button type="button" className="admin-button" onClick={() => void run({ action: 'maintenance', enabled: false })}>Turn off</button>
                : <button type="button" className="admin-button danger" onClick={() => void run({ action: 'maintenance', enabled: true, message: maintenanceText })}>Turn on</button>}
              <span className="admin-muted">Admins are not affected.</span>
            </div>
          </div>
        </Panel>
        <Panel title="Announcement" sub="Goes to the music channel of every active session">
          <div className="admin-form">
            <textarea value={announce} onChange={(event) => setAnnounce(event.target.value)} rows={3} maxLength={1800} placeholder="Message" />
            <div className="admin-form-row">
              <button
                type="button"
                className="admin-button"
                disabled={!announce.trim()}
                onClick={() => void run({ action: 'announce', message: announce }).then((ok) => { if (ok) setAnnounce(''); })}
              >
                Send to all sessions
              </button>
              <span className="admin-muted">{announce.length} / 1800</span>
            </div>
          </div>
        </Panel>
        <Panel title="Blocklist" sub="Blocked users are ignored. Blocked communities are left on every invite." wide>
          <form
            className="admin-form-row"
            onSubmit={(event) => {
              event.preventDefault();
              if (!/^\d+$/.test(blockId.trim())) return;
              void run({ action: `${blockType}_block`, [blockType === 'guild' ? 'guildId' : 'userId']: blockId.trim(), reason: blockReason }).then((ok) => {
                if (ok) {
                  setBlockId('');
                  setBlockReason('');
                }
              });
            }}
          >
            <select value={blockType} onChange={(event) => setBlockType(event.target.value as 'guild' | 'user')} aria-label="Block type">
              <option value="user">User</option>
              <option value="guild">Community</option>
            </select>
            <input value={blockId} onChange={(event) => setBlockId(event.target.value)} placeholder="ID" aria-label="ID" />
            <input value={blockReason} onChange={(event) => setBlockReason(event.target.value)} placeholder="Reason" aria-label="Reason" />
            <button type="submit" className="admin-button danger" disabled={!/^\d+$/.test(blockId.trim())}>Block</button>
          </form>
          {state.data ? (
            <DataTable
              rows={state.data.blocks}
              columns={[
                { key: 'type', label: 'Type', render: (row) => (row.type === 'guild' ? 'Community' : 'User') },
                { key: 'targetId', label: 'Target', render: (row) => (row.type === 'guild' ? <GuildLink id={row.targetId} name={row.name ?? row.targetId} onOpen={onOpenGuild} /> : row.targetId) },
                { key: 'reason', label: 'Reason' },
                { key: 'createdAt', label: 'Since', render: (row) => formatDate(row.createdAt) },
                { key: 'actions', label: '', render: (row) => (
                  <span className="admin-row-actions">
                    <button type="button" onClick={() => void run({ action: `${row.type}_unblock`, [row.type === 'guild' ? 'guildId' : 'userId']: row.targetId })}>Unblock</button>
                  </span>
                ) },
              ]}
              empty="Nobody is blocked"
            />
          ) : <Loading error={state.error} loading={state.loading} />}
        </Panel>
        <Panel title="Audit log" wide>
          {audit.data ? (
            <DataTable
              rows={audit.data.entries}
              columns={[
                { key: 'at', label: 'When', render: (row) => formatDate(row.at) },
                { key: 'action', label: 'Action' },
                { key: 'target', label: 'Target', render: (row) => row.target ?? '-' },
                { key: 'ok', label: 'Result', render: (row) => (row.ok ? 'ok' : 'failed') },
                { key: 'details', label: 'Details', render: (row) => <code className="admin-code">{JSON.stringify(row.details)}</code> },
              ]}
              empty="No actions yet"
            />
          ) : <Loading error={audit.error} loading={audit.loading} />}
        </Panel>
      </Grid>
    </>
  );
}
