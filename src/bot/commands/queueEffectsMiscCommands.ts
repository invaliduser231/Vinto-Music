import type { AudioTiming } from '../../voice/audioPriority.ts';
import { inspect } from 'node:util';
import { ValidationError } from '../../core/errors.ts';
import {
  createCommand,
  ensureGuild,
  getSessionOrThrow,
  ensureDjAccess,
  parseRequiredInteger,
  trackLabel,
  ensureSessionTrack,
  computeVoteSkipRequirement,
  formatSeconds,
} from './commandHelpers.ts';
import { escapeMarkdown, relativeTimestamp } from '../fluxerMarkdown.ts';
import { sourceColor } from '../messageFormatter.ts';
import { cleanTrackTitle } from './helpers/formatting.ts';
import { buildInfoPayload } from './responseUtils.ts';
import { splitArtistTitle } from '../services/lyricsService.ts';
import type { CommandRegistry } from '../commandRegistry.ts';
import type { CommandContextLike, SessionLike, TrackDataLike } from './helpers/types.ts';
import type { MessagePayload } from '../../types/core.ts';
import { formatStabilityFields } from '../services/stabilityReport.ts';

const DIAG_OWNER_USER_ID = String(process.env.BOT_OWNER_USER_ID ?? '').trim() || null;
type DiagnosticPayload = Record<string, unknown> | null;
type VoicePumpDiagnostics = {
  framesCaptured?: unknown;
  frameDurationMs?: unknown;
  uptimeSec?: unknown;
  backpressureWaits?: unknown;
  concealedFrames?: unknown;
};
type VoiceTransportDiagnostics = {
  jitterMs?: unknown;
  roundTripTimeMs?: unknown;
  outboundBitrateKbps?: unknown;
};
type QueueEffectsContext = CommandContextLike & {
  startedAt?: number;
  safeTyping?: () => Promise<unknown>;
  lyrics?: {
    search: (query: string) => Promise<{
      lyrics?: string | null;
      source?: string | null;
      artist?: string | null;
      title?: string | null;
    } | null>;
  };
  sessions: CommandContextLike['sessions'] & {
    sessions?: Map<string, unknown>;
    markSnapshotDirty?: (session: SessionLike, flushSoon?: boolean) => void;
    getVoteCount?: (guildId: string, selector?: Record<string, unknown>) => number;
  };
};
type DiagnosticsSnapshot = {
  capturedAt: number;
  track: { id?: string | null; title?: string | null; source?: string | null } | null;
  player: DiagnosticPayload;
  voice: DiagnosticPayload;
  computed: {
    producedPcmMs: number;
    wallClockMs: number;
    paceRatio: number | null;
    backpressureWaits: number;
    concealedFrames: number;
    queueDepthMs: number;
    jitterMs: number;
    rttMs: number;
    outboundBitrateKbps: number;
  };
};
type TrackDiagAggregate = {
  startedAt: number;
  endedAt: number | null;
  trackId: string | null;
  trackTitle: string;
  trackSource: string;
  samples: number;
  lowBufferSamples: number;
  catchupSamples: number;
  okSamples: number;
  backpressureMax: number;
  backpressureTotal: number;
  concealedFramesMax: number;
  concealedFramesTotal: number;
  queueDepthMinMs: number;
  queueDepthMaxMs: number;
  queueDepthSumMs: number;
  paceMin: number;
  paceMax: number;
  paceSum: number;
  paceCount: number;
};
const diagSnapshotsByGuild = new Map<string, DiagnosticsSnapshot>();
const diagTrackMonitorsByGuild = new Map<string, { cleanup?: () => void }>();
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (...fnArgs: unknown[]) => Promise<unknown>;

function ensureDiagOwner(ctx: QueueEffectsContext) {
  const userId = String(ctx?.authorId ?? '').trim();
  if (DIAG_OWNER_USER_ID && userId === DIAG_OWNER_USER_ID) return;
  throw new ValidationError('This command is restricted to the bot owner.');
}

function toFixedSafe(value: unknown, digits: number = 2) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return 'n/a';
  return parsed.toFixed(digits);
}

function buildDiagSnapshot(session: SessionLike | null | undefined, playerDiagnostics: DiagnosticPayload, voiceDiagnostics: DiagnosticPayload): DiagnosticsSnapshot {
  const nowTs = Date.now();
  const pump = (voiceDiagnostics?.pump ?? null) as VoicePumpDiagnostics | null;
  const transport = (voiceDiagnostics?.transport ?? null) as VoiceTransportDiagnostics | null;
  const framesCaptured = Number.parseInt(String(pump?.framesCaptured ?? 0), 10) || 0;
  const frameDurationMs = Number.parseInt(String(pump?.frameDurationMs ?? 20), 10) || 20;
  const producedPcmMs = framesCaptured * frameDurationMs;
  const pumpUptimeSec = Number.parseInt(String(pump?.uptimeSec ?? 0), 10) || 0;
  const wallClockMs = Math.max(0, pumpUptimeSec * 1000);
  const paceRatio = wallClockMs > 0 ? producedPcmMs / wallClockMs : null;
  const activeTrack = session?.player?.displayTrack ?? session?.player?.currentTrack ?? null;

  return {
    capturedAt: nowTs,
    track: activeTrack
      ? {
          id: activeTrack.id ?? null,
          title: activeTrack.title ?? null,
          source: activeTrack.source ?? null,
        }
      : null,
    player: playerDiagnostics ?? null,
    voice: voiceDiagnostics ?? null,
    computed: {
      producedPcmMs,
      wallClockMs,
      paceRatio,
      backpressureWaits: Number.parseInt(String(pump?.backpressureWaits ?? 0), 10) || 0,
      concealedFrames: Number.parseInt(String(pump?.concealedFrames ?? 0), 10) || 0,
      queueDepthMs: Number(voiceDiagnostics?.queuedDurationMs ?? Number.NaN),
      jitterMs: Number(transport?.jitterMs ?? Number.NaN),
      rttMs: Number(transport?.roundTripTimeMs ?? Number.NaN),
      outboundBitrateKbps: Number(transport?.outboundBitrateKbps ?? Number.NaN),
    },
  };
}

function parseQueueRange(args: string[]): { from: number; to: number } | null {
  const match = /^(\d+)\s*(?:-|\s)\s*(\d+)$/.exec(args.slice(0, 2).join(' ').trim());
  if (!match) return null;
  return { from: Number(match[1]), to: Number(match[2]) };
}

function diagTimingFields(voice: DiagnosticPayload): Array<{ name: string; value: string; inline: boolean }> {
  const timing = voice?.timing as AudioTiming | null | undefined;
  if (!timing) return [];
  return [
    { name: 'Audio clock', value: `max ${timing.lateMaxMs.toFixed(1)} ms late, ${timing.late}x over 10 ms`, inline: true },
    { name: 'Real-time threads', value: `${timing.realtimeThreads} of ${timing.audioThreads}`, inline: true },
  ];
}

function describeDiagStatus(snapshot: DiagnosticsSnapshot) {
  const ratio = Number(snapshot?.computed?.paceRatio ?? Number.NaN);
  const queueDepth = Number(snapshot?.computed?.queueDepthMs ?? Number.NaN);
  const backpressureWaits = Number.parseInt(String(snapshot?.computed?.backpressureWaits ?? 0), 10) || 0;

  const flags = [];
  if (Number.isFinite(ratio) && ratio > 1.03) {
    flags.push('catch-up-speed');
  }
  if (Number.isFinite(queueDepth) && queueDepth < 40) {
    flags.push('low-buffer');
  }
  if (backpressureWaits > 0) {
    flags.push('backpressure');
  }
  return flags.length ? flags.join(', ') : 'ok';
}

function createTrackDiagAggregate(track: TrackDataLike | null | undefined): TrackDiagAggregate {
  return {
    startedAt: Date.now(),
    endedAt: null,
    trackId: track?.id ?? null,
    trackTitle: track?.title ?? 'Unknown',
    trackSource: track?.source ?? 'unknown',
    samples: 0,
    lowBufferSamples: 0,
    catchupSamples: 0,
    okSamples: 0,
    backpressureMax: 0,
    backpressureTotal: 0,
    concealedFramesMax: 0,
    concealedFramesTotal: 0,
    queueDepthMinMs: Number.POSITIVE_INFINITY,
    queueDepthMaxMs: 0,
    queueDepthSumMs: 0,
    paceMin: Number.POSITIVE_INFINITY,
    paceMax: 0,
    paceSum: 0,
    paceCount: 0,
  };
}

function addTrackDiagSample(aggregate: TrackDiagAggregate, snapshot: DiagnosticsSnapshot) {
  aggregate.samples += 1;

  const queueDepth = Number(snapshot?.computed?.queueDepthMs ?? Number.NaN);
  if (Number.isFinite(queueDepth) && queueDepth >= 0) {
    aggregate.queueDepthMinMs = Math.min(aggregate.queueDepthMinMs, queueDepth);
    aggregate.queueDepthMaxMs = Math.max(aggregate.queueDepthMaxMs, queueDepth);
    aggregate.queueDepthSumMs += queueDepth;
  }

  const pace = Number(snapshot?.computed?.paceRatio ?? Number.NaN);
  if (Number.isFinite(pace) && pace > 0) {
    aggregate.paceMin = Math.min(aggregate.paceMin, pace);
    aggregate.paceMax = Math.max(aggregate.paceMax, pace);
    aggregate.paceSum += pace;
    aggregate.paceCount += 1;
  }

  const backpressure = Number.parseInt(String(snapshot?.computed?.backpressureWaits ?? 0), 10) || 0;
  aggregate.backpressureMax = Math.max(aggregate.backpressureMax, backpressure);
  aggregate.backpressureTotal += backpressure;
  const concealedFrames = Number.parseInt(String(snapshot?.computed?.concealedFrames ?? 0), 10) || 0;
  aggregate.concealedFramesMax = Math.max(aggregate.concealedFramesMax, concealedFrames);
  aggregate.concealedFramesTotal += concealedFrames;

  const status = describeDiagStatus(snapshot);
  if (status.includes('low-buffer')) {
    aggregate.lowBufferSamples += 1;
  } else if (status.includes('catch-up-speed')) {
    aggregate.catchupSamples += 1;
  } else {
    aggregate.okSamples += 1;
  }
}

function formatTrackDiagSummary(aggregate: TrackDiagAggregate) {
  const totalDurationSec = Math.max(0, Math.round(((aggregate.endedAt ?? Date.now()) - aggregate.startedAt) / 1000));
  const avgQueue = aggregate.samples > 0 ? (aggregate.queueDepthSumMs / aggregate.samples) : Number.NaN;
  const avgPace = aggregate.paceCount > 0 ? (aggregate.paceSum / aggregate.paceCount) : Number.NaN;

  const queueMin = Number.isFinite(aggregate.queueDepthMinMs) ? aggregate.queueDepthMinMs : Number.NaN;
  const paceMin = Number.isFinite(aggregate.paceMin) ? aggregate.paceMin : Number.NaN;

  return [
    { name: 'Track', value: aggregate.trackTitle, inline: true },
    { name: 'Source', value: aggregate.trackSource, inline: true },
    { name: 'Duration', value: `${totalDurationSec}s`, inline: true },
    { name: 'Samples', value: String(aggregate.samples), inline: true },
    { name: 'Queue Min/Avg/Max', value: `${toFixedSafe(queueMin, 0)} / ${toFixedSafe(avgQueue, 0)} / ${toFixedSafe(aggregate.queueDepthMaxMs, 0)} ms`, inline: true },
    { name: 'Pace Min/Avg/Max', value: `${toFixedSafe(paceMin, 3)} / ${toFixedSafe(avgPace, 3)} / ${toFixedSafe(aggregate.paceMax, 3)}`, inline: true },
    { name: 'Low-buffer samples', value: String(aggregate.lowBufferSamples), inline: true },
    { name: 'Catch-up samples', value: String(aggregate.catchupSamples), inline: true },
    { name: 'OK samples', value: String(aggregate.okSamples), inline: true },
    { name: 'Backpressure max/total', value: `${aggregate.backpressureMax} / ${aggregate.backpressureTotal}`, inline: true },
    { name: 'Conceal max/total', value: `${aggregate.concealedFramesMax} / ${aggregate.concealedFramesTotal}`, inline: true },
  ];
}

function splitTextIntoPages(text: unknown, maxChars: number = 900) {
  const value = String(text ?? '').trim();
  if (!value) return [];
  if (value.length <= maxChars) return [value];

  const pages = [];
  const lines = value.split('\n');
  let current = '';

  for (const lineRaw of lines) {
    const line = String(lineRaw ?? '');
    const candidate = current ? `${current}\n${line}` : line;
    if (candidate.length <= maxChars) {
      current = candidate;
      continue;
    }

    if (current) {
      pages.push(current);
      current = '';
    }

    if (line.length <= maxChars) {
      current = line;
      continue;
    }

    for (let i = 0; i < line.length; i += maxChars) {
      pages.push(line.slice(i, i + maxChars));
    }
  }

  if (current) pages.push(current);
  return pages.filter(Boolean);
}

function formatEvalResult(value: unknown) {
  if (typeof value === 'string') return value;
  return inspect(value, {
    depth: 4,
    breakLength: 100,
    maxArrayLength: 100,
    maxStringLength: 20_000,
  });
}

function wrapCodeBlock(text: string, language: string = 'js') {
  return `\`\`\`${language}\n${text}\n\`\`\``;
}

function buildEvalPagePayload(content: string): MessagePayload {
  return {
    content,
    allowed_mentions: {
      parse: [],
      users: [],
      roles: [],
      replied_user: false,
    },
  };
}

function stripCodeFence(raw: unknown) {
  const trimmed = String(raw ?? '').trim();
  const fenced = /^```[a-zA-Z0-9+-]*\r?\n?([\s\S]*?)\r?\n?```$/.exec(trimmed);
  if (fenced) return String(fenced[1] ?? '').trim();
  const inline = /^`([^`]+)`$/.exec(trimmed);
  if (inline) return String(inline[1] ?? '').trim();
  return trimmed;
}

async function executeOwnerEval(code: string, ctx: QueueEffectsContext) {
  try {
    const expressionExecutor = new AsyncFunction(
      'ctx',
      'process',
      'globalThis',
      '"use strict"; return (' + code + ');'
    );
    return await expressionExecutor(ctx, process, globalThis);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }

  const statementExecutor = new AsyncFunction(
    'ctx',
    'process',
    'globalThis',
    `"use strict";\n${code}`
  );
  return statementExecutor(ctx, process, globalThis);
}

const LYRICS_PAGE_CHARS = 1800;

const LYRICS_PROVIDER_LABELS: Record<string, string> = {
  'lrclib.net': 'LRCLIB',
  'lyrics.ovh': 'Lyrics.ovh',
};

export function splitLyricsPages(text: string, maxChars: number = LYRICS_PAGE_CHARS): string[] {
  const stanzas = String(text ?? '').trim().split(/\n\s*\n/).map((stanza) => stanza.trim()).filter(Boolean);
  const pages: string[] = [];
  let current = '';
  for (const stanza of stanzas) {
    const candidate = current ? `${current}\n\n${stanza}` : stanza;
    if (candidate.length <= maxChars) {
      current = candidate;
      continue;
    }
    if (current) pages.push(current);
    current = '';
    if (stanza.length <= maxChars) {
      current = stanza;
      continue;
    }
    pages.push(...splitTextIntoPages(stanza, maxChars));
  }
  if (current) pages.push(current);
  return pages;
}

type LyricsHeader = {
  title: string;
  artist: string | null;
  url: string | null;
  thumbnailUrl: string | null;
  source: string | null;
};

function buildLyricsPagePayload(
  ctx: QueueEffectsContext,
  header: LyricsHeader,
  provider: string,
  pageText: string,
  pageIndex: number,
  totalPages: number
): MessagePayload {
  const providerLabel = LYRICS_PROVIDER_LABELS[provider] ?? provider;
  const footer = totalPages > 1
    ? ctx.t('lyrics.footer', { current: pageIndex, total: totalPages, source: providerLabel })
    : ctx.t('lyrics.footerSource', { source: providerLabel });
  return buildInfoPayload(ctx, header.title, pageText, [], {
    color: sourceColor(header.source),
    author: header.artist ? { name: header.artist } : null,
    url: header.url,
    thumbnailUrl: header.thumbnailUrl,
    footer,
  });
}

export function registerQueueEffectsAndMiscCommands(registry: CommandRegistry) {
  registry.register(createCommand({
    name: 'eval',
    category: 'vinto',
    description: 'Owner-only JavaScript evaluation.',
    usage: 'eval <code>',
    hidden: true,
    async execute(ctx: CommandContextLike) {
      const typedCtx = ctx as QueueEffectsContext;
      ensureDiagOwner(typedCtx);

      const code = stripCodeFence(ctx.rawArgs ?? ctx.args.join(' '));
      if (!code) {
        throw new ValidationError(`Usage: ${ctx.prefix}eval <code>`);
      }

      try {
        const result = await executeOwnerEval(code, typedCtx);
        const rendered = formatEvalResult(result);
        const pages = splitTextIntoPages(rendered, 1_700);

        if (!pages.length) {
          await typedCtx.reply.success('Eval completed with no output.');
          return;
        }

        if (pages.length === 1) {
          await typedCtx.sendPaginated([buildEvalPagePayload(wrapCodeBlock(pages[0] ?? '', 'js').slice(0, 1_950))]);
          return;
        }

        await typedCtx.sendPaginated(
          pages.map((page, index) => buildEvalPagePayload(
            `${wrapCodeBlock(page, 'js')}\nPage ${index + 1}/${pages.length}`.slice(0, 1_950)
          ))
        );
      } catch (error) {
        const rendered = error instanceof Error
          ? `${error.name}: ${error.message}\n${error.stack ?? ''}`.trim()
          : formatEvalResult(error);
        const pages = splitTextIntoPages(rendered, 1_700);
        await typedCtx.sendPaginated(
          (pages.length ? pages : ['Unknown eval error']).map((page, index) => buildEvalPagePayload(
            `${wrapCodeBlock(page, 'txt')}\nError ${index + 1}/${Math.max(1, pages.length)}`.slice(0, 1_950)
          ))
        );
      }
    },
  }));

  registry.register(createCommand({
    name: 'diag',
    category: 'vinto',
    aliases: ['audiodiag'],
    description: 'Owner-only playback diagnostics, per-track report and stability summary.',
    usage: 'diag [now|last|track|cancel|stability]',
    hidden: true,
    async execute(ctx: CommandContextLike) {
      const typedCtx = ctx as QueueEffectsContext;
      ensureDiagOwner(typedCtx);
      ensureGuild(ctx);

      const mode = String(ctx.args[0] ?? 'now').trim().toLowerCase();
      const key = String(ctx.guildId);
      const activeMonitor = diagTrackMonitorsByGuild.get(key);

      if (mode === 'stability') {
        if (!typedCtx.stability) {
          await typedCtx.reply.warning('The stability report needs MongoDB.');
          return;
        }
        const windows = await Promise.all([typedCtx.stability.window(7), typedCtx.stability.window(30)]);
        await typedCtx.reply.info('Stability (last 7 and 30 days)', formatStabilityFields(windows));
        return;
      }

      if (mode === 'cancel') {
        if (!activeMonitor) {
          await typedCtx.reply.warning('No active per-track diagnostics run.');
          return;
        }
        try {
          activeMonitor.cleanup?.();
        } catch {
          // ignore monitor cleanup errors
        }
        diagTrackMonitorsByGuild.delete(key);
        await typedCtx.reply.info('Per-track diagnostics cancelled.');
        return;
      }

      if (mode === 'track') {
        if (activeMonitor) {
          await typedCtx.reply.warning('A per-track diagnostics run is already active.');
          return;
        }

        const session = getSessionOrThrow(ctx);
        ensureSessionTrack(ctx, session);
        const targetTrack = session.player.displayTrack ?? session.player.currentTrack;
        const aggregate = createTrackDiagAggregate(targetTrack);
        let intervalHandle: ReturnType<typeof setInterval> | null = null;

        const sampleNow = async () => {
          const playerDiagnostics = typeof session.player?.getDiagnostics === 'function'
            ? session.player.getDiagnostics()
            : (typeof session.player?.getState === 'function' ? session.player.getState() : null);
          const voiceDiagnostics = typeof session.connection?.getDiagnostics === 'function'
            ? await session.connection.getDiagnostics()
            : null;
          const snapshot = buildDiagSnapshot(session, playerDiagnostics, voiceDiagnostics);
          addTrackDiagSample(aggregate, snapshot);
        };

        let finalized = false;
        const finalize = async (reason: string) => {
          if (finalized) return;
          finalized = true;

          if (intervalHandle) clearInterval(intervalHandle);
          session.player.off?.('trackEnd', onTrackEnd);
          session.player.off?.('trackStart', onTrackStart);
          diagTrackMonitorsByGuild.delete(key);

          aggregate.endedAt = Date.now();
          const fields = [
            ...formatTrackDiagSummary(aggregate),
            ...diagTimingFields((await session.connection?.getDiagnostics?.()) ?? null),
            { name: 'End reason', value: reason, inline: true },
          ];
          await typedCtx.reply.info('Audio diagnostics (track summary)', fields);
        };

        const onTrackEnd = async ({ track }: { track?: TrackDataLike | null }) => {
          if (!track || String(track.id ?? '') !== String(aggregate.trackId ?? '')) return;
          await finalize('track_ended');
        };
        const onTrackStart = async (track: TrackDataLike | null | undefined) => {
          if (!track) return;
          if (String(track.id ?? '') === String(aggregate.trackId ?? '')) return;
          await finalize('track_changed');
        };

        session.player.on('trackEnd', onTrackEnd);
        session.player.on('trackStart', onTrackStart);

        intervalHandle = setInterval(() => {
          sampleNow().catch(() => null);
        }, 1_000);
        intervalHandle.unref?.();

        const cleanup = () => {
          clearInterval(intervalHandle);
          session.player.off?.('trackEnd', onTrackEnd);
          session.player.off?.('trackStart', onTrackStart);
        };
        diagTrackMonitorsByGuild.set(key, { cleanup });

        await sampleNow().catch(() => null);
        await typedCtx.reply.info(
          `Per-track diagnostics started for **${aggregate.trackTitle}**. I will send the summary when this track ends.`
        );
        return;
      }

      if (mode === 'last') {
        const previous = diagSnapshotsByGuild.get(key);
        if (!previous) {
          await typedCtx.reply.warning('No previous diagnostics snapshot found. Run `diag now` first.');
          return;
        }

        await typedCtx.reply.info('Audio diagnostics (last)', [
          { name: 'Captured', value: relativeTimestamp(previous.capturedAt), inline: true },
          { name: 'Track', value: previous.track?.title ?? 'none', inline: true },
          { name: 'Source', value: previous.track?.source ?? 'n/a', inline: true },
          { name: 'Pace ratio', value: toFixedSafe(previous.computed?.paceRatio, 3), inline: true },
          { name: 'Queue depth', value: `${toFixedSafe(previous.computed?.queueDepthMs, 0)} ms`, inline: true },
          { name: 'Backpressure', value: String(previous.computed?.backpressureWaits ?? 0), inline: true },
          { name: 'Concealed frames', value: String(previous.computed?.concealedFrames ?? 0), inline: true },
          { name: 'RTT/Jitter', value: `${toFixedSafe(previous.computed?.rttMs, 0)} / ${toFixedSafe(previous.computed?.jitterMs, 0)} ms`, inline: true },
          { name: 'Output bitrate', value: `${toFixedSafe(previous.computed?.outboundBitrateKbps, 0)} kbps`, inline: true },
          { name: 'Status', value: describeDiagStatus(previous), inline: true },
        ]);
        return;
      }

      if (mode !== 'now') {
        throw new ValidationError(`Usage: ${ctx.prefix}diag [now|last|track|cancel|stability]`);
      }

      const session = getSessionOrThrow(ctx);
      const playerDiagnostics = typeof session.player?.getDiagnostics === 'function'
        ? session.player.getDiagnostics()
        : (typeof session.player?.getState === 'function' ? session.player.getState() : null);
      const voiceDiagnostics = typeof session.connection?.getDiagnostics === 'function'
        ? await session.connection.getDiagnostics()
        : null;
      const snapshot = buildDiagSnapshot(session, playerDiagnostics, voiceDiagnostics);
      diagSnapshotsByGuild.set(key, snapshot);

      await typedCtx.reply.info('Audio diagnostics (now)', [
        { name: 'Captured', value: relativeTimestamp(snapshot.capturedAt), inline: true },
        { name: 'Track', value: snapshot.track?.title ?? 'none', inline: true },
        { name: 'Source', value: snapshot.track?.source ?? 'n/a', inline: true },
        { name: 'Pace ratio', value: toFixedSafe(snapshot.computed?.paceRatio, 3), inline: true },
        { name: 'Queue depth', value: `${toFixedSafe(snapshot.computed?.queueDepthMs, 0)} ms`, inline: true },
        { name: 'Backpressure', value: String(snapshot.computed?.backpressureWaits ?? 0), inline: true },
        { name: 'Concealed frames', value: String(snapshot.computed?.concealedFrames ?? 0), inline: true },
        { name: 'RTT/Jitter', value: `${toFixedSafe(snapshot.computed?.rttMs, 0)} / ${toFixedSafe(snapshot.computed?.jitterMs, 0)} ms`, inline: true },
        { name: 'Output bitrate', value: `${toFixedSafe(snapshot.computed?.outboundBitrateKbps, 0)} kbps`, inline: true },
        ...diagTimingFields(voiceDiagnostics),
        { name: 'Status', value: describeDiagStatus(snapshot), inline: true },
      ]);
    },
  }));

  registry.register(createCommand({
    name: 'remove',
    category: 'queue',
    aliases: ['rm'],
    description: 'Remove a queued track or a range of tracks by index (from queue view).',
    usage: 'remove <index|from-to>',
    async execute(ctx: CommandContextLike) {
      const typedCtx = ctx as QueueEffectsContext;
      ensureGuild(ctx);
      const session = getSessionOrThrow(ctx);
      ensureDjAccess(ctx, session, 'access.removeTracks');

      const range = parseQueueRange(ctx.args);
      if (range) {
        const removedTracks = range.to >= range.from
          ? session.player.removeRangeFromQueue(range.from, range.to)
          : [];
        if (!removedTracks.length) {
          await ctx.reply.warning(ctx.t('queue.invalidIndex'));
          return;
        }
        typedCtx.sessions.markSnapshotDirty?.(session, true);
        await ctx.reply.success(ctx.t('queue.removedRange', { count: removedTracks.length }));
        return;
      }

      const index = parseRequiredInteger(ctx.args[0], 'field.index', ctx.t);
      const removed = session.player.removeFromQueue(index);

      if (!removed) {
        await ctx.reply.warning(ctx.t('queue.invalidIndex'));
        return;
      }

      typedCtx.sessions.markSnapshotDirty?.(session, true);
      await ctx.reply.success(ctx.t('queue.removed', { track: trackLabel(removed) }));
    },
  }));

  registry.register(createCommand({
    name: 'clear',
    category: 'queue',
    aliases: ['cq', 'clr'],
    description: 'Clear all pending tracks or a range of them.',
    usage: 'clear [from-to]',
    async execute(ctx: CommandContextLike) {
      const typedCtx = ctx as QueueEffectsContext;
      ensureGuild(ctx);
      const session = getSessionOrThrow(ctx);
      ensureDjAccess(ctx, session, 'access.clearQueue');

      if (ctx.args.length) {
        const range = parseQueueRange(ctx.args);
        if (!range) {
          throw new ValidationError(ctx.t('queue.clearUsage', { prefix: ctx.prefix }));
        }
        const removedTracks = range.to >= range.from
          ? session.player.removeRangeFromQueue(range.from, range.to)
          : [];
        if (!removedTracks.length) {
          await ctx.reply.warning(ctx.t('queue.invalidIndex'));
          return;
        }
        typedCtx.sessions.markSnapshotDirty?.(session, true);
        await ctx.reply.success(ctx.t('queue.cleared', { count: removedTracks.length }));
        return;
      }

      const removed = session.player.pendingTracks.length;
      session.player.clearQueue();

      typedCtx.sessions.markSnapshotDirty?.(session, true);
      await ctx.reply.success(ctx.t('queue.cleared', { count: removed }));
    },
  }));

  registry.register(createCommand({
    name: 'move',
    category: 'queue',
    aliases: ['mv'],
    description: 'Move a queued track to another position.',
    usage: 'move <from> <to>',
    async execute(ctx: CommandContextLike) {
      const typedCtx = ctx as QueueEffectsContext;
      ensureGuild(ctx);
      const session = getSessionOrThrow(ctx);
      ensureDjAccess(ctx, session, 'access.moveTracks');

      const from = parseRequiredInteger(ctx.args[0], 'field.index', ctx.t);
      const to = parseRequiredInteger(ctx.args[1], 'field.position', ctx.t);
      const track = session.player.pendingTracks[from - 1] ?? null;
      if (!track || !session.player.moveQueueItem(from, to)) {
        await ctx.reply.warning(ctx.t('queue.invalidIndex'));
        return;
      }

      typedCtx.sessions.markSnapshotDirty?.(session, true);
      await ctx.reply.success(ctx.t('queue.moved', { track: trackLabel(track), position: to }));
    },
  }));

  registry.register(createCommand({
    name: 'shuffle',
    category: 'queue',
    aliases: ['mix'],
    description: 'Shuffle pending queue tracks.',
    usage: 'shuffle',
    async execute(ctx: CommandContextLike) {
      const typedCtx = ctx as QueueEffectsContext;
      ensureGuild(ctx);
      const session = getSessionOrThrow(ctx);
      ensureDjAccess(ctx, session, 'access.shuffleQueue');

      const count = session.player.shuffleQueue();
      typedCtx.sessions.markSnapshotDirty?.(session, true);
      await ctx.reply.success(ctx.t('queue.shuffled', { count: Number(count) }));
    },
  }));

  registry.register(createCommand({
    name: 'loop',
    category: 'queue',
    aliases: ['repeat', 'lp'],
    description: 'Set loop mode: off, track, queue.',
    usage: 'loop <off|track|queue>',
    async execute(ctx: CommandContextLike) {
      const typedCtx = ctx as QueueEffectsContext;
      ensureGuild(ctx);
      const session = getSessionOrThrow(ctx);
      ensureDjAccess(ctx, session, 'access.changeLoop');

      if (!ctx.args.length) {
        await ctx.reply.info(ctx.t('loop.current', { mode: String(session.player.loopMode ?? 'off') }));
        return;
      }

      const modeArg = String(ctx.args[0] ?? 'off');
      const mode = session.player.setLoopMode(modeArg);
      typedCtx.sessions.markSnapshotDirty?.(session, true);
      await ctx.reply.success(ctx.t('loop.set', { mode: String(mode) }));
    },
  }));

  registry.register(createCommand({
    name: 'volume',
    category: 'sound',
    aliases: ['vol', 'v'],
    description: 'Get/set volume percentage.',
    usage: 'volume [0-200]',
    async execute(ctx: CommandContextLike) {
      const typedCtx = ctx as QueueEffectsContext;
      ensureGuild(ctx);
      const session = getSessionOrThrow(ctx);
      ensureDjAccess(ctx, session, 'access.changeVolume');

      if (!ctx.args.length) {
        await ctx.reply.info(ctx.t('volume.current', { percent: Number(session.player.volumePercent ?? 100) }));
        return;
      }

      const volumeArg = parseRequiredInteger(ctx.args[0], 'field.volume', ctx.t);
      const next = session.player.setVolumePercent(volumeArg);
      typedCtx.sessions.markSnapshotDirty?.(session, true);
      await ctx.reply.success(ctx.t('volume.set', { percent: next }));
    },
  }));

  registry.register(createCommand({
    name: 'kicktimer',
    category: 'settings',
    aliases: ['mentalhealthkicktimer'],
    description: 'Schedule disconnecting everyone from voice after a delay.',
    usage: 'kicktimer <seconds|off>',
    async execute(ctx: CommandContextLike) {
      const typedCtx = ctx as QueueEffectsContext;
      ensureGuild(ctx);
      const session = getSessionOrThrow(ctx);
      ensureDjAccess(ctx, session, 'access.manageKickTimer');

      const sessions = typedCtx.sessions as QueueEffectsContext['sessions'] & {
        scheduleKickTimer?: (session: SessionLike, durationSec: number, options?: { requestedBy?: string | null }) => { durationSec: number };
        cancelKickTimer?: (session: SessionLike) => boolean;
        getKickTimerInfo?: (session: SessionLike) => { remainingSec: number; durationSec: number; requestedBy: string | null } | null;
      };

      const rawArg = String(ctx.args[0] ?? '').trim().toLowerCase();

      if (!rawArg) {
        const info = sessions.getKickTimerInfo?.(session) ?? null;
        if (!info) {
          await ctx.reply.info(ctx.t('kicktimer.inactive', { prefix: ctx.prefix }));
          return;
        }
        await ctx.reply.info(
          ctx.t('kicktimer.active', { remaining: formatSeconds(info.remainingSec), total: formatSeconds(info.durationSec) })
        );
        return;
      }

      if (['off', 'cancel', 'stop', 'clear', '0'].includes(rawArg)) {
        const cancelled = sessions.cancelKickTimer?.(session) ?? false;
        await ctx.reply.success(cancelled ? ctx.t('kicktimer.cancelled') : ctx.t('kicktimer.noneActive'));
        return;
      }

      const seconds = parseRequiredInteger(ctx.args[0], 'field.seconds', ctx.t);
      const minSeconds = 5;
      const maxSeconds = 86_400;
      if (seconds < minSeconds || seconds > maxSeconds) {
        throw new ValidationError(ctx.t('kicktimer.rangeError', { min: minSeconds, max: maxSeconds }));
      }

      if (typeof sessions.scheduleKickTimer !== 'function') {
        throw new ValidationError(ctx.t('kicktimer.unavailable'));
      }

      sessions.scheduleKickTimer(session, seconds, { requestedBy: ctx.authorId });
      await ctx.reply.success(
        ctx.t('kicktimer.set', { duration: formatSeconds(seconds), prefix: ctx.prefix })
      );
    },
  }));

  registry.register(createCommand({
    name: 'filter',
    category: 'sound',
    aliases: ['fx', 'filters'],
    description: 'Set audio filter preset.',
    usage: 'filter [off|bassboost|nightcore|vaporwave|8d|soft|karaoke|radio]',
    async execute(ctx: CommandContextLike) {
      ensureGuild(ctx);
      const session = getSessionOrThrow(ctx);
      ensureDjAccess(ctx, session, 'access.changeFilters');

      if (!ctx.args.length) {
        await ctx.reply.info(
          ctx.t('filter.current', { preset: session.player.getAudioEffectsState().filterPreset }),
          [{ name: ctx.t('common.available'), value: session.player.getAvailableFilterPresets().join(', ').slice(0, 1000) }]
        );
        return;
      }

      const filter = session.player.setFilterPreset(String(ctx.args[0] ?? 'off'));
      await ctx.reply.success(ctx.t('filter.set', { preset: filter }));
    },
  }));

  registry.register(createCommand({
    name: 'eq',
    category: 'sound',
    description: 'Set EQ preset.',
    usage: 'eq [flat|pop|rock|edm|vocal]',
    async execute(ctx: CommandContextLike) {
      ensureGuild(ctx);
      const session = getSessionOrThrow(ctx);
      ensureDjAccess(ctx, session, 'access.changeEq');

      if (!ctx.args.length) {
        await ctx.reply.info(
          ctx.t('eq.current', { preset: session.player.getAudioEffectsState().eqPreset }),
          [{ name: ctx.t('common.available'), value: session.player.getAvailableEqPresets().join(', ').slice(0, 1000) }]
        );
        return;
      }

      const args = [...ctx.args];
      if (String(args[0]).toLowerCase() === 'preset') {
        args.shift();
      }

      const presetArg = String(args[0] ?? 'flat');
      const preset = session.player.setEqPreset(presetArg);
      await ctx.reply.success(ctx.t('eq.set', { preset }));
    },
  }));

  registry.register(createCommand({
    name: 'tempo',
    category: 'sound',
    aliases: ['speed'],
    description: 'Set playback tempo (0.5 - 2.0).',
    usage: 'tempo <0.5-2.0>',
    async execute(ctx: CommandContextLike) {
      ensureGuild(ctx);
      const session = getSessionOrThrow(ctx);
      ensureDjAccess(ctx, session, 'access.changeTempo');

      const tempoArg = Number.parseFloat(String(ctx.args[0] ?? ''));
      if (!Number.isFinite(tempoArg)) {
        throw new ValidationError(ctx.t('tempo.invalid'));
      }
      const tempo = session.player.setTempoRatio(tempoArg);
      await ctx.reply.success(ctx.t('tempo.set', { value: tempo.toFixed(2) }));
    },
  }));

  registry.register(createCommand({
    name: 'pitch',
    category: 'sound',
    description: 'Set pitch shift in semitones (-12 to +12).',
    usage: 'pitch <-12..12>',
    async execute(ctx: CommandContextLike) {
      ensureGuild(ctx);
      const session = getSessionOrThrow(ctx);
      ensureDjAccess(ctx, session, 'access.changePitch');

      const pitchArg = parseRequiredInteger(ctx.args[0], 'field.pitch', ctx.t);
      const pitch = session.player.setPitchSemitones(pitchArg);
      const signed = pitch >= 0 ? `+${pitch}` : String(pitch);
      await ctx.reply.success(ctx.t('pitch.set', { value: signed }));
    },
  }));

  registry.register(createCommand({
    name: 'effects',
    category: 'sound',
    aliases: ['fxstate'],
    description: 'Show current audio effect state.',
    usage: 'effects',
    async execute(ctx: CommandContextLike) {
      ensureGuild(ctx);
      const session = getSessionOrThrow(ctx);

      const state = session.player.getAudioEffectsState();
      await ctx.reply.info('', [
        { name: ctx.t('effects.filter'), value: state.filterPreset, inline: true },
        { name: ctx.t('effects.eq'), value: state.eqPreset, inline: true },
        { name: ctx.t('effects.tempo'), value: `${state.tempoRatio.toFixed(2)}x`, inline: true },
        { name: ctx.t('effects.pitch'), value: String(state.pitchSemitones), inline: true },
      ], { title: ctx.t('effects.title') });
    },
  }));

  registry.register(createCommand({
    name: 'voteskip',
    category: 'playback',
    aliases: ['vs'],
    description: 'Show current vote-skip progress.',
    usage: 'voteskip',
    async execute(ctx: CommandContextLike) {
      ensureGuild(ctx);
      const session = getSessionOrThrow(ctx);
      ensureSessionTrack(ctx, session);

      const needed = computeVoteSkipRequirement(ctx, session);
      const current = typeof ctx.sessions.getVoteCount === 'function' ? ctx.sessions.getVoteCount(ctx.guildId, {
        voiceChannelId: ctx.activeVoiceChannelId,
        textChannelId: ctx.channelId,
      }) : 0;
      await ctx.reply.info(ctx.t('voteskip.progress', { current, needed }));
    },
  }));

  registry.register(createCommand({
    name: 'lyrics',
    category: 'playback',
    aliases: ['ly', 'lyric'],
    description: 'Show lyrics for current track or a query.',
    usage: 'lyrics [artist - title]',
    async execute(ctx: CommandContextLike) {
      const typedCtx = ctx as QueueEffectsContext;
      const query = typedCtx.args.join(' ').trim();
      const session = typedCtx.guildId ? typedCtx.sessions.get(typedCtx.guildId, {
        voiceChannelId: typedCtx.activeVoiceChannelId,
        textChannelId: typedCtx.channelId,
      }) : null;
      const currentTrack = session?.player?.currentTrack ?? null;
      const fallbackTitle = String(currentTrack?.title ?? '').trim();
      const fallbackArtist = String(currentTrack?.artist ?? '').trim();
      const fallback = fallbackArtist && fallbackTitle
        ? `${fallbackArtist} - ${fallbackTitle}`
        : (fallbackTitle || null);
      const effectiveQuery = query || fallback;

      if (!effectiveQuery) {
        throw new ValidationError(ctx.t('lyrics.needQuery'));
      }

      await typedCtx.safeTyping?.();
      if (!typedCtx.lyrics) {
        throw new ValidationError(ctx.t('lyrics.unavailable'));
      }
      const result = await typedCtx.lyrics.search(effectiveQuery);
      if (!result) {
        await typedCtx.reply.warning(typedCtx.t('lyrics.notFound', { query: escapeMarkdown(effectiveQuery) }));
        return;
      }

      const pages = splitLyricsPages(escapeMarkdown(result.lyrics));
      if (!pages.length) {
        await typedCtx.reply.warning(typedCtx.t('lyrics.notFound', { query: escapeMarkdown(effectiveQuery) }));
        return;
      }

      const parsed = query ? splitArtistTitle(query) : null;
      const header: LyricsHeader = query
        ? {
            title: escapeMarkdown(String(result.title ?? '').trim() || parsed?.title || query),
            artist: escapeMarkdown(String(result.artist ?? '').trim() || parsed?.artist || '') || null,
            url: null,
            thumbnailUrl: null,
            source: null,
          }
        : {
            title: escapeMarkdown(cleanTrackTitle(currentTrack)),
            artist: fallbackArtist ? escapeMarkdown(fallbackArtist) : null,
            url: currentTrack?.url ?? null,
            thumbnailUrl: currentTrack?.thumbnailUrl ?? null,
            source: currentTrack?.source ?? null,
          };
      const payloads = pages.map((pageText: string, idx: number) => buildLyricsPagePayload(
        typedCtx,
        header,
        String(result.source ?? 'unknown'),
        pageText,
        idx + 1,
        pages.length
      ));
      await typedCtx.sendPaginated(payloads);
    },
  }));
}



