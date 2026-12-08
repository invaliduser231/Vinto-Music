import type { Track } from '../../types/domain.ts';

export const ATTACHMENT_URL_REFRESH_LEAD_MS = 60 * 60_000;

export type AttachmentUrlRefresher = (urls: string[]) => Promise<Map<string, string>>;

type RefreshableTrack = Partial<Pick<Track, 'url' | 'thumbnailUrl' | 'nodelinkEncodedTrack' | 'nodelinkInfo'>>;

export function attachmentUrlExpiresAt(url: unknown): number | null {
  let parsed: URL;
  try {
    parsed = new URL(String(url ?? '').trim());
  } catch {
    return null;
  }
  const expires = parsed.searchParams.get('ex') ?? '';
  if (!/^[0-9a-f]{8}$/i.test(expires)) return null;
  if (!parsed.searchParams.get('is') || !/^[0-9a-f]{64}$/i.test(parsed.searchParams.get('hm') ?? '')) return null;
  if (parsed.searchParams.get('uc') === 'dp') return null;
  const seconds = Number.parseInt(expires, 16);
  return seconds > 0 ? seconds * 1_000 : null;
}

export function attachmentUrlNeedsRefresh(url: unknown, now: number = Date.now()): boolean {
  const expiresAt = attachmentUrlExpiresAt(url);
  return expiresAt != null && expiresAt - now < ATTACHMENT_URL_REFRESH_LEAD_MS;
}

export async function refreshExpiringAttachmentUrls(
  tracks: Array<RefreshableTrack | null | undefined>,
  refresh: AttachmentUrlRefresher,
  now: number = Date.now(),
): Promise<number> {
  const stale = tracks.filter((track): track is RefreshableTrack => Boolean(track && attachmentUrlNeedsRefresh(track.url, now)));
  if (!stale.length) return 0;

  const refreshed = await refresh(stale.map((track) => String(track.url)));
  let changed = 0;
  for (const track of stale) {
    const previous = String(track.url);
    const next = refreshed.get(previous);
    if (!next || next === previous) continue;
    track.url = next;
    track.thumbnailUrl = refreshThumbnailUrl(track.thumbnailUrl, previous, next);
    track.nodelinkEncodedTrack = null;
    track.nodelinkInfo = null;
    changed += 1;
  }
  return changed;
}

function refreshThumbnailUrl(thumbnailUrl: string | null | undefined, previous: string, next: string): string | null {
  if (!thumbnailUrl) return thumbnailUrl ?? null;
  let thumbnail: URL;
  let source: URL;
  let target: URL;
  try {
    thumbnail = new URL(thumbnailUrl);
    source = new URL(previous);
    target = new URL(next);
  } catch {
    return thumbnailUrl;
  }
  if (thumbnail.origin !== source.origin || thumbnail.pathname !== source.pathname) return thumbnailUrl;
  for (const key of ['ex', 'is', 'hm']) {
    const value = target.searchParams.get(key);
    if (value) thumbnail.searchParams.set(key, value);
  }
  return thumbnail.toString();
}
