import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import {
  bindGatewayMetrics,
  bindSessionMetrics,
  bindStabilitySignalMetrics,
  closeCodeLabel,
  createAppMetrics,
  destroyReasonLabel,
  recordNodeLinkProbe,
  setProcessInfo,
} from '../src/app/metrics.ts';
import { startHealthProbe } from '../src/app/healthProbe.ts';
import { Gateway } from '../src/gateway.ts';
import { MusicPlayer } from '../src/player/MusicPlayer.ts';
import { nodeLinkSourceLabel, onStabilitySignal, reportStabilitySignal, type StabilitySignal } from '../src/monitoring/stabilitySignals.ts';
import { VoiceConnection } from '../src/voice/VoiceConnection.ts';
import {
  GATEWAY_OFFLINE_MESSAGE,
  STAGE_SPEAKER_TIMEOUT_MESSAGE,
  VOICE_SERVER_TIMEOUT_MESSAGE,
  VoiceJoinRefusedError,
  classifyVoiceConnectFailure,
} from '../src/voice/voiceJoin.ts';

function sample(output: string, line: string): number | null {
  const match = output.split('\n').find((entry) => entry.startsWith(`${line} `));
  return match ? Number(match.slice(line.length + 1)) : null;
}

function createSessions() {
  const emitter = new EventEmitter() as EventEmitter & { sessions: Map<string, unknown> };
  emitter.sessions = new Map();
  return emitter;
}

test('track ends are counted by reason and early ends are split out', () => {
  const metricSet = createAppMetrics();
  const sessions = createSessions();
  const unbind = bindSessionMetrics(sessions, metricSet, { telemetryIntervalMs: 60_000 });

  sessions.emit('trackEnd', { endReason: 'finished', elapsedSeconds: 180, durationSeconds: 180 });
  sessions.emit('trackEnd', { endReason: 'error', elapsedSeconds: 30, durationSeconds: 180 });
  sessions.emit('trackEnd', { endReason: 'disconnected', elapsedSeconds: 175, durationSeconds: 180 });
  sessions.emit('trackEnd', { endReason: null, seekRestart: true, elapsedSeconds: 30 });
  sessions.emit('trackError', { track: { duration: '03:00' }, error: new Error('x') });
  unbind();

  const output = metricSet.registry.renderPrometheus();
  assert.equal(sample(output, 'fluxer_bot_track_ends_total{reason="finished"}'), 1);
  assert.equal(sample(output, 'fluxer_bot_track_ends_total{reason="error"}'), 2);
  assert.equal(sample(output, 'fluxer_bot_track_ends_total{reason="disconnected"}'), 1);
  assert.equal(sample(output, 'fluxer_bot_tracks_ended_early_total{reason="error"}'), 2);
  assert.equal(sample(output, 'fluxer_bot_tracks_ended_early_total{reason="disconnected"}'), null);
  assert.equal(sample(output, 'fluxer_bot_track_errors_total'), 1);
});

test('destroyed sessions record their reason and lifetime', () => {
  const metricSet = createAppMetrics();
  const sessions = createSessions();
  const unbind = bindSessionMetrics(sessions, metricSet, { telemetryIntervalMs: 60_000 });

  sessions.emit('destroyed', { reason: 'idle_timeout', session: { createdAt: Date.now() - 120_000 } });
  sessions.emit('destroyed', { reason: 'something_new', session: { createdAt: Date.now() - 10_000 } });
  unbind();

  const output = metricSet.registry.renderPrometheus();
  assert.equal(sample(output, 'fluxer_bot_sessions_destroyed_total{reason="idle_timeout"}'), 1);
  assert.equal(sample(output, 'fluxer_bot_sessions_destroyed_total{reason="other"}'), 1);
  assert.equal(sample(output, 'fluxer_bot_session_lifetime_seconds_bucket{le="60"}'), 1);
  assert.equal(sample(output, 'fluxer_bot_session_lifetime_seconds_bucket{le="300"}'), 2);
  assert.equal(sample(output, 'fluxer_bot_session_lifetime_seconds_count'), 2);
  assert.equal(destroyReasonLabel('shutdown'), 'shutdown');
});

test('gateway closes, invalid sessions, identifies and resumes are counted', () => {
  const metricSet = createAppMetrics();
  const gateway = new EventEmitter();
  const unbind = bindGatewayMetrics(gateway, metricSet);

  gateway.emit('close', 4009);
  gateway.emit('close', 3999);
  gateway.emit('invalid_session', { canResume: false });
  gateway.emit('identify');
  gateway.emit('resume');
  gateway.emit('resume');
  unbind();

  const output = metricSet.registry.renderPrometheus();
  assert.equal(sample(output, 'fluxer_bot_gateway_closes_total{code="4009"}'), 1);
  assert.equal(sample(output, 'fluxer_bot_gateway_closes_total{code="other"}'), 1);
  assert.equal(sample(output, 'fluxer_bot_gateway_invalid_sessions_total{resumable="false"}'), 1);
  assert.equal(sample(output, 'fluxer_bot_gateway_session_starts_total{kind="identify"}'), 1);
  assert.equal(sample(output, 'fluxer_bot_gateway_session_starts_total{kind="resume"}'), 2);
  assert.equal(closeCodeLabel(1006), '1006');
});

test('the gateway announces invalid sessions, identifies and resumes', () => {
  const gateway = new Gateway({ url: 'wss://gateway.example/', token: 'token', logger: null } as never) as never as EventEmitter & {
    _identify: () => void;
    _resume: () => void;
    _send: () => void;
    _handlePacket: (packet: unknown) => void;
    disconnect: () => void;
  };
  const seen: string[] = [];
  gateway._send = () => {};
  gateway.on('identify', () => seen.push('identify'));
  gateway.on('resume', () => seen.push('resume'));
  gateway.on('invalid_session', (payload: { canResume: boolean }) => seen.push(`invalid:${payload.canResume}`));

  gateway._identify();
  gateway._resume();
  gateway._handlePacket({ op: 9, d: true });
  gateway.disconnect();

  assert.deepEqual(seen, ['identify', 'resume', 'invalid:true']);
});

test('voice and NodeLink signals land in their counters', () => {
  const metricSet = createAppMetrics();
  const unbind = bindStabilitySignalMetrics(metricSet);

  reportStabilitySignal({ type: 'voice_connect_failed', kind: 'refused', code: 'VOICE_CHANNEL_FULL' });
  reportStabilitySignal({ type: 'voice_connect_failed', kind: 'refused', code: 'SOMETHING_ELSE' });
  reportStabilitySignal({ type: 'voice_connect_failed', kind: 'timeout', code: null });
  reportStabilitySignal({ type: 'voice_reconnect', outcome: 'failed', guildId: '1', reason: 'attempts_exhausted' });
  reportStabilitySignal({ type: 'voice_grant_swap', kind: 'region', ok: true });
  reportStabilitySignal({ type: 'nodelink_load_failed', source: 'youtube', unanswered: true });
  reportStabilitySignal({ type: 'nodelink_load_failed', source: 'weird', unanswered: true });
  unbind();
  reportStabilitySignal({ type: 'nodelink_load_failed', source: 'youtube', unanswered: true });
  recordNodeLinkProbe(metricSet, false);

  const output = metricSet.registry.renderPrometheus();
  assert.equal(sample(output, 'fluxer_bot_voice_join_refusals_total{code="VOICE_CHANNEL_FULL"}'), 1);
  assert.equal(sample(output, 'fluxer_bot_voice_join_refusals_total{code="other"}'), 1);
  assert.equal(sample(output, 'fluxer_bot_voice_connect_failures_total{kind="refused"}'), 2);
  assert.equal(sample(output, 'fluxer_bot_voice_connect_failures_total{kind="timeout"}'), 1);
  assert.equal(sample(output, 'fluxer_bot_voice_reconnects_total{outcome="failed"}'), 1);
  assert.equal(sample(output, 'fluxer_bot_voice_grant_swaps_total{kind="region",outcome="ok"}'), 1);
  assert.equal(sample(output, 'fluxer_bot_nodelink_load_failures_total{source="youtube"}'), 1);
  assert.equal(sample(output, 'fluxer_bot_nodelink_load_failures_total{source="other"}'), 1);
  assert.equal(sample(output, 'fluxer_bot_nodelink_up'), 0);
  assert.equal(sample(output, 'fluxer_bot_nodelink_unreachable_total'), 1);
});

test('process start time and build version are exported', () => {
  const metricSet = createAppMetrics();
  setProcessInfo(metricSet, { startedAtMs: 1_765_000_000_500, version: '0.18.7' });
  const output = metricSet.registry.renderPrometheus();
  assert.equal(sample(output, 'fluxer_bot_process_start_time_seconds'), 1_765_000_000);
  assert.equal(sample(output, 'fluxer_bot_build_info{version="0.18.7"}'), 1);
});

test('voice connect failures are classified by kind', () => {
  assert.equal(classifyVoiceConnectFailure(new VoiceJoinRefusedError('VOICE_CHANNEL_FULL')), 'refused');
  assert.equal(classifyVoiceConnectFailure(new Error(VOICE_SERVER_TIMEOUT_MESSAGE)), 'timeout');
  assert.equal(classifyVoiceConnectFailure(new Error(GATEWAY_OFFLINE_MESSAGE)), 'gateway');
  assert.equal(classifyVoiceConnectFailure(new Error(STAGE_SPEAKER_TIMEOUT_MESSAGE)), 'stage');
  assert.equal(classifyVoiceConnectFailure(new Error('could not establish pc connection')), 'livekit');
});

test('a failed voice connect reports its refusal code', async () => {
  const signals: StabilitySignal[] = [];
  const off = onStabilitySignal((signal) => signals.push(signal));
  const connection = new VoiceConnection({ joinVoice() {}, leaveVoice() {}, on() {}, off() {} } as never, 'guild-1', { logger: null });
  connection._connect = async () => {
    throw new VoiceJoinRefusedError('VOICE_PERMISSION_DENIED');
  };
  await assert.rejects(connection.connect('voice-1'));
  off();
  assert.deepEqual(signals, [{ type: 'voice_connect_failed', kind: 'refused', code: 'VOICE_PERMISSION_DENIED' }]);
});

test('NodeLink load failures report the source of the query', async () => {
  const signals: StabilitySignal[] = [];
  const off = onStabilitySignal((signal) => signals.push(signal));
  const player = new MusicPlayer({ async sendAudio() {}, stopAudio() {} } as never, {});
  player.nodeLinkClient = {
    enabled: true,
    buildIdentifier: (query: string, options: { searchIdentifier?: string | null }) => (
      /^https?:/.test(query) ? query : `${options.searchIdentifier}:${query}`
    ),
    loadTracks: async (query: string) => {
      if (query === 'broken') throw new Error('NodeLink request failed');
      return { loadType: 'error', exception: { message: 'blocked' } };
    },
  } as never;

  await assert.rejects(player._resolveNodeLinkTracks('broken', null, 1, { searchIdentifier: 'scsearch' }));
  await assert.rejects(player._resolveNodeLinkTracks('https://www.youtube.com/watch?v=abc', null, 1, { searchIdentifier: 'ytsearch' }));
  off();

  assert.deepEqual(signals, [
    { type: 'nodelink_load_failed', source: 'soundcloud', unanswered: true },
    { type: 'nodelink_load_answered' },
    { type: 'nodelink_load_failed', source: 'youtube', unanswered: false },
  ]);
  assert.equal(nodeLinkSourceLabel('https://music.youtube.com/watch?v=abc'), 'youtube');
  assert.equal(nodeLinkSourceLabel('https://open.spotify.com/track/1'), 'spotify');
  assert.equal(nodeLinkSourceLabel('https://example.com/a.mp3'), 'http');
  assert.equal(nodeLinkSourceLabel('dzsearch:song'), 'deezer');
  assert.equal(nodeLinkSourceLabel('song'), 'other');
});

test('the health probe reports each check result', async () => {
  const results: boolean[] = [];
  let calls = 0;
  const stop = startHealthProbe({
    check: async () => {
      calls += 1;
      if (calls > 1) throw new Error('down');
    },
    intervalMs: 1_000,
    onResult: (up) => results.push(up),
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  stop();
  assert.deepEqual(results, [true]);
});
