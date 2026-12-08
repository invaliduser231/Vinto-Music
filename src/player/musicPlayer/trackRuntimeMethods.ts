import { buildTrackId } from './trackUtils.ts';
import { parseTrackDurationSeconds } from '../trackEndReason.ts';
import type { MusicPlayer } from '../MusicPlayer.ts';
import type { Track } from '../../types/domain.ts';

export type TrackRuntimeMethods = {
  _cloneTrack(track: Track | null | undefined, overrides?: Partial<Track> & { id?: string; queuedAt?: number }): Track;
  _trackKey(track: Partial<Track> | null | undefined): string | null;
  _hasDuplicateTrack(candidate: Track | null | undefined): boolean;
  _rememberTrack(track: Track | null | undefined): void;
  _parseDurationSeconds(value: unknown): number | null;
};
type TrackRuntime = MusicPlayer & TrackRuntimeMethods;

export const trackRuntimeMethods: TrackRuntimeMethods & ThisType<TrackRuntime> = {
  _cloneTrack(track: Track | null | undefined, overrides: { id?: string; queuedAt?: number; [key: string]: unknown } = {}) {
    const next = {
      ...track,
      ...overrides,
    } as Track;
    next.id = overrides.id ?? buildTrackId();
    next.queuedAt = overrides.queuedAt ?? Date.now();
    return next;
  },

  _trackKey(track: Partial<Track> | null | undefined) {
    if (!track) return null;
    const url = String(track.url ?? '').trim().toLowerCase();
    if (url) return `url:${url}`;
    const title = String(track.title ?? '').trim().toLowerCase();
    return title ? `title:${title}` : null;
  },

  _hasDuplicateTrack(candidate: Track | null | undefined) {
    const key = this._trackKey(candidate);
    if (!key) return false;

    if (this._trackKey(this.currentTrack) === key) return true;
    return this.pendingTracks.some((track: Track) => this._trackKey(track) === key);
  },

  _rememberTrack(track: Track | null | undefined) {
    if (!track) return;

    const snapshot = this._cloneTrack(track, {
      seekStartSec: 0,
      ...(track.id ? { id: track.id } : {}),
      ...(typeof track.queuedAt === 'number' ? { queuedAt: track.queuedAt } : {}),
    });
    this.trackHistory.push(snapshot);

    if (this.trackHistory.length > this.maxHistorySize) {
      this.trackHistory.splice(0, this.trackHistory.length - this.maxHistorySize);
    }
  },

  _parseDurationSeconds(value: unknown) {
    return parseTrackDurationSeconds(value);
  },
};
