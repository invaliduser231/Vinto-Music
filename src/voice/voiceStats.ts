import { FRAME_DURATION_MS } from './pcmAudio.ts';

const STATS_TIMEOUT_MS = 750;

export type PeerConnectionLike = {
  getStats?: () => Promise<unknown> | unknown;
};

type StatsRowLike = {
  type?: string;
  kind?: string;
  mediaType?: string;
  bytesSent?: number;
  packetsSent?: number;
  packetsLost?: number;
  roundTripTime?: number;
  jitter?: number;
};

export type PumpStats = {
  startedAtMs: number | null;
  bytesIn: number;
  framesCaptured: number;
  concealedFrames: number;
  maxQueuedDurationMs: number;
  backpressureWaits: number;
  pendingBufferBytes: number;
};

export type PumpStatsSample = { tsMs: number; bytesIn: number; framesCaptured: number };

export type TransportStatsState = { bytesSent: number; tsMs: number };

export type TransportStats = {
  outboundBitrateKbps: number | null;
  packetsSent: number | null;
  packetsLost: number | null;
  roundTripTimeMs: number | null;
  jitterMs: number | null;
};

export function createPumpStats(): PumpStats {
  return {
    startedAtMs: null,
    bytesIn: 0,
    framesCaptured: 0,
    concealedFrames: 0,
    maxQueuedDurationMs: 0,
    backpressureWaits: 0,
    pendingBufferBytes: 0,
  };
}

export function summarizePumpStats(stats: PumpStats, prev: PumpStatsSample | null, nowMs: number) {
  let inputKbps = null;
  let framesPerSec = null;
  if (prev && nowMs > prev.tsMs) {
    const deltaMs = nowMs - prev.tsMs;
    const deltaBytes = Math.max(0, stats.bytesIn - prev.bytesIn);
    const deltaFrames = Math.max(0, stats.framesCaptured - prev.framesCaptured);
    inputKbps = Math.round((deltaBytes * 8) / deltaMs);
    framesPerSec = Number(((deltaFrames * 1000) / deltaMs).toFixed(1));
  }

  return {
    inputKbps,
    framesPerSec,
    frameDurationMs: FRAME_DURATION_MS,
    bytesIn: stats.bytesIn,
    framesCaptured: stats.framesCaptured,
    concealedFrames: stats.concealedFrames,
    pendingBufferBytes: stats.pendingBufferBytes,
    maxQueuedDurationMs: stats.maxQueuedDurationMs,
    backpressureWaits: stats.backpressureWaits,
    uptimeSec: stats.startedAtMs ? Math.max(0, Math.floor((nowMs - stats.startedAtMs) / 1000)) : 0,
  };
}

export function resolvePublisherPeerConnection(room: unknown): PeerConnectionLike | null {
  const candidate = room as {
    engine?: {
      publisher?: { pc?: PeerConnectionLike | null };
      pcManager?: { publisher?: { pc?: PeerConnectionLike | null } };
      client?: {
        pcManager?: { publisher?: { pc?: PeerConnectionLike | null } };
        publisher?: { pc?: PeerConnectionLike | null };
      };
    };
  } | null;
  if (!candidate) return null;

  return (
    candidate?.engine?.publisher?.pc
    || candidate?.engine?.pcManager?.publisher?.pc
    || candidate?.engine?.client?.pcManager?.publisher?.pc
    || candidate?.engine?.client?.publisher?.pc
    || null
  );
}

export async function collectTransportStats(
  peerConnection: PeerConnectionLike | null,
  previous: TransportStatsState | null,
): Promise<{ stats: TransportStats; state: TransportStatsState | null } | null> {
  const getStats = peerConnection?.getStats;
  if (typeof getStats !== 'function') {
    return null;
  }

  let report: unknown;
  try {
    report = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error('stats-timeout'));
      }, STATS_TIMEOUT_MS);

      Promise.resolve(getStats.call(peerConnection))
        .then((value) => {
          clearTimeout(timeout);
          resolve(value);
        })
        .catch((err) => {
          clearTimeout(timeout);
          reject(err);
        });
    });
  } catch {
    return null;
  }

  const rows: StatsRowLike[] = [];
  if (report && typeof (report as { forEach?: (cb: (entry: StatsRowLike) => void) => void }).forEach === 'function') {
    (report as { forEach: (cb: (entry: StatsRowLike) => void) => void }).forEach((entry) => rows.push(entry));
  } else if (Array.isArray(report)) {
    rows.push(...report as StatsRowLike[]);
  } else if (report && typeof report === 'object') {
    rows.push(...Object.values(report) as StatsRowLike[]);
  }

  let bytesSent = null;
  let packetsSent = null;
  let packetsLost = null;
  let roundTripTimeSec = null;
  let jitterSec = null;

  for (const row of rows) {
    const type = String(row?.type ?? '').toLowerCase();
    const kind = String(row?.kind ?? row?.mediaType ?? '').toLowerCase();
    if (kind !== 'audio') continue;

    if (type === 'outbound-rtp') {
      if (Number.isFinite(row?.bytesSent)) bytesSent = Number(row.bytesSent);
      if (Number.isFinite(row?.packetsSent)) packetsSent = Number(row.packetsSent);
    } else if (type === 'remote-inbound-rtp') {
      if (Number.isFinite(row?.packetsLost)) packetsLost = Number(row.packetsLost);
      if (Number.isFinite(row?.roundTripTime)) roundTripTimeSec = Number(row.roundTripTime);
      if (Number.isFinite(row?.jitter)) jitterSec = Number(row.jitter);
    }
  }

  const nowMs = Date.now();
  let outboundBitrateKbps = null;
  if (Number.isFinite(bytesSent) && previous?.bytesSent != null && previous?.tsMs != null) {
    const deltaBytes = (bytesSent ?? 0) - previous.bytesSent;
    const deltaMs = nowMs - previous.tsMs;
    if (deltaBytes >= 0 && deltaMs > 0) {
      outboundBitrateKbps = Math.round((deltaBytes * 8) / deltaMs);
    }
  }

  return {
    stats: {
      outboundBitrateKbps,
      packetsSent,
      packetsLost,
      roundTripTimeMs: Number.isFinite(roundTripTimeSec) ? Math.round((roundTripTimeSec ?? 0) * 1000) : null,
      jitterMs: Number.isFinite(jitterSec) ? Math.round((jitterSec ?? 0) * 1000) : null,
    },
    state: Number.isFinite(bytesSent)
      ? { bytesSent: bytesSent ?? 0, tsMs: nowMs }
      : previous,
  };
}
