import { toDurationLabel } from '../../../player/musicPlayer/trackUtils.ts';
import type { TrackDataLike } from './types.ts';

const MEDIA_FILE_PATTERN = /\.(mp3|m4a|aac|wav|flac|ogg|oga|opus|webm|mp4|mov|mkv)$/i;
const VIDEO_FILE_PATTERN = /\.(webm|mp4|mov|mkv)$/i;
const URL_PATTERN = /https?:\/\/[^\s<>]+/i;
const THUMBNAIL_MAX_EDGE = 640;

type AttachmentLike = {
  url?: unknown;
  filename?: unknown;
  title?: unknown;
  content_type?: unknown;
  size?: unknown;
  duration?: unknown;
  width?: unknown;
  height?: unknown;
  expired?: unknown;
};

type MessageLike = Record<string, unknown> | null | undefined;

export type PlayableAttachment = {
  url: string;
  filename: string;
  title: string | null;
  contentType: string;
  size: number | null;
  durationSec: number | null;
  width: number | null;
  height: number | null;
  video: boolean;
};

export type ReplyPlaySource = {
  attachments: PlayableAttachment[];
  url: string | null;
};

function isPlayableAttachment(attachment: AttachmentLike): boolean {
  if (attachment.expired === true) return false;
  if (Number(attachment.size) === 0) return false;
  const contentType = String(attachment.content_type ?? '').toLowerCase();
  if (contentType.startsWith('audio/') || contentType.startsWith('video/')) return true;
  return MEDIA_FILE_PATTERN.test(String(attachment.filename ?? ''));
}

function positiveNumber(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function collectPlayableAttachments(message: MessageLike): PlayableAttachment[] {
  const attachments = message?.attachments;
  if (!Array.isArray(attachments)) return [];

  const playable: PlayableAttachment[] = [];
  for (const entry of attachments as AttachmentLike[]) {
    if (!entry || !isPlayableAttachment(entry)) continue;
    const url = String(entry.url ?? '').trim();
    if (!/^https?:\/\//i.test(url)) continue;
    const contentType = String(entry.content_type ?? '').toLowerCase();
    const filename = String(entry.filename ?? '').trim() || 'attachment';
    playable.push({
      url,
      filename,
      title: String(entry.title ?? '').trim() || null,
      contentType,
      size: positiveNumber(entry.size),
      durationSec: positiveNumber(entry.duration),
      width: positiveNumber(entry.width),
      height: positiveNumber(entry.height),
      video: contentType.startsWith('video/') || (!contentType.startsWith('audio/') && VIDEO_FILE_PATTERN.test(filename)),
    });
  }
  return playable;
}

export function collectPlayableAttachmentUrls(message: MessageLike): string[] {
  return collectPlayableAttachments(message).map((attachment) => attachment.url);
}

export function buildVideoThumbnailUrl(attachment: Pick<PlayableAttachment, 'url' | 'width' | 'height'>): string | null {
  let parsed: URL;
  try {
    parsed = new URL(attachment.url);
  } catch {
    return null;
  }
  const { width, height } = attachment;
  const scale = width && height ? Math.min(1, THUMBNAIL_MAX_EDGE / Math.max(width, height)) : 1;
  parsed.searchParams.set('format', 'jpg');
  parsed.searchParams.set('width', String(width && height ? Math.max(1, Math.round(width * scale)) : THUMBNAIL_MAX_EDGE));
  parsed.searchParams.set('height', String(width && height ? Math.max(1, Math.round(height * scale)) : THUMBNAIL_MAX_EDGE));
  return parsed.toString();
}

export function attachmentTrackData(attachment: PlayableAttachment): TrackDataLike {
  return {
    title: attachment.title ?? attachment.filename,
    url: attachment.url,
    duration: attachment.durationSec != null ? toDurationLabel(attachment.durationSec) : 'Unknown',
    source: 'http-audio',
    isLive: false,
    thumbnailUrl: attachment.video ? buildVideoThumbnailUrl(attachment) : null,
  };
}

function firstUrl(content: unknown): string | null {
  const match = URL_PATTERN.exec(String(content ?? ''));
  return match ? match[0] : null;
}

function snapshotsOf(message: MessageLike): MessageLike[] {
  const snapshots = message?.message_snapshots;
  return Array.isArray(snapshots) ? snapshots as MessageLike[] : [];
}

export function resolveReplyPlaySource(message: MessageLike): ReplyPlaySource | null {
  const referenced = message?.referenced_message as MessageLike;
  const candidates = [referenced, ...snapshotsOf(referenced), ...snapshotsOf(message)].filter(Boolean);
  for (const candidate of candidates) {
    const attachments = collectPlayableAttachments(candidate);
    if (attachments.length) return { attachments, url: null };
  }
  for (const candidate of candidates) {
    const url = firstUrl(candidate?.content);
    if (url) return { attachments: [], url };
  }
  return null;
}

export function resolvePlayAttachmentQuery(message: MessageLike): { tracks: TrackDataLike[]; url: string | null } | null {
  const own = collectPlayableAttachments(message);
  if (own.length) return { tracks: own.map(attachmentTrackData), url: null };
  const reply = resolveReplyPlaySource(message);
  if (!reply) return null;
  return { tracks: reply.attachments.map(attachmentTrackData), url: reply.url };
}
