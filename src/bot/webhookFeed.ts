import { safeFetch } from '../utils/safeHttp.ts';
import { escapeMarkdown } from './fluxerMarkdown.ts';
import { buildEmbed, sourceColor, SUPPRESS_NOTIFICATIONS_FLAG } from './messageFormatter.ts';
import type { MessagePayload } from '../types/core.ts';

export type WebhookFeedTrack = {
  title?: unknown;
  artist?: unknown;
  url?: unknown;
  duration?: unknown;
  source?: unknown;
  requestedBy?: unknown;
  thumbnailUrl?: unknown;
};

export type WebhookFeedEvent = {
  type: string;
  guildId: string;
  voiceChannelId: string | null;
  text: string;
  markdown?: string | null;
  track?: WebhookFeedTrack | null;
};

export type WebhookFeedOptions = {
  apiBase?: string | null | undefined;
  avatarUrl?: string | null | undefined;
};

const WEBHOOK_USERNAME = 'Vinto';
const FLUXER_WEBHOOK_PATH = /\/webhooks\/\d+\/[^/]+\/?$/;

function optionalText(value: unknown): string | null {
  const text = String(value ?? '').trim();
  return text || null;
}

const OFFICIAL_FLUXER_API_HOSTS = new Set(['fluxer.com', 'api.fluxer.app', 'web.fluxer.app']);

export function isFluxerWebhookUrl(rawUrl: string, apiBase: string | null | undefined): boolean {
  try {
    const target = new URL(rawUrl);
    const api = new URL(String(apiBase ?? ''));
    const targetHost = target.host.toLowerCase();
    const apiHost = api.host.toLowerCase();
    const sameInstance = targetHost === apiHost
      || (OFFICIAL_FLUXER_API_HOSTS.has(targetHost) && OFFICIAL_FLUXER_API_HOSTS.has(apiHost));
    return sameInstance && FLUXER_WEBHOOK_PATH.test(target.pathname);
  } catch {
    return false;
  }
}

export function buildWebhookTrack(track: WebhookFeedTrack | null | undefined) {
  if (!track) return null;
  return {
    title: optionalText(track.title),
    artist: optionalText(track.artist),
    url: optionalText(track.url),
    duration: optionalText(track.duration),
    source: optionalText(track.source),
    requestedBy: optionalText(track.requestedBy),
  };
}

export function buildFluxerWebhookPayload(event: WebhookFeedEvent, options: WebhookFeedOptions = {}): MessagePayload {
  const source = optionalText(event.track?.source);
  const thumbnailUrl = optionalText(event.track?.thumbnailUrl);
  const avatarUrl = optionalText(options.avatarUrl);
  const embed = buildEmbed({
    description: event.markdown || escapeMarkdown(event.text),
    ...(source ? { color: sourceColor(source) } : {}),
    ...(thumbnailUrl ? { thumbnailUrl } : {}),
  });

  return {
    username: WEBHOOK_USERNAME,
    ...(avatarUrl ? { avatar_url: avatarUrl } : {}),
    embeds: [embed],
    allowed_mentions: { parse: [], users: [], roles: [], replied_user: false },
    flags: SUPPRESS_NOTIFICATIONS_FLAG,
    nonce: `${Date.now()}${Math.floor(Math.random() * 100_000)}`,
  };
}

export function buildJsonWebhookPayload(event: WebhookFeedEvent) {
  return {
    type: event.type,
    guildId: event.guildId,
    voiceChannelId: event.voiceChannelId,
    track: buildWebhookTrack(event.track),
    text: event.text,
    timestamp: new Date().toISOString(),
  };
}

export async function postWebhookEvent(url: string, event: WebhookFeedEvent, options: WebhookFeedOptions = {}): Promise<void> {
  const body = isFluxerWebhookUrl(url, options.apiBase)
    ? buildFluxerWebhookPayload(event, options)
    : buildJsonWebhookPayload(event);

  await safeFetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8_000),
  }).catch(() => null);
}
