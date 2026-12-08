export const TRACK_END_REASONS = ['finished', 'skipped', 'error', 'stopped', 'disconnected', 'replaced'] as const;

export type TrackEndReason = typeof TRACK_END_REASONS[number];

export const EARLY_END_FRACTION = 0.9;

const EARLY_CLOSE_MIN_REMAINING_SEC = 10;

const STOPPING_DESTROY_REASONS: ReadonlySet<string> = new Set([
  'manual',
  'manual_command',
  'dashboard',
  'idle_timeout',
  'shutdown',
]);

export function isTrackEndReason(value: unknown): value is TrackEndReason {
  return typeof value === 'string' && (TRACK_END_REASONS as readonly string[]).includes(value);
}

export type TrackEndContext = {
  skipRequested: boolean;
  requestedReason: TrackEndReason | null;
  voiceConnected: boolean | null;
  isLive: boolean;
  elapsedSeconds: number | null;
  durationSeconds: number | null;
};

export function resolveTrackEndReason(context: TrackEndContext): TrackEndReason {
  if (context.skipRequested) return context.requestedReason ?? 'skipped';
  if (context.voiceConnected === false) return 'disconnected';
  if (context.isLive) return 'error';
  if (
    context.durationSeconds != null
    && context.elapsedSeconds != null
    && context.elapsedSeconds < context.durationSeconds - EARLY_CLOSE_MIN_REMAINING_SEC
  ) {
    return 'error';
  }
  return 'finished';
}

export function trackEndReasonForDestroy(destroyReason: unknown): TrackEndReason {
  return STOPPING_DESTROY_REASONS.has(String(destroyReason ?? '')) ? 'stopped' : 'disconnected';
}

export function parseTrackDurationSeconds(value: unknown): number | null {
  if (!value || typeof value !== 'string') return null;
  if (value.toLowerCase() === 'unknown') return null;

  const parts = value.split(':').map((part) => Number.parseInt(part, 10));
  if (!parts.every((part) => Number.isFinite(part))) return null;

  if (parts.length === 2) {
    return (parts[0] ?? 0) * 60 + (parts[1] ?? 0);
  }
  if (parts.length === 3) {
    return (parts[0] ?? 0) * 3600 + (parts[1] ?? 0) * 60 + (parts[2] ?? 0);
  }

  return null;
}

export function isEarlyTrackEnd(
  reason: TrackEndReason | null | undefined,
  elapsedSeconds: number | null | undefined,
  durationSeconds: number | null | undefined,
): boolean {
  if (reason !== 'error' && reason !== 'disconnected') return false;
  const duration = Number(durationSeconds);
  if (!Number.isFinite(duration) || duration <= 0) return false;
  const elapsed = Math.max(0, Number(elapsedSeconds ?? 0) || 0);
  return elapsed < duration * EARLY_END_FRACTION;
}
